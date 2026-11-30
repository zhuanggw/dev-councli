import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { getCodeReviewRunsDir, getTaskArtifactPath, listTasks, loadTask } from '../task.js';
import { TASK_ARTIFACTS, type TaskArtifactKey, type TaskManifest } from '../types.js';
import { resolveWorkspace } from '../workspace.js';

export interface StatusCliOptions {
  json?: boolean;
}

interface ArtifactStatusItem {
  key: TaskArtifactKey;
  filename: string;
  present: boolean;
  sizeBytes: number;
  path: string;
}

interface TaskStatusView {
  id: string;
  title: string;
  stage: TaskManifest['stage'];
  halted: boolean;
  fatalContradiction: boolean;
  fatalReason: string | null;
  assumptionsCount: number;
  architecturalAssumptionsCount: number;
  localAssumptionsCount: number;
  assumptions: TaskManifest['assumptions'];
  artifacts: ArtifactStatusItem[];
  artifactsPresentCount: number;
  artifactsTotalCount: number;
  cachedCodeReviewModels: string[];
  repos: TaskManifest['repos'];
  createdAt: string;
  updatedAt: string;
  recommendedNextStep: string;
}

function inspectCachedCodeReviewModels(workspaceRoot: string, taskId: string): string[] {
  const runsDir = getCodeReviewRunsDir(workspaceRoot, taskId);
  if (!fs.existsSync(runsDir)) {
    return [];
  }
  try {
    const entries = fs.readdirSync(runsDir, { withFileTypes: true });
    const models: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(runsDir, entry.name), 'utf8'),
        ) as { modelId?: string };
        models.push(parsed.modelId || entry.name.replace(/\.json$/, ''));
      } catch {
        models.push(entry.name.replace(/\.json$/, ''));
      }
    }
    return models.sort();
  } catch {
    return [];
  }
}

function computeRecommendedNextStep(manifest: TaskManifest, halted: boolean): string {
  if (halted) {
    return `Resolve fatal contradiction in decisions.md / ${TASK_ARTIFACTS.designV1}, then run: council review-design ${manifest.id} --role critic`;
  }
  switch (manifest.stage) {
    case 'init':
    case 'decisions':
    case 'design-v1':
      return `council review-design ${manifest.id} --role critic`;
    case 'design-critic':
    case 'design-v2':
      return `council review-design ${manifest.id} --role judge`;
    case 'design-final': {
      const hasArch = manifest.assumptions.some((a) => a.impact === 'architectural');
      return hasArch
        ? `Confirm [架构联动] assumptions (if overridden, run: council review-design ${manifest.id} --role delta), then implement & run: council review-code ${manifest.id}`
        : `Implement changes, then run: council review-code ${manifest.id}`;
    }
    case 'design-delta':
    case 'coding':
      return `council review-code ${manifest.id}`;
    case 'code-review':
      return `Fix confirmed issues, then run: council checklist ${manifest.id}`;
    case 'verified':
      return `Execute verification checklist (${TASK_ARTIFACTS.verifyChecklist}) and deliver`;
    default:
      return `council review-design ${manifest.id} --role critic`;
  }
}

