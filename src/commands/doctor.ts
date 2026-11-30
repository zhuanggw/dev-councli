import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import YAML from 'yaml';
import { createDefaultConfig, loadConfig } from '../config.js';
import { redactInlineSecrets } from '../context-pack.js';
import { canonicalizePath, getConfigFilePath, getCouncilHomeDir } from '../paths.js';
import {
  CliExitError,
  type AdapterKind,
  type ApiProvider,
  type CouncilConfig,
  type DoctorCheckItem,
  type DoctorCheckStatus,
  type DoctorReport,
  type ModelDefinition,
  type RoleSlotKey,
  type WorkspaceInfo,
} from '../types.js';
import {
  findEnclosingGitRoot,
  loadWorkspaceRegistry,
  resolveGitDirs,
  resolveWorkspace,
} from '../workspace.js';

const VALID_ADAPTER_KINDS = new Set<AdapterKind>([
  'agy',
  'cursor',
  'codex',
  'claude',
  'custom-cli',
  'api',
]);

const VALID_API_PROVIDERS = new Set<ApiProvider>([
  'openai-compatible',
  'anthropic',
  'gemini',
]);

const DEFAULT_WINDOWS_EXTS = ['.exe', '.cmd', '.bat', '.com'] as const;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOKS_LIKE_RAW_SECRET_RE =
  /^(?:sk[_-][A-Za-z0-9_-]{12,}|rk[_-][A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,})$/;

function isSafeEnvVarIdentifier(candidate: string): boolean {
  return ENV_VAR_NAME_RE.test(candidate) && !LOOKS_LIKE_RAW_SECRET_RE.test(candidate);
}

export interface DoctorCliOptions {
  strict?: boolean;
  json?: boolean;
  cwd?: string;
}

export interface RunDoctorOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
}

export interface ExecutableProbeResult {
  command: string;
  found: boolean;
  resolvedPath: string | null;
  reason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lookupEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    let matched: string | undefined;
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && v !== undefined) {
        matched = v;
      }
    }
    return matched;
  }
  return undefined;
}

function getEffectivePathString(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (platform === 'win32') {
    // Prefer explicit `PATH` if overridden in test/caller env, otherwise take the last matching case-insensitive `Path`
    if (typeof env.PATH === 'string') {
      return env.PATH;
    }
    let matched = '';
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'PATH' && typeof v === 'string') {
        matched = v;
      }
    }
    return matched;
  }
  return typeof env.PATH === 'string' ? env.PATH : '';
}

function getWindowsPathExtensions(env: NodeJS.ProcessEnv): string[] {
  const rawPathExt = lookupEnvValue(env, 'PATHEXT', 'win32') ?? '';
  const parsed = rawPathExt
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.length > 0)
    .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));

  const merged: string[] = [];
  for (const ext of [...parsed, ...DEFAULT_WINDOWS_EXTS]) {
    if (!merged.includes(ext)) {
      merged.push(ext);
    }
  }
  return merged;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isPosixExecutable(filePath: string): { exists: boolean; executable: boolean } {
  if (!isRegularFile(filePath)) {
    return { exists: false, executable: false };
  }
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return { exists: true, executable: true };
  } catch {
    return { exists: true, executable: false };
  }
}

function isNodeScriptCommand(command: string): boolean {
  const lower = command.toLowerCase();
  return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs');
}

/**
 * Pure filesystem executable resolver across POSIX and Windows (`PATH` + `PATHEXT` `.cmd`/`.exe`/`.bat`/`.com`).
 * Never invokes `which` / `where` or spawns the target CLI binary.
 */
