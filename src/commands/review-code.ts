import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { runModelsParallel } from '../adapters/index.js';
import { loadConfig } from '../config.js';
import { buildContextPack } from '../context-pack.js';
import { runFastGates } from '../fast-gates.js';
import { atomicWriteFileSync } from '../paths.js';
import { buildCodeReviewPrompt, formatGateFailureOutput } from '../prompts.js';
import {
  mergeCodeReviews,
  parseCodeReviewOutput,
  renderCodeReviewMarkdown,
} from '../review-parser.js';
import { CODE_REVIEW_JSON_SCHEMA } from '../schemas.js';
import {
  appendTaskTelemetry,
  ensureTask,
  getCodeReviewRunsDir,
  loadEffectiveDesignSpec,
  readDecisions,
  syncTaskArtifactsFromDisk,
  updateTask,
  writeTaskArtifact,
} from '../task.js';
import {
  CliExitError,
  TASK_ARTIFACTS,
  type AdapterProgressEvent,
  type CachedCodeReviewRun,
  type ContextPack,
  type ParsedCodeReview,
} from '../types.js';
import { applyTaskRepoScope, resolveWorkspace } from '../workspace.js';

export interface ReviewCodeCliOptions {
  only?: string;
  reviewers?: string;
  skipGates?: boolean;
  continueOnGateFail?: boolean;
  base?: string;
  budget?: string;
  mergeCache?: boolean;
  timeout?: string;
  json?: boolean;
}

function parseOptionalPositiveInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive integer.`);
  }
  return parsed;
}

function parseOptionalPositiveNumber(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive number.`);
  }
  return parsed;
}

function sanitizeCacheModelFilename(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new Error(`Invalid model ID for cache filename: "${modelId}"`);
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`Invalid model ID for cache filename: "${modelId}"`);
  }
  return `${safe}.json`;
}

export function computeContextFingerprint(
  contextPack: ContextPack,
  options?: {
    baseRef?: string;
    designMarkdown?: string | null;
    decisionsMarkdown?: string | null;
    budgetChars?: number;
  },
): string {
  const hash = crypto.createHash('sha256');
  hash.update(`base:${options?.baseRef ?? ''}\n`);
  hash.update(`budget:${options?.budgetChars ?? contextPack.stats.budgetChars}\n`);
  hash.update(`design:${options?.designMarkdown ?? ''}\n`);
  hash.update(`decisions:${options?.decisionsMarkdown ?? ''}\n`);
  for (const f of contextPack.files) {
    hash.update(`file:${f.repoId}:${f.path}:${f.status}:${f.kind}\n`);
    hash.update(f.diff);
    hash.update('\n---\n');
  }
  return hash.digest('hex');
}

function writeCachedCodeReviewRun(
  runsDir: string,
  entry: CachedCodeReviewRun,
): string {
  fs.mkdirSync(runsDir, { recursive: true });
  const filename = sanitizeCacheModelFilename(entry.modelId);
  const fullPath = path.join(runsDir, filename);
  atomicWriteFileSync(fullPath, `${JSON.stringify(entry, null, 2)}\n`);
  return fullPath;
}

function pruneCodeReviewRunsDir(runsDir: string, keepModelIds: ReadonlySet<string>): void {
  if (!fs.existsSync(runsDir)) {
    return;
  }
  const keepFilenames = new Set<string>();
  for (const modelId of keepModelIds) {
    try {
      keepFilenames.add(sanitizeCacheModelFilename(modelId));
    } catch {
      // Ignore invalid IDs
    }
  }
  try {
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      if (!keepFilenames.has(entry.name)) {
        fs.rmSync(path.join(runsDir, entry.name), { force: true });
      }
    }
  } catch {
    // Ignore cleanup errors for cache entries
  }
}

function loadCachedCodeReviewRuns(runsDir: string): CachedCodeReviewRun[] {
  if (!fs.existsSync(runsDir)) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const runs: CachedCodeReviewRun[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = fs.readFileSync(path.join(runsDir, entry.name), 'utf8');
      const parsed = JSON.parse(raw) as Partial<CachedCodeReviewRun>;
      if (
        parsed &&
        parsed.version === 1 &&
        typeof parsed.modelId === 'string' &&
        typeof parsed.contextFingerprint === 'string' &&
        parsed.parsed &&
        typeof parsed.parsed === 'object'
      ) {
        runs.push(parsed as CachedCodeReviewRun);
      }
    } catch {
      // Skip corrupted cache files gracefully
    }
  }
  return runs;
}

