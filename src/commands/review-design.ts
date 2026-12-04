import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { invokeModel, runModelsParallel } from '../adapters/index.js';
import { loadConfig } from '../config.js';
import { classifyFileExclusion } from '../context-pack.js';
import { buildDesignReviewPrompt } from '../prompts.js';
import {
  mergeDesignReviews,
  parseDesignReviewOutput,
  renderDesignReviewMarkdown,
} from '../review-parser.js';
import { getDesignReviewJsonSchema } from '../schemas.js';
import {
  appendTaskTelemetry,
  getTaskArtifactPath,
  isFallbackCorruptedDesignArtifact,
  loadTask,
  readDecisions,
  readTaskArtifact,
  syncTaskArtifactsFromDisk,
  updateTask,
  writeTaskArtifact,
} from '../task.js';
import {
  CliExitError,
  TASK_ARTIFACTS,
  type AdapterInvokeResult,
  type AdapterProgressEvent,
  type DesignReviewRole,
  type FailedModelRun,
  type ParsedDesignReview,
  type TaskArtifactFilename,
  type TaskStage,
} from '../types.js';
import { applyTaskRepoScope, resolveWorkspace } from '../workspace.js';

export interface ReviewDesignCliOptions {
  role?: string;
  parallel?: boolean;
  model?: string;
  only?: string;
  input?: string;
  section?: string;
  failOnHalt?: boolean;
  force?: boolean;
  timeout?: string;
  json?: boolean;
}

const VALID_ROLES = new Set<DesignReviewRole>(['critic', 'judge', 'delta']);

function parseDesignRole(raw?: string): DesignReviewRole {
  const normalized = (raw ?? 'critic').trim().toLowerCase() as DesignReviewRole;
  if (!VALID_ROLES.has(normalized)) {
    throw new Error(
      `Invalid --role "${raw ?? ''}". Expected one of: critic, judge, delta.`,
    );
  }
  return normalized;
}

function parseOptionalPositiveNumber(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive number.`);
  }
  return parsed;
}

function resolveInputDesignDoc(
  workspaceRoot: string,
  taskId: string,
  role: DesignReviewRole,
  explicitInput?: string,
): { content: string; filename: string; warning?: string } {
  if (explicitInput?.trim()) {
    const rawInput = explicitInput.trim();
    const directPath = path.resolve(process.cwd(), rawInput);
    if (
      classifyFileExclusion(rawInput) === 'sensitive' ||
      classifyFileExclusion(path.basename(directPath)) === 'sensitive'
    ) {
      throw new Error(
        `Refusing to review sensitive file "${rawInput}" (blocked by hard secret exclusion).`,
      );
    }
    if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
      return {
        content: fs.readFileSync(directPath, 'utf8'),
        filename: path.basename(directPath),
      };
    }
    const artifactPath = getTaskArtifactPath(workspaceRoot, taskId, rawInput);
    if (fs.existsSync(artifactPath) && fs.statSync(artifactPath).isFile()) {
      return {
        content: fs.readFileSync(artifactPath, 'utf8'),
        filename: rawInput,
      };
    }
    throw new Error(`Input design document not found: ${rawInput}`);
  }

  const candidateOrder: TaskArtifactFilename[] =
    role === 'critic'
      ? [TASK_ARTIFACTS.designV1]
      : role === 'judge'
        ? [TASK_ARTIFACTS.designV2, TASK_ARTIFACTS.designV1]
        : [TASK_ARTIFACTS.designFinal, TASK_ARTIFACTS.designV2, TASK_ARTIFACTS.designV1];

  let corruptedFinalFallback: { content: string; filename: string } | null = null;

  for (const filename of candidateOrder) {
    const content = readTaskArtifact(workspaceRoot, taskId, filename);
    if (content !== null && content.trim().length > 0) {
      if (
        role === 'delta' &&
        filename === TASK_ARTIFACTS.designFinal &&
        isFallbackCorruptedDesignArtifact(content)
      ) {
        corruptedFinalFallback = { content, filename };
        continue;
      }
      return {
        content,
        filename,
        ...(corruptedFinalFallback
          ? {
              warning: `[SKIPPED_CORRUPTED_FINAL] Skipped JSON_PARSE_FALLBACK-corrupted ${TASK_ARTIFACTS.designFinal} and used clean ${filename} for --role delta.`,
            }
          : {}),
      };
    }
  }

  if (corruptedFinalFallback) {
    return corruptedFinalFallback;
  }

  throw new Error(
    `No design document found for task "${taskId}" (checked: ${candidateOrder.join(', ')}). Run \`council start ${taskId}\` first.`,
  );
}