export function resolveExecutableOnPath(
  rawCommand: string,
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  },
): ExecutableProbeResult {
  const command = rawCommand.trim();
  if (!command) {
    return {
      command: rawCommand,
      found: false,
      resolvedPath: null,
      reason: 'empty command name',
    };
  }

  const platform = options?.platform ?? process.platform;
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;

  const hasPathSep =
    platform === 'win32'
      ? command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command)
      : command.includes('/');

  // Direct `.js` / `.mjs` / `.cjs` scripts are executed via `process.execPath` (`node`) by adapters
  if (isNodeScriptCommand(command)) {
    if (hasPathSep) {
      const resolvedScript = path.isAbsolute(command)
        ? command
        : path.resolve(cwd, command);
      if (isRegularFile(resolvedScript)) {
        return { command, found: true, resolvedPath: resolvedScript };
      }
      return {
        command,
        found: false,
        resolvedPath: null,
        reason: `script file not found: ${resolvedScript}`,
      };
    }

    const delimiter = platform === 'win32' ? ';' : ':';
    const dirs = getEffectivePathString(env, platform)
      .split(delimiter)
      .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    for (const dir of dirs) {
      const candidate = path.join(dir, command);
      if (isRegularFile(candidate)) {
        return { command, found: true, resolvedPath: candidate };
      }
    }
    return {
      command,
      found: false,
      resolvedPath: null,
      reason: `"${command}" not found on PATH`,
    };
  }

  if (platform === 'win32') {
    const winExts = getWindowsPathExtensions(env);
    const ext = path.win32.extname(command).toLowerCase();

    const probeWinBase = (basePath: string): string | null => {
      if (ext) {
        if (isRegularFile(basePath)) {
          return basePath;
        }
        if (!winExts.includes(ext)) {
          for (const candidateExt of winExts) {
            const withExt = `${basePath}${candidateExt}`;
            if (isRegularFile(withExt)) {
              return withExt;
            }
          }
        }
        return null;
      }

      for (const candidateExt of winExts) {
        const withExt = `${basePath}${candidateExt}`;
        if (isRegularFile(withExt)) {
          return withExt;
        }
      }
      return null;
    };

    if (hasPathSep) {
      const absCandidate =
        path.isAbsolute(command) || /^[A-Za-z]:/.test(command)
          ? command
          : path.resolve(cwd, command);
      const hit = probeWinBase(absCandidate);
      return hit
        ? { command, found: true, resolvedPath: hit }
        : {
            command,
            found: false,
            resolvedPath: null,
            reason: `executable not found at ${absCandidate}`,
          };
    }

    // Never probe `cwd` for bare command names on Windows (prevents untrusted repo binary hijacking)
    const searchDirs = getEffectivePathString(env, 'win32')
      .split(';')
      .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);

    for (const dir of searchDirs) {
      const hit = probeWinBase(path.join(dir, command));
      if (hit) {
        return { command, found: true, resolvedPath: hit };
      }
    }

    return {
      command,
      found: false,
      resolvedPath: null,
      reason: `"${command}" (${winExts.join('/')}) not found on PATH`,
    };
  }

  // POSIX (`linux`, `darwin`, etc.)
  if (hasPathSep) {
    const absCandidate = path.resolve(cwd, command);
    const check = isPosixExecutable(absCandidate);
    if (check.executable) {
      return { command, found: true, resolvedPath: absCandidate };
    }
    return {
      command,
      found: false,
      resolvedPath: null,
      reason: check.exists
        ? `file exists without executable (+x) permission: ${absCandidate}`
        : `executable not found at ${absCandidate}`,
    };
  }

  const searchDirs = getEffectivePathString(env, platform)
    .split(':')
    .map((d) => d.trim())
    .filter(Boolean);

  let nonExecutableMatch: string | null = null;
  for (const dir of searchDirs) {
    const candidate = path.join(dir, command);
    const check = isPosixExecutable(candidate);
    if (check.executable) {
      return { command, found: true, resolvedPath: candidate };
    }
    if (check.exists && !nonExecutableMatch) {
      nonExecutableMatch = candidate;
    }
  }

  if (nonExecutableMatch) {
    return {
      command,
      found: false,
      resolvedPath: null,
      reason: `found "${nonExecutableMatch}" on PATH, but missing executable (+x) permission`,
    };
  }

  return {
    command,
    found: false,
    resolvedPath: null,
    reason: `"${command}" not found on PATH`,
  };
}

function quoteCmdToken(token: string): string {
  let escaped = token.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\+)$/, '$1$1');
  escaped = `"${escaped}"`;
  escaped = escaped.replace(/%/g, '%%');
  return escaped;
}

function runReadOnlyToolVersion(
  resolvedExecutable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { ok: boolean; versionOutput: string } {
  const safeEnv: NodeJS.ProcessEnv = {
    ...(process.platform === 'win32' && process.env.SystemRoot
      ? { SystemRoot: process.env.SystemRoot }
      : {}),
    ...(process.platform === 'win32' && process.env.ComSpec
      ? { ComSpec: process.env.ComSpec }
      : {}),
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    PYTHONDONTWRITEBYTECODE: '1',
    NO_COLOR: '1',
  };

  try {
    let file = resolvedExecutable;
    let spawnArgs = args;
    let windowsVerbatimArguments = false;

    if (isNodeScriptCommand(resolvedExecutable)) {
      file = process.execPath;
      spawnArgs = [resolvedExecutable, ...args];
    } else if (process.platform === 'win32') {
      const ext = path.extname(resolvedExecutable).toLowerCase();
      if (ext === '.cmd' || ext === '.bat') {
        file = lookupEnvValue(safeEnv, 'ComSpec', 'win32') || process.env.ComSpec || 'cmd.exe';
        const inner = [quoteCmdToken(resolvedExecutable), ...args.map(quoteCmdToken)].join(' ');
        spawnArgs = ['/d', '/s', '/c', `"${inner}"`];
        windowsVerbatimArguments = true;
      }
    }

    const res = spawnSync(file, spawnArgs, {
      cwd,
      env: safeEnv,
      shell: false,
      windowsVerbatimArguments,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 3000,
    });

    if (res.error || res.status !== 0) {
      return { ok: false, versionOutput: '' };
    }

    const rawOut = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0]?.trim() ?? '';
    return {
      ok: true,
      versionOutput: redactInlineSecrets(rawOut).text,
    };
  } catch {
    return { ok: false, versionOutput: '' };
  }
}