export function registerReviewCodeCommand(program: Command): void {
  program
    .command('review-code')
    .description(
      'Run incremental fast gates -> Smart Context Pack -> parallel multi-model SaaS code review with peer cache merge',
    )
    .argument('<task>', 'Task ID under .dev-flow/<task>/')
    .option('--only <model>', 'Run only a single reviewer model (merges healthy cached peers by default)')
    .option(
      '--reviewers <models>',
      'Comma-separated reviewer model IDs overriding config.roles.code_reviewers',
    )
    .option('--skip-gates', 'Skip incremental Vue/Python/Go fast gates before code review', false)
    .option(
      '--continue-on-gate-fail',
      'Proceed to model code review even if fast gates report errors',
      false,
    )
    .option('--base <ref>', 'Git base ref (e.g. main, HEAD~1) for changed files & diff')
    .option('--budget <chars>', 'Smart Context Pack character budget override')
    .option(
      '--no-merge-cache',
      'Do not merge cached peer runs from .dev-flow/<task>/.code-review-runs/ when using --only',
    )
    .option('--timeout <sec>', 'Per-model invocation timeout in seconds')
    .option('--json', 'Output machine-readable JSON', false)
    .action(async (taskName: string, opts: ReviewCodeCliOptions) => {
      const budgetChars = parseOptionalPositiveInt(opts.budget, '--budget');
      const timeoutSec = parseOptionalPositiveNumber(opts.timeout, '--timeout');

      const baseWorkspace = resolveWorkspace(process.cwd(), { ensureExclude: true });
      const config = loadConfig();
      const baseManifest = ensureTask(baseWorkspace, taskName);
      const manifest = syncTaskArtifactsFromDisk(baseWorkspace.rootDir, baseManifest.id) ?? baseManifest;
      const scoped = applyTaskRepoScope(baseWorkspace, manifest.scopedRepos);
      const workspace = scoped.workspace;
      const runsDir = getCodeReviewRunsDir(workspace.rootDir, manifest.id);

      const wasDesignHalted =
        manifest.stage === 'design-halt' || Boolean(manifest.fatalContradiction);
      const haltWarning = wasDesignHalted
        ? `[DESIGN_HALT_ACTIVE] Task "${manifest.id}" still has an unresolved Stage 2 fatal_contradiction (${manifest.fatalReason ?? 'see 02-design-critic.md'}). Resolve design contradiction before final sign-off.`
        : null;

      // Step 1: Incremental Fast Gates (blocks review by default when failing)
      const gatesReport = await runFastGates(workspace, {
        skipGates: Boolean(opts.skipGates),
        baseRef: opts.base,
      });

      if (!gatesReport.passed && !opts.continueOnGateFail) {
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                taskId: manifest.id,
                blockedByGates: true,
                gates: gatesReport,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          process.stdout.write(`Fast gates failed for task "${manifest.id}": ${gatesReport.summary}\n`);
          for (const res of gatesReport.results.filter((r) => r.status === 'failed')) {
            process.stdout.write(`  - [${res.repoName}] ${res.tool}: ${res.summary}\n`);
            const failureOutput = formatGateFailureOutput(res);
            if (failureOutput) {
              process.stdout.write(
                `    ${failureOutput.split(/\r?\n/).slice(0, 20).join('\n    ')}\n`,
              );
            }
          }
          process.stdout.write(
            '\nCode review blocked before invoking models. Fix the errors above or re-run with --continue-on-gate-fail / --skip-gates.\n',
          );
        }
        throw new CliExitError(
          `Fast gates failed (${gatesReport.summary}). Fix errors or pass --continue-on-gate-fail / --skip-gates.`,
          1,
        );
      }

      // Step 2: Smart Context Pack
      const effectiveBudgetChars = budgetChars ?? config.defaults.contextBudgetChars;
      const contextPack = buildContextPack(workspace, {
        baseRef: opts.base,
        budgetChars: effectiveBudgetChars,
      });

      if (contextPack.files.length === 0) {
        if (!opts.only) {
          pruneCodeReviewRunsDir(runsDir, new Set());
        }
        const emptyWarnings = [...scoped.warnings, ...(haltWarning ? [haltWarning] : [])];
        const emptyMarkdown = [
          '# Stage 6 多仓代码双审共识报告（Code Review）',
          '',
          `- **Task**: \`${manifest.id}\` — ${manifest.title}`,
          `- **Verdict**: \`approve\``,
          `- **Fast Gates**: ${gatesReport.summary}`,
          `- **Generated At**: ${new Date().toISOString()}`,
          ...emptyWarnings.flatMap((w) => ['', `> ⚠️ ${w}`]),
          '',
          '_当前工作区相对于基准无待审代码变更，未调用审查模型。_',
          '',
        ].join('\n');
        const outputPath = writeTaskArtifact(
          workspace.rootDir,
          manifest.id,
          TASK_ARTIFACTS.codeReview,
          emptyMarkdown,
        );
        updateTask(workspace.rootDir, manifest.id, {
          stage: wasDesignHalted ? manifest.stage : 'code-review',
          artifacts: { codeReview: TASK_ARTIFACTS.codeReview },
        });
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                taskId: manifest.id,
                skippedReview: true,
                outputPath,
                gates: gatesReport,
                contextStats: contextPack.stats,
                findings: [],
                warnings: emptyWarnings,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          for (const w of emptyWarnings) {
            process.stdout.write(`Warning: ${w}\n`);
          }
          process.stdout.write(
            `No reviewable code changes detected for task "${manifest.id}". Wrote summary to ${outputPath}\n`,
          );
        }
        return;
      }

      const designMarkdown = loadEffectiveDesignSpec(workspace.rootDir, manifest.id);
      const decisionsMarkdown = readDecisions(workspace.rootDir, manifest.id);
      const contextFingerprint = computeContextFingerprint(contextPack, {
        baseRef: opts.base,
        designMarkdown,
        decisionsMarkdown,
        budgetChars: effectiveBudgetChars,
      });

      const configuredReviewers = opts.reviewers
        ? Array.from(
            new Set(
              opts.reviewers
                .split(',')
                .map((m) => m.trim())
                .filter(Boolean),
            ),
          )
        : config.roles.code_reviewers;
      const activeReviewerSet = new Set(configuredReviewers);

      const retryPrefixParts = ['council', 'review-code', manifest.id];
      if (opts.reviewers) {
        retryPrefixParts.push('--reviewers', configuredReviewers.join(','));
      }
      if (opts.base) {
        retryPrefixParts.push('--base', opts.base);
      }

      const promptCharsByModel = new Map<string, number>();
      const onProgress = opts.json
        ? undefined
        : (ev: AdapterProgressEvent): void => {
            process.stderr.write(`[council] review-code ${ev.modelId}: ${ev.message}\n`);
          };

      // Step 3: Parallel Read-Only Multi-Model Execution
      const parallelReport = await runModelsParallel({
        modelIds: configuredReviewers,
        onlyModel: opts.only,
        prompt: (modelId) => {
          const prompt = buildCodeReviewPrompt({
            manifest,
            workspace,
            contextPack,
            gatesReport,
            designMarkdown,
            decisionsMarkdown,
            reviewerModelId: modelId,
          }).prompt;
          promptCharsByModel.set(modelId, prompt.length);
          return prompt;
        },
        cwd: workspace.rootDir,
        workspace,
        config,
        jsonSchema: CODE_REVIEW_JSON_SCHEMA,
        retryCommandPrefix: retryPrefixParts.join(' '),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        ...(onProgress ? { onProgress } : {}),
      });

      // Always record failed run telemetry (even when all models fail)
      for (const failed of parallelReport.failed) {
        appendTaskTelemetry(workspace.rootDir, manifest.id, {
          version: 1,
          timestamp: new Date().toISOString(),
          taskId: manifest.id,
          command: 'review-code',
          modelId: failed.modelId,
          adapter: failed.adapter,
          model: failed.model,
          ok: false,
          durationMs: failed.durationMs,
          attempts: failed.attempts,
          ...(promptCharsByModel.has(failed.modelId)
            ? { promptChars: promptCharsByModel.get(failed.modelId)! }
            : {}),
          contextChars: contextPack.stats.totalChars,
          error: failed.error,
          retryable: failed.retryable,
        });
      }

      if (parallelReport.succeeded.length === 0) {
        const errorDetail = parallelReport.failed
          .map((f) => `${f.modelId}: ${f.error}`)
          .join('; ');
        throw new CliExitError(
          `All code review models failed (${errorDetail}). ${parallelReport.retryHints.join(' | ')}`,
          1,
        );
      }

      const freshParsedByModel = new Map<string, ParsedCodeReview>();
      const perModelRuntimeWarnings: string[] = [];

      for (const res of parallelReport.succeeded) {
        perModelRuntimeWarnings.push(...res.warnings);
        const parsed = parseCodeReviewOutput(res.output, res.modelId);
        freshParsedByModel.set(res.modelId, parsed);
        const promptChars = promptCharsByModel.get(res.modelId);

        appendTaskTelemetry(workspace.rootDir, manifest.id, {
          version: 1,
          timestamp: new Date().toISOString(),
          taskId: manifest.id,
          command: 'review-code',
          modelId: res.modelId,
          adapter: res.adapter,
          model: res.model,
          ok: true,
          durationMs: res.durationMs,
          attempts: res.attempts,
          ...(promptChars !== undefined ? { promptChars } : {}),
          contextChars: contextPack.stats.totalChars,
          ...(res.usage ? { usage: res.usage } : {}),
          ...(res.metadata ? { metadata: res.metadata } : {}),
          extractStrategy: parsed.extractStrategy,
          parseFallback: parsed.parseFallback,
          ...(parsed.repairedEscapesCount ? { repairedEscapesCount: parsed.repairedEscapesCount } : {}),
          dirtyWriteDetected: res.dirtyWrite.detected,
        });

        // Avoid polluting team cache when running an ad-hoc out-of-band model with --no-merge-cache
        if (opts.mergeCache !== false || activeReviewerSet.has(res.modelId)) {
          writeCachedCodeReviewRun(runsDir, {
            version: 1,
            taskId: manifest.id,
            modelId: res.modelId,
            adapter: res.adapter,
            model: res.model,
            ...(opts.base ? { baseRef: opts.base } : {}),
            contextFingerprint,
            createdAt: new Date().toISOString(),
            durationMs: res.durationMs,
            attempts: res.attempts,
            ...(promptChars !== undefined ? { promptChars } : {}),
            contextChars: contextPack.stats.totalChars,
            ...(res.usage ? { usage: res.usage } : {}),
            ...(res.metadata ? { metadata: res.metadata } : {}),
            dirtyWriteDetected: res.dirtyWrite.detected,
            warnings: res.warnings,
            parsed,
          });
        }
      }

      // On full (non---only) runs, prune failed models and any leftover cache files from old role configs
      if (!opts.only) {
        pruneCodeReviewRunsDir(
          runsDir,
          new Set(parallelReport.succeeded.map((s) => s.modelId)),
        );
      }

      const cacheWarnings: string[] = haltWarning ? [haltWarning] : [];
      const mergedFromCacheModels: string[] = [];
      const reviewsByModel = new Map<string, ParsedCodeReview>(freshParsedByModel);

      // On `--only <model>` retry runs, automatically merge healthy cached peers in `configuredReviewers` for the same diff unless `--no-merge-cache`
      const shouldMergeCache = Boolean(opts.only) && opts.mergeCache !== false;
      if (shouldMergeCache) {
        const cachedRuns = loadCachedCodeReviewRuns(runsDir);
        for (const cached of cachedRuns) {
          if (reviewsByModel.has(cached.modelId)) {
            continue;
          }
          if (!activeReviewerSet.has(cached.modelId)) {
            continue;
          }
          const sameBase = (cached.baseRef ?? '') === (opts.base ?? '');
          const sameFingerprint = cached.contextFingerprint === contextFingerprint;
          if (!sameBase || !sameFingerprint) {
            cacheWarnings.push(
              `Skipped stale cached run for "${cached.modelId}" (working tree diff or --base changed since ${cached.createdAt}).`,
            );
            continue;
          }
          reviewsByModel.set(cached.modelId, cached.parsed);
          mergedFromCacheModels.push(cached.modelId);
        }
      }

      // Deterministic reviewer ordering: configured reviewers first, then any explicit `--only` model
      const orderedReviews: ParsedCodeReview[] = [];
      const addedModels = new Set<string>();
      for (const id of configuredReviewers) {
        const found = reviewsByModel.get(id);
        if (found) {
          orderedReviews.push(found);
          addedModels.add(id);
        }
      }
      for (const [id, parsed] of reviewsByModel.entries()) {
        if (!addedModels.has(id)) {
          orderedReviews.push(parsed);
          addedModels.add(id);
        }
      }

      const merged = mergeCodeReviews(orderedReviews);
      const allWarnings = [
        ...scoped.warnings,
        ...parallelReport.warnings,
        ...perModelRuntimeWarnings,
        ...cacheWarnings,
        ...merged.warnings,
      ];
      const mergedWithWarnings = {
        ...merged,
        warnings: Array.from(new Set(allWarnings)),
      };

      const markdown = renderCodeReviewMarkdown(mergedWithWarnings, {
        taskId: manifest.id,
        taskTitle: manifest.title,
        gatesReport,
        contextPack,
        failedModels: parallelReport.failed,
        dirtyWriteWarning: parallelReport.dirtyWrite.warning,
        mergedFromCacheModels,
      });

      const outputPath = writeTaskArtifact(
        workspace.rootDir,
        manifest.id,
        TASK_ARTIFACTS.codeReview,
        markdown,
      );

      updateTask(workspace.rootDir, manifest.id, {
        stage: wasDesignHalted ? manifest.stage : 'code-review',
        artifacts: {
          codeReview: TASK_ARTIFACTS.codeReview,
        },
      });

      const runMetrics = parallelReport.succeeded.map((r) => ({
        modelId: r.modelId,
        durationMs: r.durationMs,
        attempts: r.attempts,
        ...(r.usage ? { usage: r.usage } : {}),
        ...(r.metadata ? { metadata: r.metadata } : {}),
      }));

      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              taskId: manifest.id,
              outputPath,
              cacheDir: runsDir,
              gates: gatesReport,
              contextStats: contextPack.stats,
              modelsExecuted: parallelReport.succeeded.map((s) => s.modelId),
              runMetrics,
              mergedFromCacheModels,
              failedModels: parallelReport.failed,
              retryHints: parallelReport.retryHints,
              dirtyWrite: parallelReport.dirtyWrite,
              review: mergedWithWarnings,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }

      process.stdout.write(`Code review completed for task "${manifest.id}"\n`);
      process.stdout.write(`  Fast Gates:    ${gatesReport.summary}\n`);
      process.stdout.write(
        `  Context Pack:  ${contextPack.stats.includedFiles} file(s), ${contextPack.stats.highRiskFiles} high-risk (${contextPack.stats.totalChars} chars)\n`,
      );
      process.stdout.write(`  Models Merged: ${mergedWithWarnings.models.join(', ')}\n`);
      if (runMetrics.length > 0) {
        const timingLine = runMetrics
          .map((m) => {
            const parts: string[] = [`${(m.durationMs / 1000).toFixed(1)}s`];
            const turns = m.metadata?.numTurns;
            if (typeof turns === 'number') parts.push(`turns=${turns}`);
            if (m.usage?.totalTokens !== undefined) parts.push(`tokens=${m.usage.totalTokens}`);
            return `${m.modelId} (${parts.join(', ')})`;
          })
          .join(', ');
        process.stdout.write(`  Run Metrics:   ${timingLine}\n`);
      }
      if (mergedFromCacheModels.length > 0) {
        process.stdout.write(`  Cache Merged:  ${mergedFromCacheModels.join(', ')}\n`);
      }
      process.stdout.write(`  Verdict:       ${mergedWithWarnings.verdict}\n`);
      process.stdout.write(
        `  Findings:      ${mergedWithWarnings.stats.total} ([P0 跨仓契约冲突]: ${mergedWithWarnings.stats.crossRepoP0}, P0: ${mergedWithWarnings.stats.p0}, P1: ${mergedWithWarnings.stats.p1}, P2: ${mergedWithWarnings.stats.p2}, consensus-upgraded: ${mergedWithWarnings.stats.consensusUpgraded})\n`,
      );
      process.stdout.write(`  Output:        ${outputPath}\n`);

      if (parallelReport.dirtyWrite.detected && parallelReport.dirtyWrite.warning) {
        process.stdout.write(`\n⚠️ ${parallelReport.dirtyWrite.warning}\n`);
      }
      if (parallelReport.retryHints.length > 0) {
        process.stdout.write('\nPartial failure — retry failed model(s) and auto-merge consensus:\n');
        for (const hint of parallelReport.retryHints) {
          process.stdout.write(`  - ${hint}\n`);
        }
      }
    });
}
