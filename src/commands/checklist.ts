import type { Command } from 'commander';
import { invokeModel } from '../adapters/index.js';
import { loadConfig } from '../config.js';
import { buildContextPack } from '../context-pack.js';
import { buildChecklistAiPrompt, renderChecklistSkeleton } from '../prompts.js';
import { extractJsonFromOutput } from '../review-parser.js';
import {
  ensureTask,
  loadEffectiveDesignSpec,
  readTaskArtifact,
  syncTaskArtifactsFromDisk,
  updateTask,
  writeTaskArtifact,
} from '../task.js';
import { TASK_ARTIFACTS } from '../types.js';
import { applyTaskRepoScope, resolveWorkspace } from '../workspace.js';

export interface ChecklistCliOptions {
  ai?: boolean;
  model?: string;
  base?: string;
  budget?: string;
  timeout?: string;
  json?: boolean;
}

const CHECKLIST_JSON_KEYS = new Set(['checklist_markdown', 'checklistMarkdown']);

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

function hasBalancedFences(markdown: string): boolean {
  const fenceRe = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)$/gm;
  let activeFence: { char: string; len: number; info: string } | null = null;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(markdown)) !== null) {
    const marker = match[1]!;
    const info = match[2]!.trim();
    if (!activeFence) {
      activeFence = { char: marker[0]!, len: marker.length, info };
    } else if (marker[0] === activeFence.char && marker.length >= activeFence.len && info === '') {
      activeFence = null;
    } else if (activeFence.info === '' && info !== '') {
      return false;
    }
  }

  return activeFence === null;
}

export function extractChecklistMarkdownFromAiOutput(rawOutput: string): string | null {
  const trimmed = rawOutput.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;

  // Only attempt JSON unwrapping when the response itself is a JSON object or ```json block,
  // and require explicit `checklist_markdown` / `checklistMarkdown` keys so inline `curl -d '{...}'`
  // payloads inside a Markdown checklist can NEVER hijack extraction.
  const looksLikeJsonEnvelope =
    trimmed.startsWith('{') || /^[ \t]*(?:`{3,}|~{3,})json\b/i.test(trimmed);
  if (looksLikeJsonEnvelope) {
    const extracted = extractJsonFromOutput(trimmed, {
      preferredKeys: CHECKLIST_JSON_KEYS,
      requirePreferredKey: true,
      requiredAnyKey: CHECKLIST_JSON_KEYS,
    });
    if (extracted.ok && extracted.data) {
      const candidate = extracted.data.checklist_markdown ?? extracted.data.checklistMarkdown;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }

  // Strip outer ```markdown / ```md fence ONLY when explicitly tagged and inner fences remain balanced
  const outerFenceMatch = trimmed.match(
    /^(`{3,}|~{3,})(?:markdown|md)[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i,
  );
  if (outerFenceMatch?.[2]?.trim() && hasBalancedFences(outerFenceMatch[2])) {
    return outerFenceMatch[2].trim();
  }

  return trimmed;
}