function parseNodeMajorVersion(versionStr: string): number | null {
  const cleaned = versionStr.trim().replace(/^v/i, '');
  const majorPart = cleaned.split('.')[0];
  if (!majorPart || !/^\d+$/.test(majorPart)) {
    return null;
  }
  return Number.parseInt(majorPart, 10);
}

function probeLocalVenvExecutable(
  workspace: WorkspaceInfo,
  relativeCandidates: string[],
  platform: NodeJS.Platform,
): string | null {
  const roots = [workspace.rootDir, ...workspace.repos.map((r) => r.path)];
  for (const root of roots) {
    for (const rel of relativeCandidates) {
      const full = path.join(root, rel);
      if (platform === 'win32') {
        if (isRegularFile(full)) return full;
      } else if (isPosixExecutable(full).executable) {
        return full;
      }
    }
  }
  return null;
}

function checkToolchain(params: {
  cwd: string;
  workspace: WorkspaceInfo;
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  platform: NodeJS.Platform;
}): DoctorCheckItem {
  const { cwd, workspace, env, nodeVersion, platform } = params;
  const canSpawnForPlatform = platform === process.platform;

  // 1. Node.js >= 20 (Required)
  const nodeMajor = parseNodeMajorVersion(nodeVersion);
  const nodeOk = nodeMajor !== null && nodeMajor >= 20;

  // 2. Git (Required)
  const gitProbe = resolveExecutableOnPath('git', { cwd, env, platform });
  let gitOk = gitProbe.found;
  let gitVersion = gitProbe.resolvedPath ? 'resolved' : '';
  if (gitProbe.found && gitProbe.resolvedPath && canSpawnForPlatform) {
    const ver = runReadOnlyToolVersion(gitProbe.resolvedPath, ['--version'], cwd, env);
    gitOk = ver.ok;
    gitVersion = ver.versionOutput || gitVersion;
  }

  // 3. Python (Optional -> missing only warns)
  let pythonPath = probeLocalVenvExecutable(
    workspace,
    platform === 'win32'
      ? ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe']
      : ['.venv/bin/python3', '.venv/bin/python', 'venv/bin/python3', 'venv/bin/python'],
    platform,
  );
  if (!pythonPath) {
    const py3 = resolveExecutableOnPath('python3', { cwd, env, platform });
    const py = py3.found ? py3 : resolveExecutableOnPath('python', { cwd, env, platform });
    pythonPath = py.resolvedPath;
  }
  let pythonOk = Boolean(pythonPath);
  let pythonVersion = '';
  if (pythonPath && canSpawnForPlatform) {
    const pyVer = runReadOnlyToolVersion(
      pythonPath,
      ['-c', 'import sys; print("Python " + sys.version.split()[0])'],
      cwd,
      env,
    );
    pythonOk = pyVer.ok;
    pythonVersion = pyVer.versionOutput;
  }

  // 4. Ruff (Optional -> missing only warns)
  let ruffPath = probeLocalVenvExecutable(
    workspace,
    platform === 'win32'
      ? ['.venv/Scripts/ruff.exe', 'venv/Scripts/ruff.exe']
      : ['.venv/bin/ruff', 'venv/bin/ruff'],
    platform,
  );
  if (!ruffPath) {
    ruffPath = resolveExecutableOnPath('ruff', { cwd, env, platform }).resolvedPath;
  }
  let ruffOk = Boolean(ruffPath);
  let ruffVersion = '';
  if (ruffPath && canSpawnForPlatform) {
    const rVer = runReadOnlyToolVersion(ruffPath, ['--version'], cwd, env);
    ruffOk = rVer.ok;
    ruffVersion = rVer.versionOutput;
  }

  // 5. Go (Optional -> missing only warns)
  const goProbe = resolveExecutableOnPath('go', { cwd, env, platform });
  let goOk = goProbe.found;
  let goVersion = '';
  if (goProbe.found && goProbe.resolvedPath && canSpawnForPlatform) {
    const gVer = runReadOnlyToolVersion(goProbe.resolvedPath, ['version'], cwd, env);
    goOk = gVer.ok;
    goVersion = gVer.versionOutput;
  }

  const requiredFailures: string[] = [];
  if (!nodeOk) {
    requiredFailures.push(`Node.js >= 20 required (detected: ${nodeVersion})`);
  }
  if (!gitOk) {
    requiredFailures.push(`Git is required (${gitProbe.reason ?? 'git --version failed'})`);
  }

  const optionalMissing: string[] = [];
  if (!pythonOk) optionalMissing.push('python');
  if (!ruffOk) optionalMissing.push('ruff');
  if (!goOk) optionalMissing.push('go');

  let status: DoctorCheckStatus = 'pass';
  let summary: string;
  let remediation: string | undefined;

  if (requiredFailures.length > 0) {
    status = 'fail';
    summary = requiredFailures.join('; ');
    remediation = 'Install Node.js >= 20 and Git, and ensure both are available on PATH.';
  } else if (optionalMissing.length > 0) {
    status = 'warn';
    summary = `Node v${nodeVersion} & Git ready; optional fast-gate tool(s) not installed: ${optionalMissing.join(', ')} (warn only).`;
    remediation =
      'Optional: install Python 3 / Ruff / Go if your SaaS workspace uses Python or Go incremental fast gates.';
  } else {
    status = 'pass';
    summary = `Node v${nodeVersion}, Git, Python, Ruff, and Go are all available.`;
  }

  return {
    id: 'toolchain',
    title: 'Runtime & Fast-Gate Toolchain',
    status,
    summary,
    ...(remediation ? { remediation } : {}),
    details: {
      node: { required: true, ok: nodeOk, version: nodeVersion },
      git: {
        required: true,
        ok: gitOk,
        path: gitProbe.resolvedPath,
        ...(gitVersion ? { version: gitVersion } : {}),
      },
      python: {
        required: false,
        ok: pythonOk,
        path: pythonOk ? pythonPath : null,
        ...(pythonVersion ? { version: pythonVersion } : {}),
      },
      ruff: {
        required: false,
        ok: ruffOk,
        path: ruffOk ? ruffPath : null,
        ...(ruffVersion ? { version: ruffVersion } : {}),
      },
      go: {
        required: false,
        ok: goOk,
        path: goOk ? goProbe.resolvedPath : null,
        ...(goVersion ? { version: goVersion } : {}),
      },
    },
  };
}