function resolveTargetArtifact(role: DesignReviewRole): {
  key: 'designCritic' | 'designFinal' | 'designDelta';
  filename: TaskArtifactFilename;
  normalStage: TaskStage;
} {
  if (role === 'critic') {
    return {
      key: 'designCritic',
      filename: TASK_ARTIFACTS.designCritic,
      normalStage: 'design-critic',
    };
  }
  if (role === 'judge') {
    return {
      key: 'designFinal',
      filename: TASK_ARTIFACTS.designFinal,
      normalStage: 'design-final',
    };
  }
  return {
    key: 'designDelta',
    filename: TASK_ARTIFACTS.designDelta,
    normalStage: 'design-delta',
  };
}

function formatRunTimingSummary(runs: AdapterInvokeResult[]): string {
  return runs
    .map((r) => {
      const parts: string[] = [`${(r.durationMs / 1000).toFixed(1)}s`];
      const turns = r.metadata?.numTurns;
      if (typeof turns === 'number') parts.push(`turns=${turns}`);
      if (r.usage?.totalTokens !== undefined) parts.push(`tokens=${r.usage.totalTokens}`);
      return `${r.modelId} (${parts.join(', ')})`;
    })
    .join(', ');
}

export function registerReviewDesignCommand(program: Command): void {
  program
    .command('review-design')
    .description(
      'Run read-only SaaS design review (Stage 2 critic / Stage 4 judge / 30s delta incremental review)',
    )
    .argument('<task>', 'Task ID initialized under .dev-flow/<task>/')
    .option('-r, --role <role>', 'Review role: critic | judge | delta', 'critic')
    .option('--parallel', 'Run critic & judge models concurrently and merge findings', false)
    .option('--model <id>', 'Override configured model ID (comma-separated allowed with --parallel)')
    .option('--only <model>', 'Run only a specific model ID (useful to retry a failed peer)')
    .option('--input <file>', 'Explicit input design markdown file path or task artifact name')
    .option('--section <note>', 'Revised section / assumption change note for --role delta')
    .option(
      '--fail-on-halt',
      'Exit with non-zero code (2) when fatal_contradiction triggers design-halt (default exits 0)',
      false,
    )
    .option(
      '--force',
      'Bypass design-halt guard when running judge/delta (use only after resolving fatal contradiction)',
      false,
    )
    .option('--timeout <sec>', 'Per-model invocation timeout in seconds')
    .option('--json', 'Output machine-readable JSON', false)
    .action(async (taskName: string, opts: ReviewDesignCliOptions) => {
      const role = parseDesignRole(opts.role);
      const timeoutSec = parseOptionalPositiveNumber(opts.timeout, '--timeout');
      const baseWorkspace = resolveWorkspace(process.cwd(), { ensureExclude: true });
      const config = loadConfig();

      const loadedManifest = loadTask(baseWorkspace.rootDir, taskName);
      if (!loadedManifest) {
        throw new Error(
          `Task "${taskName}" not found under ${baseWorkspace.devFlowDir}. Run \`council start ${taskName}\` first.`,
        );
      }
      const manifest =
        syncTaskArtifactsFromDisk(baseWorkspace.rootDir, loadedManifest.id) ?? loadedManifest;
      const scoped = applyTaskRepoScope(baseWorkspace, manifest.scopedRepos);
      const workspace = scoped.workspace;

      // Default guard: Stage 2 fatal_contradiction halt blocks proceeding directly to judge/delta
      if (
        (role === 'judge' || role === 'delta') &&
        (manifest.stage === 'design-halt' || manifest.fatalContradiction) &&
        !opts.force
      ) {
        const reason = manifest.fatalReason
          ? ` Reason: ${manifest.fatalReason}`
          : '';
        throw new CliExitError(
          `Task "${manifest.id}" is currently halted (stage: design-halt) due to fatal_contradiction.${reason} ` +
            `Resolve the contradiction in decisions.md / ${TASK_ARTIFACTS.designV1} and re-run \`council review-design ${manifest.id} --role critic\` before running "${role}" (or pass --force to override).`,
          1,
        );
      }

      const inputDoc = resolveInputDesignDoc(workspace.rootDir, manifest.id, role, opts.input);
      const decisionsMarkdown = readDecisions(workspace.rootDir, manifest.id);
      // Only full `judge` convergence needs `02-design-critic.md`; `--role delta` stays lightweight & focused on the delta section
      const criticMarkdown =
        role === 'judge'
          ? readTaskArtifact(workspace.rootDir, manifest.id, TASK_ARTIFACTS.designCritic)
          : null;

      const built = buildDesignReviewPrompt({
        role,
        manifest,
        workspace,
        designMarkdown: inputDoc.content,
        designSourceFilename: inputDoc.filename,
        decisionsMarkdown,
        criticMarkdown,
        deltaFocusNote: opts.section,
        priorAssumptions: manifest.assumptions,
      });

      const designSchema = getDesignReviewJsonSchema(role);
      const onProgress = opts.json
        ? undefined
        : (ev: AdapterProgressEvent): void => {
            process.stderr.write(`[council] review-design(${role}) ${ev.modelId}: ${ev.message}\n`);
          };

      const explicitModels = opts.model
        ? opts.model
            .split(',')
            .map((m) => m.trim())
            .filter(Boolean)
        : [];
      const useParallel = Boolean(opts.parallel) || explicitModels.length > 1;

      const parsedReviews: ParsedDesignReview[] = [];
      const succeededRuns: AdapterInvokeResult[] = [];
      let failedModels: FailedModelRun[] = [];
      let dirtyWriteWarning: string | undefined;
      const runtimeWarnings: string[] = [
        ...scoped.warnings,
        ...(inputDoc.warning ? [inputDoc.warning] : []),
      ];
      let retryHints: string[] = [];

      if (useParallel) {
        const modelIds =
          explicitModels.length > 0
            ? explicitModels
            : Array.from(new Set([config.roles.critic, config.roles.judge]));

        const report = await runModelsParallel({
          modelIds,
          onlyModel: opts.only,
          prompt: built.prompt,
          cwd: workspace.rootDir,
          workspace,
          config,
          jsonSchema: designSchema,
          retryCommandPrefix: `council review-design ${manifest.id} --role ${role} --parallel`,
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          ...(onProgress ? { onProgress } : {}),
        });

        failedModels = report.failed;
        retryHints = report.retryHints;
        dirtyWriteWarning = report.dirtyWrite.warning;
        runtimeWarnings.push(...report.warnings);

        for (const failed of report.failed) {
          appendTaskTelemetry(workspace.rootDir, manifest.id, {
            version: 1,
            timestamp: new Date().toISOString(),
            taskId: manifest.id,
            command: 'review-design',
            role,
            modelId: failed.modelId,
            adapter: failed.adapter,
            model: failed.model,
            ok: false,
            durationMs: failed.durationMs,
            attempts: failed.attempts,
            promptChars: built.prompt.length,
            error: failed.error,
            retryable: failed.retryable,
          });
        }

        if (report.succeeded.length === 0) {
          const failureSummary = report.failed
            .map((f) => `${f.modelId}: ${f.error}`)
            .join('; ');
          throw new CliExitError(
            `All design review models failed (${failureSummary}).`,
            1,
          );
        }

        for (const res of report.succeeded) {
          succeededRuns.push(res);
          runtimeWarnings.push(...res.warnings);
          const parsed = parseDesignReviewOutput(res.output, res.modelId, role);
          parsedReviews.push(parsed);
          appendTaskTelemetry(workspace.rootDir, manifest.id, {
            version: 1,
            timestamp: new Date().toISOString(),
            taskId: manifest.id,
            command: 'review-design',
            role,
            modelId: res.modelId,
            adapter: res.adapter,
            model: res.model,
            ok: true,
            durationMs: res.durationMs,
            attempts: res.attempts,
            promptChars: built.prompt.length,
            ...(res.usage ? { usage: res.usage } : {}),
            ...(res.metadata ? { metadata: res.metadata } : {}),
            extractStrategy: parsed.extractStrategy,
            parseFallback: parsed.parseFallback,
            ...(parsed.repairedEscapesCount ? { repairedEscapesCount: parsed.repairedEscapesCount } : {}),
            dirtyWriteDetected: res.dirtyWrite.detected,
          });
        }
      } else {
        const chosenModelId =
          opts.only?.trim() ||
          explicitModels[0] ||
          config.roles[role];
        const singleStartedAt = Date.now();
        const chosenDef = config.models[chosenModelId];

        let singleRes: AdapterInvokeResult;
        try {
          singleRes = await invokeModel({
            modelId: chosenModelId,
            prompt: built.prompt,
            cwd: workspace.rootDir,
            workspace,
            config,
            jsonSchema: designSchema,
            ...(timeoutSec !== undefined ? { timeoutSec } : {}),
            ...(onProgress ? { onProgress } : {}),
          });
        } catch (err) {
          const errObj = err as Error & { attempts?: number; retryable?: boolean };
          appendTaskTelemetry(workspace.rootDir, manifest.id, {
            version: 1,
            timestamp: new Date().toISOString(),
            taskId: manifest.id,
            command: 'review-design',
            role,
            modelId: chosenModelId,
            adapter: chosenDef?.adapter ?? 'agy',
            model: chosenDef?.model ?? chosenModelId,
            ok: false,
            durationMs: Date.now() - singleStartedAt,
            attempts: typeof errObj.attempts === 'number' ? errObj.attempts : 1,
            promptChars: built.prompt.length,
            error: err instanceof Error ? err.message : String(err),
            ...(typeof errObj.retryable === 'boolean' ? { retryable: errObj.retryable } : {}),
          });
          throw err;
        }

        succeededRuns.push(singleRes);
        dirtyWriteWarning = singleRes.dirtyWrite.warning;
        runtimeWarnings.push(...singleRes.warnings);
        const parsed = parseDesignReviewOutput(singleRes.output, singleRes.modelId, role);
        parsedReviews.push(parsed);
        appendTaskTelemetry(workspace.rootDir, manifest.id, {
          version: 1,
          timestamp: new Date().toISOString(),
          taskId: manifest.id,
          command: 'review-design',
          role,
          modelId: singleRes.modelId,
          adapter: singleRes.adapter,
          model: singleRes.model,
          ok: true,
          durationMs: singleRes.durationMs,
          attempts: singleRes.attempts,
          promptChars: built.prompt.length,
          ...(singleRes.usage ? { usage: singleRes.usage } : {}),
          ...(singleRes.metadata ? { metadata: singleRes.metadata } : {}),
          extractStrategy: parsed.extractStrategy,
          parseFallback: parsed.parseFallback,
          ...(parsed.repairedEscapesCount ? { repairedEscapesCount: parsed.repairedEscapesCount } : {}),
          dirtyWriteDetected: singleRes.dirtyWrite.detected,
        });
      }

      const merged = mergeDesignReviews(parsedReviews, role);
      const uniqueRuntimeWarnings = Array.from(new Set([...runtimeWarnings, ...merged.warnings]));
      const mergedWithWarnings = {
        ...merged,
        warnings: uniqueRuntimeWarnings,
      };
      const target = resolveTargetArtifact(role);
      const halted = mergedWithWarnings.fatalContradiction;
      const nextStage: TaskStage = halted ? 'design-halt' : target.normalStage;

      const markdown = renderDesignReviewMarkdown(mergedWithWarnings, {
        taskId: manifest.id,
        taskTitle: manifest.title,
        inputFilename: inputDoc.filename,
        failedModels,
        dirtyWriteWarning,
        preservedAssumptions: manifest.assumptions,
        ...(role === 'judge'
          ? {
              baselineDesignMarkdown: inputDoc.content,
              baselineSourceFilename: inputDoc.filename,
            }
          : {}),
      });

      const outputPath = writeTaskArtifact(
        workspace.rootDir,
        manifest.id,
        target.filename,
        markdown,
      );

      // Preserve existing assumptions if every model fell back to raw text (avoid wiping prior structured assumptions)
      const allFallback = parsedReviews.every((r) => r.parseFallback);
      const nextAssumptions = allFallback ? manifest.assumptions : mergedWithWarnings.assumptions;

      const updatedManifest = updateTask(workspace.rootDir, manifest.id, {
        stage: nextStage,
        fatalContradiction: halted,
        fatalReason: halted ? (mergedWithWarnings.fatalReason ?? mergedWithWarnings.summary) : null,
        assumptions: nextAssumptions,
        artifacts: {
          [target.key]: target.filename,
        },
      });

      const allWarnings = uniqueRuntimeWarnings;
      const archAssumptions = updatedManifest.assumptions.filter(
        (a) => a.impact === 'architectural',
      );
      const localAssumptions = updatedManifest.assumptions.filter(
        (a) => a.impact === 'local',
      );
      const runMetrics = succeededRuns.map((r) => ({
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
              taskId: updatedManifest.id,
              role,
              stage: updatedManifest.stage,
              halted,
              fatalContradiction: halted,
              fatalReason: updatedManifest.fatalReason ?? null,
              verdict: mergedWithWarnings.verdict,
              outputPath,
              inputFilename: inputDoc.filename,
              models: mergedWithWarnings.models,
              runMetrics,
              assumptions: updatedManifest.assumptions,
              architecturalAssumptionsCount: archAssumptions.length,
              localAssumptionsCount: localAssumptions.length,
              findings: mergedWithWarnings.findings,
              failedModels,
              retryHints,
              warnings: allWarnings,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(
          `Design review (${role}) completed for task "${updatedManifest.id}"\n`,
        );
        process.stdout.write(`  Stage:       ${updatedManifest.stage}\n`);
        process.stdout.write(`  Verdict:     ${mergedWithWarnings.verdict}\n`);
        process.stdout.write(`  Halted:      ${halted ? 'true (fatal_contradiction)' : 'false'}\n`);
        process.stdout.write(`  Models:      ${formatRunTimingSummary(succeededRuns) || mergedWithWarnings.models.join(', ')}\n`);
        process.stdout.write(`  Output:      ${outputPath}\n`);
        process.stdout.write(
          `  Findings:    ${mergedWithWarnings.findings.length} | Assumptions: ${archAssumptions.length} [架构联动], ${localAssumptions.length} [局部改动]\n`,
        );

        if (halted) {
          process.stdout.write(
            `\n⛔ DESIGN HALT (halted: true): ${updatedManifest.fatalReason ?? 'fatal_contradiction detected'}\n`,
          );
          process.stdout.write(
            `Resolve the contradiction and re-run \`council review-design ${updatedManifest.id} --role critic\` before running judge.\n`,
          );
        } else if (role === 'judge' && archAssumptions.length > 0) {
          process.stdout.write(
            `\nTop-pinned [架构联动] assumptions (${archAssumptions.length}) require review in ${target.filename}.\n`,
          );
          process.stdout.write(
            `If you override any [架构联动] assumption, run 30s incremental review:\n  council review-design ${updatedManifest.id} --role delta\n`,
          );
        }

        if (allWarnings.length > 0) {
          process.stdout.write('\nWarnings:\n');
          for (const w of allWarnings) {
            process.stdout.write(`  - ${w}\n`);
          }
        }
        if (retryHints.length > 0) {
          process.stdout.write('\nRetry Hints:\n');
          for (const hint of retryHints) {
            process.stdout.write(`  - ${hint}\n`);
          }
        }
      }

      if (halted && opts.failOnHalt) {
        throw new CliExitError(
          `Design review halted (fatal_contradiction: true): ${updatedManifest.fatalReason ?? 'unresolved business contradiction'}`,
          2,
        );
      }
    });
}