export function registerChecklistCommand(program: Command): void {
  program
    .command('checklist')
    .description(
      'Generate Stage 8 executable verification checklist (08-verify-checklist.md) offline by default, with optional --ai / --model enrichment',
    )
    .argument('<task>', 'Task ID under .dev-flow/<task>/')
    .option('--ai', 'Use a configured model to enrich the checklist with concrete curl & read-only SQL', false)
    .option('--model <id>', 'Model ID to use for AI checklist enrichment (implies --ai)')
    .option('--base <ref>', 'Git base ref for changed files & high-risk item detection')
    .option('--budget <chars>', 'Smart Context Pack character budget override')
    .option('--timeout <sec>', 'Model invocation timeout in seconds (when using --ai)')
    .option('--json', 'Output machine-readable JSON', false)
    .action(async (taskName: string, opts: ChecklistCliOptions) => {
      const budgetChars = parseOptionalPositiveInt(opts.budget, '--budget');
      const timeoutSec = parseOptionalPositiveNumber(opts.timeout, '--timeout');
      const useAi = Boolean(opts.ai) || Boolean(opts.model?.trim());

      const baseWorkspace = resolveWorkspace(process.cwd(), { ensureExclude: true });
      const config = loadConfig();
      const baseManifest = ensureTask(baseWorkspace, taskName);
      const manifest = syncTaskArtifactsFromDisk(baseWorkspace.rootDir, baseManifest.id) ?? baseManifest;
      const scoped = applyTaskRepoScope(baseWorkspace, manifest.scopedRepos);
      const workspace = scoped.workspace;
      const wasDesignHalted =
        manifest.stage === 'design-halt' || Boolean(manifest.fatalContradiction);

      const contextPack = buildContextPack(workspace, {
        baseRef: opts.base,
        budgetChars: budgetChars ?? config.defaults.contextBudgetChars,
      });

      const designMarkdown = loadEffectiveDesignSpec(workspace.rootDir, manifest.id);
      const codeReviewMarkdown = readTaskArtifact(
        workspace.rootDir,
        manifest.id,
        TASK_ARTIFACTS.codeReview,
      );

      const skeleton = renderChecklistSkeleton({
        manifest,
        workspace,
        contextPack,
        codeReviewMarkdown,
        generationMode: useAi ? 'ai-enriched' : 'offline-skeleton (0 model calls)',
      });

      let finalMarkdown = skeleton.markdown;
      let modelIdUsed: string | null = null;
      const warnings: string[] = [...scoped.warnings];
      if (wasDesignHalted) {
        warnings.push(
          `[DESIGN_HALT_ACTIVE] Task "${manifest.id}" still has an unresolved Stage 2 fatal_contradiction.`,
        );
      }

      if (useAi) {
        modelIdUsed = opts.model?.trim() || config.roles.critic;
        const aiPrompt = buildChecklistAiPrompt({
          manifest,
          workspace,
          offlineSkeleton: skeleton.markdown,
          contextPack,
          designMarkdown,
          codeReviewMarkdown,
        });

        const aiResult = await invokeModel({
          modelId: modelIdUsed,
          prompt: aiPrompt,
          cwd: workspace.rootDir,
          workspace,
          config,
          disableDefaultAgent: true,
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        });

        warnings.push(...aiResult.warnings);
        const extractedMarkdown = extractChecklistMarkdownFromAiOutput(aiResult.output);
        if (extractedMarkdown) {
          finalMarkdown = aiResult.dirtyWrite.warning
            ? `> ⚠️ **READ-ONLY VIOLATION**: ${aiResult.dirtyWrite.warning}\n\n${extractedMarkdown}`
            : extractedMarkdown;
        } else {
          warnings.push(
            `Model "${modelIdUsed}" returned empty output; fell back to offline checklist skeleton.`,
          );
        }
      }

      const outputPath = writeTaskArtifact(
        workspace.rootDir,
        manifest.id,
        TASK_ARTIFACTS.verifyChecklist,
        finalMarkdown,
      );

      const updatedManifest = updateTask(workspace.rootDir, manifest.id, {
        stage: wasDesignHalted ? manifest.stage : 'verified',
        artifacts: {
          verifyChecklist: TASK_ARTIFACTS.verifyChecklist,
        },
      });

      const highRiskFiles = contextPack.files
        .filter((f) => f.kind === 'normal' && f.riskTags.length > 0)
        .map((f) => ({
          repo: f.repoName,
          role: f.repoRole,
          path: f.path,
          riskTags: f.riskTags,
        }));

      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              taskId: updatedManifest.id,
              stage: updatedManifest.stage,
              mode: useAi ? 'ai' : 'offline',
              modelId: modelIdUsed,
              outputPath,
              templateSource: skeleton.template.source,
              deployOrder: skeleton.deployOrder.deploySteps,
              rollbackOrder: skeleton.deployOrder.rollbackSteps,
              changedFilesCount: contextPack.files.length,
              highRiskFiles,
              warnings,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }

      process.stdout.write(
        `Generated Stage 8 verification checklist for task "${updatedManifest.id}" (${useAi ? `AI: ${modelIdUsed}` : 'offline skeleton'})\n`,
      );
      process.stdout.write(`  Output:         ${outputPath}\n`);
      process.stdout.write(`  Stage:          ${updatedManifest.stage}\n`);
      process.stdout.write(
        `  Changed Files:  ${contextPack.files.length} (${highRiskFiles.length} high-risk)\n`,
      );
      process.stdout.write('  Deploy Order:\n');
      skeleton.deployOrder.deploySteps.forEach((step, idx) => {
        process.stdout.write(`    ${idx + 1}. ${step}\n`);
      });
      if (warnings.length > 0) {
        process.stdout.write('\nWarnings:\n');
        for (const w of warnings) {
          process.stdout.write(`  - ${w}\n`);
        }
      }
    });
}