function defaultApiKeyEnvForProvider(provider: ApiProvider): string {
  switch (provider) {
    case 'anthropic':
      return 'ANTHROPIC_API_KEY';
    case 'gemini':
      return 'GEMINI_API_KEY';
    case 'openai-compatible':
    default:
      return 'OPENAI_API_KEY';
  }
}

function defaultCliCommandForAdapter(adapter: Exclude<AdapterKind, 'api'>): string {
  switch (adapter) {
    case 'agy':
      return 'agy';
    case 'cursor':
      return 'agent';
    case 'codex':
      return 'codex';
    case 'claude':
      return 'claude';
    case 'custom-cli':
      return '';
  }
}

function collectActiveRoleModelMap(config: CouncilConfig): Map<string, RoleSlotKey[]> {
  const map = new Map<string, RoleSlotKey[]>();
  const addRole = (modelId: string, role: RoleSlotKey): void => {
    const list = map.get(modelId) ?? [];
    if (!list.includes(role)) {
      list.push(role);
    }
    map.set(modelId, list);
  };

  addRole(config.roles.critic, 'critic');
  addRole(config.roles.judge, 'judge');
  addRole(config.roles.delta, 'delta');
  for (const reviewer of config.roles.code_reviewers) {
    addRole(reviewer, 'code_reviewers');
  }
  return map;
}

