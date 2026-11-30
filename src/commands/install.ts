import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { initConfig } from '../config.js';
import {
  atomicWriteFileSync,
  DEV_COUNCIL_DIR_NAME,
  getConfigFilePath,
  getCouncilHomeDir,
} from '../paths.js';
import {
  loadBuiltinSkill,
  loadBuiltinTemplate,
  SKILL_NAMES,
  TEMPLATE_NAMES,
} from '../prompts.js';
import type {
  InstallFileAction,
  InstallFileKind,
  InstallFileResult,
  InstallReport,
  InstallScope,
  InstallTarget,
} from '../types.js';
import { resolveWorkspace } from '../workspace.js';

export const MANAGED_BY_MARKER = '<!-- managed-by: dev-council -->';

export const ALL_INSTALL_TARGETS: readonly InstallTarget[] = [
  'antigravity',
  'dsh',
  'cursor',
  'codex',
  'claude',
] as const;

const VALID_TARGETS_SET = new Set<string>([...ALL_INSTALL_TARGETS, 'all']);

export interface InstallCliOptions {
  target?: string;
  scope?: string;
  userHome?: string;
  cwd?: string;
  force?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

export interface RunInstallOptions {
  targets?: string | InstallTarget[];
  scope?: InstallScope | string;
  userHome?: string;
  councilHomeDir?: string;
  cwd?: string;
  force?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

interface PlannedInstallItem {
  target: InstallTarget;
  kind: InstallFileKind;
  path: string;
  content: string;
}

function lookupEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  if (process.platform === 'win32') {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper) {
        return v;
      }
    }
  }
  return undefined;
}

export function parseInstallTargets(raw: string | InstallTarget[] | undefined): InstallTarget[] {
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new Error(
        `At least one install target must be specified. Valid targets: ${ALL_INSTALL_TARGETS.join(', ')}, all`,
      );
    }
    const deduped: InstallTarget[] = [];
    for (const item of raw) {
      const normalized = String(item).trim().toLowerCase();
      if (!VALID_TARGETS_SET.has(normalized) || normalized === 'all') {
        if (normalized === 'all') {
          return [...ALL_INSTALL_TARGETS];
        }
        throw new Error(
          `Unknown install target "${String(item)}". Valid targets: ${ALL_INSTALL_TARGETS.join(', ')}, all`,
        );
      }
      if (!deduped.includes(normalized as InstallTarget)) {
        deduped.push(normalized as InstallTarget);
      }
    }
    return deduped;
  }

  const input = (raw ?? 'all').trim();
  if (!input) {
    throw new Error(
      `Install --target cannot be empty. Valid targets: ${ALL_INSTALL_TARGETS.join(', ')}, all`,
    );
  }

  const tokens = input
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);

  if (tokens.length === 0) {
    throw new Error(
      `Install --target cannot be empty. Valid targets: ${ALL_INSTALL_TARGETS.join(', ')}, all`,
    );
  }

  for (const token of tokens) {
    if (!VALID_TARGETS_SET.has(token)) {
      throw new Error(
        `Unknown install target "${token}". Valid targets: ${ALL_INSTALL_TARGETS.join(', ')}, all`,
      );
    }
  }

  if (tokens.includes('all')) {
    return [...ALL_INSTALL_TARGETS];
  }

  return Array.from(new Set(tokens as InstallTarget[]));
}

export function parseInstallScope(raw: string | undefined): InstallScope {
  const normalized = (raw ?? 'global').trim().toLowerCase();
  if (normalized !== 'global' && normalized !== 'workspace') {
    throw new Error(`Invalid --scope "${raw ?? ''}". Expected "global" or "workspace".`);
  }
  return normalized;
}

export function isManagedByDevCouncil(content: string): boolean {
  return content.includes(MANAGED_BY_MARKER);
}

/**
 * Converts `skills/saas-flow/SKILL.md` into Cursor `.cursor/rules/saas-flow.mdc`
 * with `alwaysApply: false` frontmatter and the `dev-council` managed marker.
 */
