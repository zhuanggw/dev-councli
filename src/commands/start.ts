import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import { classifyFileExclusion } from '../context-pack.js';
import { getTaskDir } from '../paths.js';
import { renderDesignSkeleton } from '../prompts.js';
import {
  ensureTask,
  getTaskArtifactPath,
  readDecisions,
  syncTaskArtifactsFromDisk,
  updateTask,
  writeDecisions,
  writeTaskArtifact,
} from '../task.js';
import { TASK_ARTIFACTS } from '../types.js';
import { applyTaskRepoScope, resolveWorkspace } from '../workspace.js';

export interface StartCliOptions {
  title?: string;
  description?: string;
  decisions?: string;
  decisionsFile?: string;
  repos?: string;
  force?: boolean;
  json?: boolean;
}

function parseRequestedRepos(raw?: string): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const list = Array.from(
    new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
  return list.length > 0 ? list : undefined;
}

export function registerStartCommand(program: Command): void {
  program
    .command('start')
    .description(
      'Initialize .dev-flow/<task>/, task.json, 01-design-v1.md (and optional decisions.md) with clean git status',
    )
    .argument('<task>', 'Task identifier / slug (e.g. billing-seats or 租户配额改造)')
    .option('-t, --title <title>', 'Human-readable task title')
    .option('-d, --description <text>', 'Short task goal / requirement summary')
    .option('--decisions <markdown>', 'Optional Stage 0 decisions markdown to save into decisions.md')
    .option(
      '--decisions-file <path>',
      'Optional path to a UTF-8 markdown file whose contents will be written into decisions.md',
    )
    .option(
      '--repos <names>',
      'Comma-separated repository names/IDs to lock this task scope to (e.g. frontend,backend)',
    )
    .option('-f, --force', 'Overwrite existing 01-design-v1.md skeleton if present', false)
    .option('--json', 'Output machine-readable JSON', false)
    .action((taskName: string, opts: StartCliOptions) => {
      const cwd = process.cwd();
      const baseWorkspace = resolveWorkspace(cwd, { ensureExclude: true });
      const requestedRepos = parseRequestedRepos(opts.repos);

      let workspace = baseWorkspace;
      let resolvedScopedRepos: string[] | undefined;

      if (requestedRepos) {
        const availableNames = baseWorkspace.repos.map((r) => r.name);
        const scoped = applyTaskRepoScope(baseWorkspace, requestedRepos);
        if (scoped.warnings.length > 0) {
          throw new Error(
            `Invalid --repos "${opts.repos}". Available repositories in workspace: ${availableNames.join(', ') || '(none)'}.`,
          );
        }
        workspace = scoped.workspace;
        resolvedScopedRepos = workspace.repos.map((r) => r.name);
      }

      let manifest = ensureTask(workspace, taskName, {
        title: opts.title,
        description: opts.description,
        scopedRepos: resolvedScopedRepos,
      });

      // Apply title/description/scope updates if provided for an already-initialized task
      if (opts.title?.trim() || opts.description?.trim() || resolvedScopedRepos) {
        manifest = updateTask(workspace.rootDir, manifest.id, {
          ...(opts.title?.trim() ? { title: opts.title.trim() } : {}),
          ...(opts.description?.trim() ? { description: opts.description.trim() } : {}),
          ...(resolvedScopedRepos
            ? {
                scopedRepos: resolvedScopedRepos,
                repos: workspace.repos.map((r) => ({
                  id: r.id,
                  name: r.name,
                  role: r.role,
                  stack: r.stack,
                  path: r.path,
                })),
              }
            : {}),
        });
      } else if (manifest.scopedRepos && manifest.scopedRepos.length > 0) {
        workspace = applyTaskRepoScope(baseWorkspace, manifest.scopedRepos).workspace;
      }

      let decisionsPath: string | null = null;
      let decisionsContent: string | null = null;

      if (opts.decisionsFile) {
        const resolvedDecisionsFile = path.resolve(cwd, opts.decisionsFile);
        if (
          classifyFileExclusion(opts.decisionsFile) === 'sensitive' ||
          classifyFileExclusion(path.basename(resolvedDecisionsFile)) === 'sensitive'
        ) {
          throw new Error(
            `Refusing to read sensitive file "${opts.decisionsFile}" into decisions.md (blocked by hard secret exclusion).`,
          );
        }
        if (!fs.existsSync(resolvedDecisionsFile)) {
          throw new Error(`Decisions file not found: ${resolvedDecisionsFile}`);
        }
        decisionsContent = fs.readFileSync(resolvedDecisionsFile, 'utf8');
      } else if (opts.decisions !== undefined) {
        decisionsContent = opts.decisions;
      }

      if (decisionsContent !== null && decisionsContent.trim().length > 0) {
        const decRes = writeDecisions(workspace, manifest.id, decisionsContent);
        decisionsPath = decRes.filePath;
        manifest = decRes.manifest;
      } else {
        const existingDecisions = readDecisions(workspace.rootDir, manifest.id);
        if (existingDecisions !== null) {
          decisionsContent = existingDecisions;
          decisionsPath = getTaskArtifactPath(
            workspace.rootDir,
            manifest.id,
            TASK_ARTIFACTS.decisions,
          );
        }
      }

      const designPath = getTaskArtifactPath(
        workspace.rootDir,
        manifest.id,
        TASK_ARTIFACTS.designV1,
      );
      let designCreated = false;
      let templateSource: 'user-override' | 'builtin' | null = null;

      if (!fs.existsSync(designPath) || opts.force) {
        const rendered = renderDesignSkeleton({
          manifest,
          decisionsMarkdown: decisionsContent,
        });
        writeTaskArtifact(workspace.rootDir, manifest.id, TASK_ARTIFACTS.designV1, rendered.markdown);
        designCreated = true;
        templateSource = rendered.template.source;
      }

      const nextStage =
        manifest.stage === 'init' || manifest.stage === 'decisions'
          ? 'design-v1'
          : manifest.stage;

      manifest = updateTask(workspace.rootDir, manifest.id, {
        stage: nextStage,
        artifacts: {
          designV1: TASK_ARTIFACTS.designV1,
          ...(decisionsPath ? { decisions: TASK_ARTIFACTS.decisions } : {}),
        },
      });
      manifest = syncTaskArtifactsFromDisk(workspace.rootDir, manifest.id) ?? manifest;

      const taskDir = getTaskDir(workspace.rootDir, manifest.id);

      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              task: manifest,
              taskDir,
              designPath,
              designCreated,
              decisionsPath,
              templateSource,
              workspace,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }

      process.stdout.write(`Initialized task "${manifest.id}" (${manifest.title})\n`);
      process.stdout.write(`  Task Dir:    ${taskDir}\n`);
      process.stdout.write(`  Stage:       ${manifest.stage}\n`);
      process.stdout.write(`  Workspace:   ${workspace.mode} (${workspace.repos.length} repo(s))\n`);
      if (manifest.scopedRepos && manifest.scopedRepos.length > 0) {
        process.stdout.write(`  Scoped Repos: ${manifest.scopedRepos.join(', ')}\n`);
      }
      process.stdout.write(
        `  Design Doc:  ${designPath} (${designCreated ? `created from ${templateSource}` : 'preserved existing'})\n`,
      );
      if (decisionsPath) {
        process.stdout.write(`  Decisions:   ${decisionsPath}\n`);
      }
      process.stdout.write(
        `\nNext step: edit ${TASK_ARTIFACTS.designV1} and run:\n  council review-design ${manifest.id} --role critic\n`,
      );
    });
}