function buildTaskStatusView(workspaceRoot: string, manifest: TaskManifest): TaskStatusView {
  const keys = Object.keys(TASK_ARTIFACTS) as TaskArtifactKey[];
  const artifacts: ArtifactStatusItem[] = keys.map((key) => {
    const filename = TASK_ARTIFACTS[key];
    const fullPath = getTaskArtifactPath(workspaceRoot, manifest.id, filename);
    let present = false;
    let sizeBytes = 0;
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) {
        present = true;
        sizeBytes = stat.size;
      }
    } catch {
      present = false;
    }
    return {
      key,
      filename,
      present,
      sizeBytes,
      path: fullPath,
    };
  });

  const halted = manifest.stage === 'design-halt' || Boolean(manifest.fatalContradiction);
  const archCount = manifest.assumptions.filter((a) => a.impact === 'architectural').length;
  const localCount = manifest.assumptions.filter((a) => a.impact === 'local').length;
  const cachedCodeReviewModels = inspectCachedCodeReviewModels(workspaceRoot, manifest.id);

  return {
    id: manifest.id,
    title: manifest.title,
    stage: manifest.stage,
    halted,
    fatalContradiction: Boolean(manifest.fatalContradiction),
    fatalReason: manifest.fatalReason ?? null,
    assumptionsCount: manifest.assumptions.length,
    architecturalAssumptionsCount: archCount,
    localAssumptionsCount: localCount,
    assumptions: manifest.assumptions,
    artifacts,
    artifactsPresentCount: artifacts.filter((a) => a.present).length,
    artifactsTotalCount: artifacts.length,
    cachedCodeReviewModels,
    repos: manifest.repos,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
    recommendedNextStep: computeRecommendedNextStep(manifest, halted),
  };
}

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description(
      'Inspect all workflow tasks or detailed stage, artifact completeness, halt status, and unconfirmed assumptions for a single task',
    )
    .argument('[task]', 'Optional task ID to inspect in detail')
    .option('--json', 'Output machine-readable JSON', false)
    .action((taskName: string | undefined, opts: StatusCliOptions) => {
      const workspace = resolveWorkspace(process.cwd(), { ensureExclude: false });

      if (!taskName) {
        const manifests = listTasks(workspace.rootDir);
        const views = manifests.map((m) => buildTaskStatusView(workspace.rootDir, m));

        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                workspace: {
                  mode: workspace.mode,
                  rootDir: workspace.rootDir,
                  devFlowDir: workspace.devFlowDir,
                  repoCount: workspace.repos.length,
                },
                tasks: views,
              },
              null,
              2,
            )}\n`,
          );
          return;
        }

        process.stdout.write(
          `Workspace: ${workspace.rootDir} (${workspace.mode}, ${workspace.repos.length} repo(s))\n`,
        );
        if (views.length === 0) {
          process.stdout.write(
            `No tasks found under ${workspace.devFlowDir}. Run \`council start <task>\` to begin.\n`,
          );
          return;
        }

        process.stdout.write(`\nTasks (${views.length}):\n`);
        for (const t of views) {
          const haltTag = t.halted ? ' [HALTED]' : '';
          process.stdout.write(
            `  - ${t.id.padEnd(24)} stage=${t.stage.padEnd(13)} artifacts=${t.artifactsPresentCount}/${t.artifactsTotalCount} assumptions=${t.architecturalAssumptionsCount}A/${t.localAssumptionsCount}L${haltTag}\n`,
          );
        }
        return;
      }

      const manifest = loadTask(workspace.rootDir, taskName);
      if (!manifest) {
        throw new Error(
          `Task "${taskName}" not found under ${workspace.devFlowDir}. Run \`council status\` to list available tasks.`,
        );
      }

      const view = buildTaskStatusView(workspace.rootDir, manifest);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
        return;
      }

      process.stdout.write(`Task:        ${view.id} — ${view.title}\n`);
      process.stdout.write(`Stage:       ${view.stage}\n`);
      process.stdout.write(
        `Halt Status: ${view.halted ? `⛔ HALTED (${view.fatalReason ?? 'fatal_contradiction'})` : 'OK'}\n`,
      );
      process.stdout.write(
        `Artifacts:   ${view.artifactsPresentCount}/${view.artifactsTotalCount} present\n`,
      );
      for (const art of view.artifacts) {
        const mark = art.present ? '[x]' : '[ ]';
        const sizeLabel = art.present ? ` (${art.sizeBytes} bytes)` : '';
        process.stdout.write(`  ${mark} ${art.filename}${sizeLabel}\n`);
      }

      if (view.cachedCodeReviewModels.length > 0) {
        process.stdout.write(
          `Cached Code Review Runs: ${view.cachedCodeReviewModels.join(', ')}\n`,
        );
      }

      process.stdout.write(
        `\nUnconfirmed Assumptions (${view.assumptionsCount}: ${view.architecturalAssumptionsCount} [架构联动], ${view.localAssumptionsCount} [局部改动]):\n`,
      );
      if (view.assumptions.length === 0) {
        process.stdout.write('  (none)\n');
      } else {
        const sorted = [...view.assumptions].sort((a, b) =>
          a.impact === b.impact ? a.id.localeCompare(b.id) : a.impact === 'architectural' ? -1 : 1,
        );
        for (const a of sorted) {
          const badge = a.impact === 'architectural' ? '[架构联动]' : '[局部改动]';
          process.stdout.write(`  - ${badge} ${a.id}: ${a.question} (default: ${a.defaultChoice})\n`);
        }
      }

      process.stdout.write(`\nNext Step:\n  ${view.recommendedNextStep}\n`);
    });
}