export function buildCursorRuleMdc(skillMarkdown: string): string {
  const strippedFrontmatter = skillMarkdown.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n*/, '');
  const bodyWithMarker = strippedFrontmatter.includes(MANAGED_BY_MARKER)
    ? strippedFrontmatter.trimStart()
    : `${MANAGED_BY_MARKER}\n\n${strippedFrontmatter.trimStart()}`;

  return [
    '---',
    'description: "Subscription-first multi-model SaaS Vibe Coding workflow (/saas-flow & /saas-flow impl <task>) powered by dev-council (`council`)"',
    'alwaysApply: false',
    '---',
    '',
    bodyWithMarker.endsWith('\n') ? bodyWithMarker : `${bodyWithMarker}\n`,
  ].join('\n');
}

function resolveInstallCouncilHome(
  explicitCouncilHome: string | undefined,
  explicitUserHome: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  if (explicitCouncilHome?.trim()) {
    return path.resolve(explicitCouncilHome.trim());
  }
  const envCouncilHome = lookupEnvValue(env, 'DEV_COUNCIL_HOME')?.trim();
  if (envCouncilHome) {
    return path.resolve(envCouncilHome);
  }
  if (explicitUserHome?.trim()) {
    return path.join(path.resolve(explicitUserHome.trim()), DEV_COUNCIL_DIR_NAME);
  }
  return getCouncilHomeDir();
}

function resolveCodexGlobalBaseDir(userHome: string, env: NodeJS.ProcessEnv): string {
  const codexHome = lookupEnvValue(env, 'CODEX_HOME')?.trim();
  if (codexHome) {
    return path.resolve(codexHome);
  }
  return path.join(userHome, '.codex');
}

function buildPlannedItemsForTarget(params: {
  target: InstallTarget;
  scope: InstallScope;
  userHome: string;
  workspaceRoot?: string;
  env: NodeJS.ProcessEnv;
  skillContent: string;
  reviewerAgentContent: string;
  cursorRuleContent: string;
}): PlannedInstallItem[] {
  const {
    target,
    scope,
    userHome,
    workspaceRoot,
    env,
    skillContent,
    reviewerAgentContent,
    cursorRuleContent,
  } = params;

  if (scope === 'global') {
    switch (target) {
      case 'antigravity':
        return [
          {
            target: 'antigravity',
            kind: 'skill',
            path: path.join(userHome, '.gemini', 'antigravity', 'skills', 'saas-flow', 'SKILL.md'),
            content: skillContent,
          },
          {
            target: 'antigravity',
            kind: 'skill',
            path: path.join(userHome, '.gemini', 'config', 'skills', 'saas-flow', 'SKILL.md'),
            content: skillContent,
          },
          {
            target: 'antigravity',
            kind: 'agent',
            path: path.join(userHome, '.gemini', 'antigravity', 'agents', 'council-reviewer.md'),
            content: reviewerAgentContent,
          },
        ];
      case 'dsh':
        return [
          {
            target: 'dsh',
            kind: 'skill',
            path: path.join(userHome, '.dsh', 'skills', 'saas-flow', 'SKILL.md'),
            content: skillContent,
          },
        ];
      case 'cursor':
        return [
          {
            target: 'cursor',
            kind: 'skill',
            path: path.join(userHome, '.cursor', 'skills', 'saas-flow', 'SKILL.md'),
            content: skillContent,
          },
        ];
      case 'codex':
        return [
          {
            target: 'codex',
            kind: 'skill',
            path: path.join(resolveCodexGlobalBaseDir(userHome, env), 'skills', 'saas-flow', 'SKILL.md'),
            content: skillContent,
          },
        ];
      case 'claude':
        return [
          {
            target: 'claude',
            kind: 'skill',
            path: path.join(userHome, '.claude', 'skills', 'saas-flow', 'SKILL.md'),
            content: skillContent,
          },
        ];
    }
  }

  const root = workspaceRoot!;
  switch (target) {
    case 'antigravity':
      return [
        {
          target: 'antigravity',
          kind: 'skill',
          path: path.join(root, '.agents', 'skills', 'saas-flow', 'SKILL.md'),
          content: skillContent,
        },
        {
          target: 'antigravity',
          kind: 'agent',
          path: path.join(root, '.agents', 'agents', 'council-reviewer.md'),
          content: reviewerAgentContent,
        },
      ];
    case 'dsh':
      return [
        {
          target: 'dsh',
          kind: 'skill',
          path: path.join(root, '.dsh', 'skills', 'saas-flow', 'SKILL.md'),
          content: skillContent,
        },
      ];
    case 'cursor':
      return [
        {
          target: 'cursor',
          kind: 'skill',
          path: path.join(root, '.cursor', 'skills', 'saas-flow', 'SKILL.md'),
          content: skillContent,
        },
        {
          target: 'cursor',
          kind: 'cursor-rule',
          path: path.join(root, '.cursor', 'rules', 'saas-flow.mdc'),
          content: cursorRuleContent,
        },
      ];
    case 'codex':
      return [
        {
          target: 'codex',
          kind: 'skill',
          path: path.join(root, '.codex', 'skills', 'saas-flow', 'SKILL.md'),
          content: skillContent,
        },
      ];
    case 'claude':
      return [
        {
          target: 'claude',
          kind: 'skill',
          path: path.join(root, '.claude', 'skills', 'saas-flow', 'SKILL.md'),
          content: skillContent,
        },
      ];
  }
}