function checkConfigAndActiveRoles(params: {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): {
  item: DoctorCheckItem;
  effectiveConfig: CouncilConfig;
  configValid: boolean;
} {
  const { homeDir, env, platform } = params;
  const configPath = getConfigFilePath(homeDir);
  const exists = fs.existsSync(configPath);

  if (!exists) {
    const defaults = createDefaultConfig();
    return {
      effectiveConfig: defaults,
      configValid: true,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'warn',
        summary: `Config file not initialized yet at ${configPath} (using built-in subscription defaults).`,
        remediation: 'Run `council init` or `council install` to persist ~/.dev-council/config.yaml.',
        details: {
          configPath,
          exists: false,
          roles: defaults.roles,
          apiEnvChecks: [],
        },
      },
    };
  }

  let parsedRaw: unknown;
  try {
    const rawContent = fs.readFileSync(configPath, 'utf8');
    parsedRaw = YAML.parse(rawContent);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactInlineSecrets(rawMsg).text;
    const fallback = createDefaultConfig();
    return {
      effectiveConfig: fallback,
      configValid: false,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'fail',
        summary: `Failed to parse YAML in ${configPath}: ${safeMsg}`,
        remediation: 'Fix YAML syntax in config.yaml or reset with `council init --force`.',
        details: {
          configPath,
          exists: true,
          validYaml: false,
        },
      },
    };
  }

  const schemaErrors: string[] = [];

  if (!isPlainObject(parsedRaw)) {
    schemaErrors.push('Root value in config.yaml must be a YAML mapping/object.');
  } else {
    if (parsedRaw.roles !== undefined) {
      if (!isPlainObject(parsedRaw.roles)) {
        schemaErrors.push('`roles` must be a mapping/object.');
      } else {
        for (const slot of ['critic', 'judge', 'delta'] as const) {
          const val = parsedRaw.roles[slot];
          if (val !== undefined && (typeof val !== 'string' || val.trim().length === 0)) {
            schemaErrors.push(`\`roles.${slot}\` must be a non-empty model ID string.`);
          }
        }
        const cr = parsedRaw.roles.code_reviewers;
        if (
          cr !== undefined &&
          (!Array.isArray(cr) ||
            cr.length === 0 ||
            cr.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))
        ) {
          schemaErrors.push('`roles.code_reviewers` must be a non-empty array of model ID strings.');
        }
      }
    }

    if (parsedRaw.models !== undefined) {
      if (!isPlainObject(parsedRaw.models)) {
        schemaErrors.push('`models` must be a mapping/object.');
      } else {
        for (const [rawId, def] of Object.entries(parsedRaw.models)) {
          const id = redactInlineSecrets(rawId.trim() || '<empty>').text;
          if (!isPlainObject(def)) {
            schemaErrors.push(`Model "${id}" must be an object definition.`);
            continue;
          }
          if (
            typeof def.adapter !== 'string' ||
            !VALID_ADAPTER_KINDS.has(def.adapter as AdapterKind)
          ) {
            const badAdapter = redactInlineSecrets(String(def.adapter ?? '')).text;
            schemaErrors.push(
              `Model "${id}" has unsupported adapter "${badAdapter}".`,
            );
            continue;
          }
          if (typeof def.model !== 'string' || def.model.trim().length === 0) {
            schemaErrors.push(`Model "${id}" must specify a non-empty "model" name.`);
          }
          if (
            def.command !== undefined &&
            typeof def.command !== 'string'
          ) {
            schemaErrors.push(`Model "${id}" field "command" must be a string.`);
          }
          if (
            def.adapter === 'custom-cli' &&
            (typeof def.command !== 'string' || def.command.trim().length === 0)
          ) {
            schemaErrors.push(
              `Custom CLI model "${id}" requires a non-empty "command" field.`,
            );
          }
          if ('apiKey' in def || 'api_key' in def) {
            schemaErrors.push(
              `Model "${id}" contains a raw API key field in config.yaml; use "apiKeyEnv" with an environment variable name instead.`,
            );
          }
          if (
            def.apiKeyEnv !== undefined &&
            (typeof def.apiKeyEnv !== 'string' || def.apiKeyEnv.trim().length === 0)
          ) {
            schemaErrors.push(`Model "${id}" field "apiKeyEnv" must be a non-empty string.`);
          }
          if (
            def.baseUrlEnv !== undefined &&
            (typeof def.baseUrlEnv !== 'string' || def.baseUrlEnv.trim().length === 0)
          ) {
            schemaErrors.push(`Model "${id}" field "baseUrlEnv" must be a non-empty string.`);
          }
          if (
            def.adapter === 'api' &&
            def.provider !== undefined &&
            (typeof def.provider !== 'string' ||
              !VALID_API_PROVIDERS.has(def.provider as ApiProvider))
          ) {
            const badProvider = redactInlineSecrets(String(def.provider)).text;
            schemaErrors.push(`API model "${id}" has invalid provider "${badProvider}".`);
          }
        }
      }
    }

    if (parsedRaw.defaults !== undefined) {
      if (!isPlainObject(parsedRaw.defaults)) {
        schemaErrors.push('`defaults` must be a mapping/object.');
      } else {
        if (
          parsedRaw.defaults.maxRetries !== undefined &&
          (typeof parsedRaw.defaults.maxRetries !== 'number' ||
            !Number.isFinite(parsedRaw.defaults.maxRetries) ||
            parsedRaw.defaults.maxRetries < 0)
        ) {
          schemaErrors.push('`defaults.maxRetries` must be a non-negative number.');
        }
        if (
          parsedRaw.defaults.retryBaseDelayMs !== undefined &&
          (typeof parsedRaw.defaults.retryBaseDelayMs !== 'number' ||
            !Number.isFinite(parsedRaw.defaults.retryBaseDelayMs) ||
            parsedRaw.defaults.retryBaseDelayMs < 0)
        ) {
          schemaErrors.push('`defaults.retryBaseDelayMs` must be a non-negative number.');
        }
        if (
          parsedRaw.defaults.contextBudgetChars !== undefined &&
          (typeof parsedRaw.defaults.contextBudgetChars !== 'number' ||
            !Number.isFinite(parsedRaw.defaults.contextBudgetChars) ||
            parsedRaw.defaults.contextBudgetChars <= 0)
        ) {
          schemaErrors.push('`defaults.contextBudgetChars` must be a positive number.');
        }
        if (
          parsedRaw.defaults.protectAiCredits !== undefined &&
          typeof parsedRaw.defaults.protectAiCredits !== 'boolean'
        ) {
          schemaErrors.push('`defaults.protectAiCredits` must be a boolean.');
        }
      }
    }
  }

  const effectiveConfig = loadConfig(homeDir);
  const activeRoleMap = collectActiveRoleModelMap(effectiveConfig);

  // Never store or expose raw API key values — strictly boolean `present`
  const apiEnvChecks: Array<{
    modelId: string;
    roles: RoleSlotKey[];
    provider: ApiProvider;
    apiKeyEnv: string;
    present: boolean;
    baseUrlEnv?: string;
    baseUrlPresent?: boolean;
  }> = [];

  for (const [modelId, roles] of activeRoleMap.entries()) {
    const modelDef: ModelDefinition | undefined = effectiveConfig.models[modelId];
    if (!modelDef) {
      schemaErrors.push(
        `Active role(s) [${roles.join(', ')}] reference undefined model "${redactInlineSecrets(modelId).text}".`,
      );
      continue;
    }

    if (modelDef.adapter === 'api') {
      const provider: ApiProvider =
        typeof modelDef.provider === 'string' &&
        VALID_API_PROVIDERS.has(modelDef.provider as ApiProvider)
          ? (modelDef.provider as ApiProvider)
          : 'openai-compatible';
      const rawEnvName =
        typeof modelDef.apiKeyEnv === 'string' && modelDef.apiKeyEnv.trim().length > 0
          ? modelDef.apiKeyEnv.trim()
          : defaultApiKeyEnvForProvider(provider);

      if (!isSafeEnvVarIdentifier(rawEnvName)) {
        schemaErrors.push(
          `Active API model "${modelId}" has an invalid or secret-like apiKeyEnv setting (configure an environment variable NAME such as OPENAI_API_KEY, never a raw secret).`,
        );
        apiEnvChecks.push({
          modelId,
          roles,
          provider,
          apiKeyEnv: '[REDACTED_INVALID_ENV_NAME]',
          present: false,
        });
        continue;
      }

      const keyPresent = Boolean(lookupEnvValue(env, rawEnvName, platform)?.trim());
      const rawBaseEnv =
        typeof modelDef.baseUrlEnv === 'string' ? modelDef.baseUrlEnv.trim() : '';
      const validBaseEnv =
        rawBaseEnv && isSafeEnvVarIdentifier(rawBaseEnv) ? rawBaseEnv : undefined;
      const basePresent = validBaseEnv
        ? Boolean(lookupEnvValue(env, validBaseEnv, platform)?.trim())
        : undefined;

      apiEnvChecks.push({
        modelId,
        roles,
        provider,
        apiKeyEnv: rawEnvName,
        present: keyPresent,
        ...(validBaseEnv ? { baseUrlEnv: validBaseEnv, baseUrlPresent: basePresent } : {}),
      });

      if (!keyPresent) {
        schemaErrors.push(
          `Active API model "${modelId}" ([${roles.join(', ')}]) requires environment variable ${rawEnvName} (present: false).`,
        );
      }
    }
  }

  if (schemaErrors.length > 0) {
    return {
      effectiveConfig,
      configValid: false,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'fail',
        summary: schemaErrors.map((e) => redactInlineSecrets(e).text).join(' '),
        remediation:
          'Fix invalid entries in ~/.dev-council/config.yaml, export missing API key env vars, or switch roles with `council use <role> <model>`.',
        details: {
          configPath,
          exists: true,
          roles: effectiveConfig.roles,
          errors: schemaErrors.map((e) => redactInlineSecrets(e).text),
          apiEnvChecks,
        },
      },
    };
  }

  return {
    effectiveConfig,
    configValid: true,
    item: {
      id: 'config',
      title: 'Global Configuration & Active Roles',
      status: 'pass',
      summary: `Valid config.yaml (${configPath}); active roles -> critic=${effectiveConfig.roles.critic}, judge=${effectiveConfig.roles.judge}, delta=${effectiveConfig.roles.delta}, code_reviewers=[${effectiveConfig.roles.code_reviewers.join(', ')}].`,
      details: {
        configPath,
        exists: true,
        roles: effectiveConfig.roles,
        apiEnvChecks,
      },
    },
  };
}

