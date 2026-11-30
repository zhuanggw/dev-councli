import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import YAML from 'yaml';
import { initConfig } from '../config.js';
import {
  atomicWriteFileSync,
  DEV_COUNCIL_DIR_NAME,
  expandHomeTilde,
  getConfigFilePath,
  getCouncilHomeDir,
  lookupEnvCaseInsensitive,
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

export function parseInstallTargets(raw: string | InstallTarget[] | undefined): InstallTarget[] {
  const rawTokens = Array.isArray(raw)
    ? raw.map((item) => String(item))
    : (raw ?? 'all').split(',');

  const tokens = rawTokens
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

  return tokens.includes('all')
    ? [...ALL_INSTALL_TARGETS]
    : Array.from(new Set(tokens as InstallTarget[]));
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
 * with normalized LF endings, derived `description`, and `alwaysApply: false`.
 */
export function buildCursorRuleMdc(skillMarkdown: string): string {
  const normalizedLf = skillMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let description =
    'Subscription-first multi-model SaaS Vibe Coding workflow (/saas-flow & /saas-flow impl <task>) powered by dev-council (`council`)';

  const fmMatch = normalizedLf.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n*/);
  if (fmMatch?.[1]) {
    try {
      const parsedFm = YAML.parse(fmMatch[1]) as { description?: unknown } | null;
      if (typeof parsedFm?.description === 'string' && parsedFm.description.trim().length > 0) {
        description = parsedFm.description.trim();
      }
    } catch {
      // Keep fallback description
    }
  }

  const strippedBody = fmMatch ? normalizedLf.slice(fmMatch[0].length) : normalizedLf;
  const bodyWithMarker = strippedBody.includes(MANAGED_BY_MARKER)
    ? strippedBody.trimStart()
    : `${MANAGED_BY_MARKER}\n\n${strippedBody.trimStart()}`;

  return [
    '---',
    `description: ${JSON.stringify(description)}`,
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
  const envCouncilHome = lookupEnvCaseInsensitive(env, 'DEV_COUNCIL_HOME')?.trim();
  if (envCouncilHome) {
    return expandHomeTilde(
      envCouncilHome,
      explicitUserHome?.trim() ? path.resolve(explicitUserHome.trim()) : os.homedir(),
    );
  }
  if (explicitUserHome?.trim()) {
    return path.join(path.resolve(explicitUserHome.trim()), DEV_COUNCIL_DIR_NAME);
  }
  return getCouncilHomeDir();
}

function buildPlannedItems(params: {
  targets: InstallTarget[];
  scope: InstallScope;
  userHome: string;
  workspaceRoot?: string;
  env: NodeJS.ProcessEnv;
  assets: Record<InstallFileKind, string>;
}): PlannedInstallItem[] {
  const { targets, scope, userHome, workspaceRoot, env, assets } = params;
  const rawCodexHome = lookupEnvCaseInsensitive(env, 'CODEX_HOME')?.trim();
  const codexGlobalBase = rawCodexHome
    ? expandHomeTilde(rawCodexHome, userHome)
    : path.join(userHome, '.codex');

  type EntrySpec = [InstallFileKind, ...string[]];
  const globalSpecs: Record<InstallTarget, EntrySpec[]> = {
    antigravity: [
      ['skill', userHome, '.gemini', 'antigravity', 'skills', 'saas-flow', 'SKILL.md'],
      ['skill', userHome, '.gemini', 'config', 'skills', 'saas-flow', 'SKILL.md'],
      ['agent', userHome, '.gemini', 'antigravity', 'agents', 'council-reviewer.md'],
    ],
    dsh: [['skill', userHome, '.dsh', 'skills', 'saas-flow', 'SKILL.md']],
    cursor: [['skill', userHome, '.cursor', 'skills', 'saas-flow', 'SKILL.md']],
    codex: [['skill', codexGlobalBase, 'skills', 'saas-flow', 'SKILL.md']],
    claude: [['skill', userHome, '.claude', 'skills', 'saas-flow', 'SKILL.md']],
  };

  const root = workspaceRoot ?? '';
  const workspaceSpecs: Record<InstallTarget, EntrySpec[]> = {
    antigravity: [
      ['skill', root, '.agents', 'skills', 'saas-flow', 'SKILL.md'],
      ['agent', root, '.agents', 'agents', 'council-reviewer.md'],
    ],
    dsh: [['skill', root, '.dsh', 'skills', 'saas-flow', 'SKILL.md']],
    cursor: [
      ['skill', root, '.cursor', 'skills', 'saas-flow', 'SKILL.md'],
      ['cursor-rule', root, '.cursor', 'rules', 'saas-flow.mdc'],
    ],
    codex: [['skill', root, '.codex', 'skills', 'saas-flow', 'SKILL.md']],
    claude: [['skill', root, '.claude', 'skills', 'saas-flow', 'SKILL.md']],
  };

  const specTable = scope === 'global' ? globalSpecs : workspaceSpecs;
  const planned: PlannedInstallItem[] = [];
  for (const target of targets) {
    for (const [kind, ...segments] of specTable[target]) {
      planned.push({
        target,
        kind,
        path: path.join(...segments),
        content: assets[kind],
      });
    }
  }
  return planned;
}

function applyPlannedItem(
  item: PlannedInstallItem,
  options: { force: boolean; dryRun: boolean },
): InstallFileResult {
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(item.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      throw err;
    }
  }

  if (!lstat) {
    if (!options.dryRun) {
      atomicWriteFileSync(item.path, item.content);
    }
    return { target: item.target, kind: item.kind, path: item.path, action: 'created' };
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
      fs.unlinkSync(item.path);
      atomicWriteFileSync(item.path, item.content);
    }
    return { target: item.target, kind: item.kind, path: item.path, action: 'updated' };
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
  if (isManagedByDevCouncil(existingContent)) {
    if (existingContent === item.content) {
      return { target: item.target, kind: item.kind, path: item.path, action: 'unchanged' };
    }
    if (!options.dryRun) {
      atomicWriteFileSync(item.path, item.content);
    }
    return { target: item.target, kind: item.kind, path: item.path, action: 'updated' };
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
  return { target: item.target, kind: item.kind, path: item.path, action: 'updated' };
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
  if (fs.existsSync(userHome) && !fs.statSync(userHome).isDirectory()) {
    throw new Error(`--user-home path exists and is not a directory: ${userHome}`);
  }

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
    workspaceRoot = resolveWorkspace(baseCwd, {
      homeDir: councilHomeDir,
      ensureExclude: false,
    }).rootDir;
  }

  const skillContent = loadBuiltinSkill(SKILL_NAMES.saasFlow).content;
  const reviewerAgentContent = loadBuiltinTemplate(TEMPLATE_NAMES.councilReviewerAgent).content;
  const planned = buildPlannedItems({
    targets,
    scope,
    userHome,
    workspaceRoot,
    env,
    assets: {
      skill: skillContent,
      agent: reviewerAgentContent,
      'cursor-rule': buildCursorRuleMdc(skillContent),
    },
  });

  const items = planned.map((item) => applyPlannedItem(item, { force, dryRun }));

  let configInitialized = false;
  let configCreated = false;
  let configPath = getConfigFilePath(councilHomeDir);

  if (!dryRun) {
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
  return action === 'created'
    ? 'WOULD-ADD'
    : action === 'updated'
      ? 'WOULD-UPD'
      : action.toUpperCase().padEnd(9);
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
      process.stdout.write(
        `Global Config: ${report.configPath} (${report.dryRun ? 'not modified in --dry-run' : report.configCreated ? 'created' : 'ready'})\n`,
      );
    });
}