function applyPlannedItem(
  item: PlannedInstallItem,
  options: { force: boolean; dryRun: boolean },
): InstallFileResult {
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(item.path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  if (!lstat) {
    if (!options.dryRun) {
      atomicWriteFileSync(item.path, item.content);
    }
    return {
      target: item.target,
      kind: item.kind,
      path: item.path,
      action: 'created',
    };
  }

  if (lstat.isSymbolicLink()) {
    if (!options.force) {
      return {
        target: item.target,
        kind: item.kind,
        path: item.path,
        action: 'skipped',
        reason: 'existing symbolic link (pass --force to replace)',
      };
    }
    if (!options.dryRun) {
      // Unlink first so Windows fallback writes can never traverse through the symlink target
      fs.unlinkSync(item.path);
      atomicWriteFileSync(item.path, item.content);
    }
    return {
      target: item.target,
      kind: item.kind,
      path: item.path,
      action: 'updated',
    };
  }

  if (!lstat.isFile()) {
    return {
      target: item.target,
      kind: item.kind,
      path: item.path,
      action: 'skipped',
      reason: 'target path exists and is not a regular file',
    };
  }

  const existingContent = fs.readFileSync(item.path, 'utf8');
  const managed = isManagedByDevCouncil(existingContent);

  if (managed) {
    if (existingContent === item.content) {
      return {
        target: item.target,
        kind: item.kind,
        path: item.path,
        action: 'unchanged',
      };
    }
    if (!options.dryRun) {
      atomicWriteFileSync(item.path, item.content);
    }
    return {
      target: item.target,
      kind: item.kind,
      path: item.path,
      action: 'updated',
    };
  }

  if (!options.force) {
    return {
      target: item.target,
      kind: item.kind,
      path: item.path,
      action: 'skipped',
      reason: 'unmanaged existing file (pass --force to overwrite)',
    };
  }

  if (!options.dryRun) {
    atomicWriteFileSync(item.path, item.content);
  }
  return {
    target: item.target,
    kind: item.kind,
    path: item.path,
    action: 'updated',
  };
}

export function runInstall(options?: RunInstallOptions): InstallReport {
  const env = options?.env ?? process.env;
  const targets = parseInstallTargets(options?.targets);
  const scope = parseInstallScope(options?.scope);
  const force = Boolean(options?.force);
  const dryRun = Boolean(options?.dryRun);

  if (options?.userHome !== undefined && options.userHome.trim().length === 0) {
    throw new Error('--user-home cannot be empty.');
  }
  if (options?.cwd !== undefined && options.cwd.trim().length === 0) {
    throw new Error('--cwd cannot be empty.');
  }

  const userHome = options?.userHome?.trim()
    ? path.resolve(options.userHome.trim())
    : os.homedir();
  const councilHomeDir = resolveInstallCouncilHome(
    options?.councilHomeDir,
    options?.userHome,
    env,
  );

  let workspaceRoot: string | undefined;
  if (scope === 'workspace') {
    const baseCwd = options?.cwd?.trim() ? path.resolve(options.cwd.trim()) : process.cwd();
    if (!fs.existsSync(baseCwd) || !fs.statSync(baseCwd).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${baseCwd}`);
    }
    const workspace = resolveWorkspace(baseCwd, {
      homeDir: councilHomeDir,
      ensureExclude: false,
    });
    workspaceRoot = workspace.rootDir;
  }

  const skillAsset = loadBuiltinSkill(SKILL_NAMES.saasFlow);
  const reviewerAgentAsset = loadBuiltinTemplate(TEMPLATE_NAMES.councilReviewerAgent);
  const cursorRuleContent = buildCursorRuleMdc(skillAsset.content);

  const planned: PlannedInstallItem[] = [];
  for (const target of targets) {
    planned.push(
      ...buildPlannedItemsForTarget({
        target,
        scope,
        userHome,
        workspaceRoot,
        env,
        skillContent: skillAsset.content,
        reviewerAgentContent: reviewerAgentAsset.content,
        cursorRuleContent,
      }),
    );
  }

  const items = planned.map((item) => applyPlannedItem(item, { force, dryRun }));

  let configInitialized = false;
  let configCreated = false;
  let configPath = getConfigFilePath(councilHomeDir);

  if (!dryRun) {
    // Ensure ~/.dev-council/config.yaml exists without wiping user's existing role customizations
    const cfgRes = initConfig({ homeDir: councilHomeDir, force: false });
    configInitialized = true;
    configCreated = cfgRes.created;
    configPath = cfgRes.configPath;
  }

  const countAction = (action: InstallFileAction): number =>
    items.filter((i) => i.action === action).length;

  return {
    scope,
    targets,
    dryRun,
    force,
    userHome,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    configInitialized,
    configCreated,
    configPath,
    items,
    summary: {
      total: items.length,
      created: countAction('created'),
      updated: countAction('updated'),
      unchanged: countAction('unchanged'),
      skipped: countAction('skipped'),
    },
  };
}

function formatActionLabel(action: InstallFileAction, dryRun: boolean): string {
  if (!dryRun) {
    return action.toUpperCase().padEnd(9);
  }
  switch (action) {
    case 'created':
      return 'WOULD-ADD';
    case 'updated':
      return 'WOULD-UPD';
    case 'unchanged':
      return 'UNCHANGED';
    case 'skipped':
      return 'SKIPPED  ';
  }
}

export function registerInstallCommand(program: Command): void {
  program
    .command('install')
    .description(
      'Install dev-council `saas-flow` skill & `council-reviewer` read-only agent across Antigravity, DSH, Cursor, Codex, and Claude Code',
    )
    .option(
      '--target <target>',
      'Target tool(s): antigravity | dsh | cursor | codex | claude | all (comma-separated allowed)',
      'all',
    )
    .option('--scope <scope>', 'Installation scope: global | workspace', 'global')
    .option('--user-home <dir>', 'Override user home directory (~) for global installations')
    .option('--cwd <dir>', 'Override workspace directory for --scope workspace')
    .option('-f, --force', 'Overwrite unmanaged existing files at managed target paths', false)
    .option('--dry-run', 'Preview target paths and actions without writing any files', false)
    .option('--json', 'Output machine-readable JSON', false)
    .action((opts: InstallCliOptions) => {
      const report = runInstall({
        targets: opts.target,
        scope: opts.scope,
        userHome: opts.userHome,
        cwd: opts.cwd,
        force: opts.force,
        dryRun: opts.dryRun,
      });

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }

      const modePrefix = report.dryRun ? '[DRY-RUN] ' : '';
      process.stdout.write(
        `${modePrefix}dev-council install (${report.scope} -> ${report.targets.join(', ')})\n`,
      );
      if (report.workspaceRoot) {
        process.stdout.write(`Workspace Root: ${report.workspaceRoot}\n`);
      }

      process.stdout.write('\nManaged Files:\n');
      for (const item of report.items) {
        const badge = formatActionLabel(item.action, report.dryRun);
        const reasonSuffix = item.reason ? ` (${item.reason})` : '';
        process.stdout.write(
          `  [${badge}] (${item.target}:${item.kind}) ${item.path}${reasonSuffix}\n`,
        );
      }

      process.stdout.write(
        `\nSummary: total=${report.summary.total}, created=${report.summary.created}, updated=${report.summary.updated}, unchanged=${report.summary.unchanged}, skipped=${report.summary.skipped}\n`,
      );

      if (!report.dryRun) {
        process.stdout.write(
          `Global Config: ${report.configPath} (${report.configCreated ? 'created' : 'ready'})\n`,
        );
      } else {
        process.stdout.write(
          `Global Config: ${report.configPath} (not modified in --dry-run)\n`,
        );
      }
    });
}