function checkActiveSubscriptionClis(params: {
  config: CouncilConfig;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): DoctorCheckItem {
  const { config, cwd, env, platform } = params;
  const activeRoleMap = collectActiveRoleModelMap(config);

  const cliEntries: Array<{
    modelId: string;
    roles: RoleSlotKey[];
    adapter: Exclude<AdapterKind, 'api'>;
    command: string;
    found: boolean;
    resolvedPath: string | null;
    reason?: string;
  }> = [];

  for (const [modelId, roles] of activeRoleMap.entries()) {
    const modelDef = config.models[modelId];
    if (!modelDef || modelDef.adapter === 'api') {
      continue;
    }

    const command =
      (typeof modelDef.command === 'string' ? modelDef.command.trim() : '') ||
      defaultCliCommandForAdapter(modelDef.adapter);
    const probe = resolveExecutableOnPath(command, { cwd, env, platform });

    cliEntries.push({
      modelId,
      roles,
      adapter: modelDef.adapter,
      command,
      found: probe.found,
      resolvedPath: probe.resolvedPath,
      ...(probe.reason ? { reason: redactInlineSecrets(probe.reason).text } : {}),
    });
  }

  if (cliEntries.length === 0) {
    return {
      id: 'subscription-cli',
      title: 'Active Subscription CLI Executables',
      status: 'pass',
      summary: 'No subscription CLI adapters referenced by active roles (API mode active).',
      details: { clis: [] },
    };
  }

  const missing = cliEntries.filter((c) => !c.found);
  if (missing.length > 0) {
    const detailText = missing
      .map(
        (m) =>
          `${m.modelId} (${m.adapter} -> "${m.command || '<empty>'}"): ${m.reason ?? 'not found on PATH'}`,
      )
      .join('; ');
    return {
      id: 'subscription-cli',
      title: 'Active Subscription CLI Executables',
      status: 'fail',
      summary: `Missing subscription CLI executable(s) for active role(s): ${detailText}`,
      remediation:
        'Install the missing CLI on PATH, or hot-switch active roles via `council use <role> <model>` (see `council model list`).',
      details: { clis: cliEntries },
    };
  }

  const uniqueResolved = Array.from(
    new Set(cliEntries.map((c) => `${c.command} (${c.resolvedPath})`)),
  );
  return {
    id: 'subscription-cli',
    title: 'Active Subscription CLI Executables',
    status: 'pass',
    summary: `All active subscription CLI executables resolved: ${uniqueResolved.join(', ')}.`,
    details: { clis: cliEntries },
  };
}

function checkAgyAiCreditsProtection(config: CouncilConfig): DoctorCheckItem {
  const activeRoleMap = collectActiveRoleModelMap(config);
  const agyModels: string[] = [];

  for (const modelId of activeRoleMap.keys()) {
    const def = config.models[modelId];
    if (def?.adapter === 'agy') {
      agyModels.push(modelId);
    }
  }

  const agyActive = agyModels.length > 0;
  const protectAiCredits = Boolean(config.defaults.protectAiCredits);

  if (agyActive && protectAiCredits) {
    return {
      id: 'agy-credits-guard',
      title: 'Antigravity AI Credits Overage Guard',
      status: 'warn',
      summary: `Antigravity (\`agy\`) is active (${agyModels.join(', ')}) with protectAiCredits=true: please disable "Use AI Credits" (overage auto-billing) in Antigravity Settings to prevent unexpected overage charges.`,
      remediation:
        'Open Antigravity Settings -> Account / Models and turn OFF "Use AI Credits" so exhausted subscription quota triggers safe 429 backoff instead of paid credit deduction.',
      details: {
        agyActive: true,
        activeAgyModels: agyModels,
        protectAiCredits: true,
        reminderRequired: true,
      },
    };
  }

  if (!agyActive) {
    return {
      id: 'agy-credits-guard',
      title: 'Antigravity AI Credits Overage Guard',
      status: 'pass',
      summary: 'Antigravity (`agy`) is not used by active roles; Use AI Credits reminder not needed.',
      details: {
        agyActive: false,
        activeAgyModels: [],
        protectAiCredits,
        reminderRequired: false,
      },
    };
  }

  return {
    id: 'agy-credits-guard',
    title: 'Antigravity AI Credits Overage Guard',
    status: 'pass',
    summary: 'protectAiCredits reminder disabled via config.yaml (`defaults.protectAiCredits: false`).',
    details: {
      agyActive: true,
      activeAgyModels: agyModels,
      protectAiCredits: false,
      reminderRequired: false,
    },
  };
}

function checkWorkspaceAndGitExcludes(params: {
  cwd: string;
  homeDir: string;
  workspace: WorkspaceInfo;
}): DoctorCheckItem {
  const { cwd, homeDir, workspace } = params;

  // Inspect linked workspace registry in read-only mode for stale/missing repo paths
  const canonicalCwd = canonicalizePath(cwd);
  const enclosingRepo = findEnclosingGitRoot(canonicalCwd);
  const candidates = new Set(
    enclosingRepo ? [canonicalCwd, enclosingRepo] : [canonicalCwd],
  );
  const registry = loadWorkspaceRegistry(homeDir);
  const matchedGroup = registry.groups.find(
    (g) => candidates.has(g.primaryRoot) || g.repos.some((r) => candidates.has(r.path)),
  );
  const brokenLinkedPaths = matchedGroup
    ? matchedGroup.repos.filter((r) => !resolveGitDirs(r.path)).map((r) => r.path)
    : [];

  const reposView = workspace.repos.map((r) => ({
    id: r.id,
    name: r.name,
    role: r.role,
    stack: r.stack,
    path: r.path,
    excludeConfigured: r.excludeConfigured,
  }));

  if (workspace.mode === 'none' || workspace.repos.length === 0) {
    return {
      id: 'workspace',
      title: 'Workspace Multi-Repo & .git/info/exclude Status',
      status: 'warn',
      summary: `No Git repository detected at ${workspace.rootDir} (mode: none).`,
      remediation:
        'Open a Git repository, a parent folder containing Vue/Python/Go sub-repos, or bind scattered repos via `council link <paths...>`.',
      details: {
        mode: workspace.mode,
        rootDir: workspace.rootDir,
        devFlowDir: workspace.devFlowDir,
        repos: [],
        brokenLinkedPaths,
      },
    };
  }

  const missingExcludes = workspace.repos.filter((r) => !r.excludeConfigured);

  if (missingExcludes.length > 0 || brokenLinkedPaths.length > 0) {
    const parts: string[] = [];
    if (missingExcludes.length > 0) {
      parts.push(
        `${missingExcludes.length}/${workspace.repos.length} repo(s) do not yet exclude .dev-flow/ in .git/info/exclude (${missingExcludes.map((r) => r.name).join(', ')})`,
      );
    }
    if (brokenLinkedPaths.length > 0) {
      parts.push(`missing linked repo path(s): ${brokenLinkedPaths.join(', ')}`);
    }

    return {
      id: 'workspace',
      title: 'Workspace Multi-Repo & .git/info/exclude Status',
      status: 'warn',
      summary: `Detected ${workspace.mode} workspace (${workspace.repos.length} repo(s)); ${parts.join('; ')}.`,
      remediation:
        'Run `council init` or `council start <task>` to configure `.git/info/exclude` automatically without touching `.gitignore`.',
      details: {
        mode: workspace.mode,
        rootDir: workspace.rootDir,
        devFlowDir: workspace.devFlowDir,
        ...(workspace.linkedGroupId ? { linkedGroupId: workspace.linkedGroupId } : {}),
        repos: reposView,
        brokenLinkedPaths,
      },
    };
  }

  const rolesSummary = workspace.repos
    .map((r) => `${r.name}[${r.role}:${r.stack}]`)
    .join(', ');

  return {
    id: 'workspace',
    title: 'Workspace Multi-Repo & .git/info/exclude Status',
    status: 'pass',
    summary: `Detected ${workspace.mode} workspace (${workspace.repos.length} repo(s): ${rolesSummary}); .dev-flow/ excluded in all .git/info/exclude files.`,
    details: {
      mode: workspace.mode,
      rootDir: workspace.rootDir,
      devFlowDir: workspace.devFlowDir,
      ...(workspace.linkedGroupId ? { linkedGroupId: workspace.linkedGroupId } : {}),
      repos: reposView,
      brokenLinkedPaths: [],
    },
  };
}

/**
 * Runs all 5 pure read-only environment, configuration, CLI binary, billing guard,
 * and multi-repo workspace checks without mutating any files or invoking model completions.
 */
export function runDoctor(options?: RunDoctorOptions): DoctorReport {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  if (options?.cwd !== undefined) {
    if (options.cwd.trim().length === 0) {
      throw new Error('--cwd cannot be empty.');
    }
    const candidateCwd = path.resolve(options.cwd.trim());
    if (!fs.existsSync(candidateCwd) || !fs.statSync(candidateCwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${candidateCwd}`);
    }
  }
  const cwd = options?.cwd?.trim() ? path.resolve(options.cwd.trim()) : process.cwd();
  const envHome = lookupEnvValue(env, 'DEV_COUNCIL_HOME', platform)?.trim();
  const homeDir = options?.homeDir?.trim()
    ? path.resolve(options.homeDir.trim())
    : envHome
      ? path.resolve(envHome)
      : getCouncilHomeDir();
  const nodeVersion = options?.nodeVersion ?? process.versions.node;

  // Strictly read-only workspace resolution (`ensureExclude: false`)
  const workspace = resolveWorkspace(cwd, { homeDir, ensureExclude: false });

  const check1 = checkToolchain({
    cwd,
    workspace,
    env,
    nodeVersion,
    platform,
  });

  const configOutcome = checkConfigAndActiveRoles({
    homeDir,
    env,
    platform,
  });

  const check3 = checkActiveSubscriptionClis({
    config: configOutcome.effectiveConfig,
    cwd,
    env,
    platform,
  });

  const check4 = checkAgyAiCreditsProtection(configOutcome.effectiveConfig);

  const check5 = checkWorkspaceAndGitExcludes({
    cwd,
    homeDir,
    workspace,
  });

  const checks: DoctorCheckItem[] = [
    check1,
    configOutcome.item,
    check3,
    check4,
    check5,
  ];

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    ok: summary.fail === 0,
    summary,
    checks,
  };
}

function formatStatusBadge(status: DoctorCheckStatus): string {
  switch (status) {
    case 'pass':
      return '[PASS]';
    case 'warn':
      return '[WARN]';
    case 'fail':
      return '[FAIL]';
  }
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description(
      'Run read-only environment, config.yaml, subscription CLI, Antigravity AI Credits, and multi-repo workspace checks',
    )
    .option('--strict', 'Exit with non-zero code when any required check fails (fail > 0)', false)
    .option('--cwd <dir>', 'Inspect a specific working directory instead of current directory')
    .option('--json', 'Output machine-readable JSON', false)
    .action((opts: DoctorCliOptions) => {
      if (opts.cwd !== undefined && opts.cwd.trim().length === 0) {
        throw new Error('--cwd cannot be empty.');
      }

      const report = runDoctor({
        cwd: opts.cwd,
      });

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write('dev-council doctor (read-only diagnostics)\n\n');
        for (const check of report.checks) {
          process.stdout.write(
            `  ${formatStatusBadge(check.status)} ${check.title}\n        ${check.summary}\n`,
          );
          if (check.remediation && check.status !== 'pass') {
            process.stdout.write(`        Hint: ${check.remediation}\n`);
          }
        }
        process.stdout.write(
          `\nSummary: ok=${report.ok} (pass=${report.summary.pass}, warn=${report.summary.warn}, fail=${report.summary.fail})\n`,
        );
      }

      if (opts.strict && report.summary.fail > 0) {
        throw new CliExitError(
          `Doctor strict check failed (${report.summary.fail} failing check(s)).`,
          1,
        );
      }
    });
}
