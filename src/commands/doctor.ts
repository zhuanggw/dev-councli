import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import YAML from 'yaml';
import { defaultApiKeyEnvForProvider } from '../adapters/api.js';
import {
  resolveExecutableOnPath,
  resolveSpawnTarget,
  type ExecutableProbeResult,
} from '../adapters/index.js';
import { createDefaultConfig, loadConfig, VALID_ADAPTER_KINDS } from '../config.js';
import { redactInlineSecrets } from '../context-pack.js';
import {
  canonicalizePath,
  getConfigFilePath,
  getCouncilHomeDir,
  lookupEnvCaseInsensitive,
} from '../paths.js';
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

export { resolveExecutableOnPath, type ExecutableProbeResult };

const VALID_API_PROVIDERS = new Set<ApiProvider>([
  'openai-compatible',
  'anthropic',
  'gemini',
]);

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOKS_LIKE_RAW_SECRET_RE =
  /^(?:sk[_-][A-Za-z0-9_-]{12,}|rk[_-][A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,})$/;

const PYTHON_PROBE_ARGS = [
  '-c',
  'import sys; sys.exit(1) if sys.version_info < (3, 6) else print("Python " + sys.version.split()[0])',
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
    const target = resolveSpawnTarget(resolvedExecutable, args, cwd, safeEnv);
    const res = spawnSync(target.file, target.args, {
      cwd,
      env: safeEnv,
      shell: false,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 3000,
    });
    if (res.error || res.status !== 0) {
      return { ok: false, versionOutput: '' };
    }
    const firstLine = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0]?.trim() ?? '';
    return { ok: true, versionOutput: redactInlineSecrets(firstLine).text };
  } catch {
    return { ok: false, versionOutput: '' };
  }
}

function probeOptionalToolWithFallback(params: {
  candidates: string[];
  versionArgs: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): { ok: boolean; path: string | null; version: string } {
  const { candidates, versionArgs, cwd, env, platform } = params;
  const canSpawn = platform === process.platform;

  for (const candidate of candidates) {
    const probe = resolveExecutableOnPath(candidate, { cwd, env, platform });
    if (!probe.found || !probe.resolvedPath) {
      continue;
    }
    if (!canSpawn) {
      return { ok: true, path: probe.resolvedPath, version: '' };
    }
    const ver = runReadOnlyToolVersion(probe.resolvedPath, versionArgs, cwd, env);
    if (ver.ok) {
      return { ok: true, path: probe.resolvedPath, version: ver.versionOutput };
    }
  }
  return { ok: false, path: null, version: '' };
}

function collectVenvCandidates(
  workspace: WorkspaceInfo,
  relativeCandidates: string[],
): string[] {
  const roots = [workspace.rootDir, ...workspace.repos.map((r) => r.path)];
  const out: string[] = [];
  for (const root of roots) {
    for (const rel of relativeCandidates) {
      out.push(path.join(root, rel));
    }
  }
  return out;
}

function checkToolchain(params: {
  cwd: string;
  workspace: WorkspaceInfo;
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  platform: NodeJS.Platform;
}): DoctorCheckItem {
  const { cwd, workspace, env, nodeVersion, platform } = params;
  const canSpawn = platform === process.platform;

  const majorPart = nodeVersion.trim().replace(/^v/i, '').split('.')[0] ?? '';
  const nodeMajor = /^\d+$/.test(majorPart) ? Number.parseInt(majorPart, 10) : null;
  const nodeOk = nodeMajor !== null && nodeMajor >= 20;

  const gitProbe = resolveExecutableOnPath('git', { cwd, env, platform });
  let gitOk = gitProbe.found;
  let gitVersion = '';
  if (gitProbe.found && gitProbe.resolvedPath && canSpawn) {
    const ver = runReadOnlyToolVersion(gitProbe.resolvedPath, ['--version'], cwd, env);
    gitOk = ver.ok;
    gitVersion = ver.versionOutput;
  }

  const pyRes = probeOptionalToolWithFallback({
    candidates: [
      ...collectVenvCandidates(
        workspace,
        platform === 'win32'
          ? ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe']
          : ['.venv/bin/python3', '.venv/bin/python', 'venv/bin/python3', 'venv/bin/python'],
      ),
      'python3',
      'python',
    ],
    versionArgs: PYTHON_PROBE_ARGS,
    cwd,
    env,
    platform,
  });

  const ruffRes = probeOptionalToolWithFallback({
    candidates: [
      ...collectVenvCandidates(
        workspace,
        platform === 'win32'
          ? ['.venv/Scripts/ruff.exe', 'venv/Scripts/ruff.exe']
          : ['.venv/bin/ruff', 'venv/bin/ruff'],
      ),
      'ruff',
    ],
    versionArgs: ['--version'],
    cwd,
    env,
    platform,
  });

  const goRes = probeOptionalToolWithFallback({
    candidates: ['go'],
    versionArgs: ['version'],
    cwd,
    env,
    platform,
  });

  const requiredFailures: string[] = [];
  if (!nodeOk) requiredFailures.push(`Node.js >= 20 required (detected: ${nodeVersion})`);
  if (!gitOk) requiredFailures.push(`Git is required (${gitProbe.reason ?? 'git --version failed'})`);

  const optionalMissing = [
    ...(!pyRes.ok ? ['python'] : []),
    ...(!ruffRes.ok ? ['ruff'] : []),
    ...(!goRes.ok ? ['go'] : []),
  ];

  const status: DoctorCheckStatus =
    requiredFailures.length > 0 ? 'fail' : optionalMissing.length > 0 ? 'warn' : 'pass';
  const summary =
    requiredFailures.length > 0
      ? requiredFailures.join('; ')
      : optionalMissing.length > 0
        ? `Node v${nodeVersion} & Git ready; optional fast-gate tool(s) not installed: ${optionalMissing.join(', ')} (warn only).`
        : `Node v${nodeVersion}, Git, Python, Ruff, and Go are all available.`;
  const remediation =
    requiredFailures.length > 0
      ? 'Install Node.js >= 20 and Git, and ensure both are available on PATH.'
      : optionalMissing.length > 0
        ? 'Optional: install Python 3 / Ruff / Go if your SaaS workspace uses Python or Go incremental fast gates.'
        : undefined;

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
        path: gitOk ? gitProbe.resolvedPath : null,
        ...(gitVersion ? { version: gitVersion } : {}),
      },
      python: {
        required: false,
        ok: pyRes.ok,
        path: pyRes.path,
        ...(pyRes.version ? { version: pyRes.version } : {}),
      },
      ruff: {
        required: false,
        ok: ruffRes.ok,
        path: ruffRes.path,
        ...(ruffRes.version ? { version: ruffRes.version } : {}),
      },
      go: {
        required: false,
        ok: goRes.ok,
        path: goRes.path,
        ...(goRes.version ? { version: goRes.version } : {}),
      },
    },
  };
}

function defaultCliCommandForAdapter(adapter: Exclude<AdapterKind, 'api'>): string {
  const defaults: Record<Exclude<AdapterKind, 'api'>, string> = {
    agy: 'agy',
    cursor: 'agent',
    codex: 'codex',
    claude: 'claude',
    'custom-cli': '',
  };
  return defaults[adapter];
}

function collectActiveRoleModelMap(config: CouncilConfig): Map<string, RoleSlotKey[]> {
  const map = new Map<string, RoleSlotKey[]>();
  const addRole = (modelId: string, role: RoleSlotKey): void => {
    const list = map.get(modelId) ?? [];
    if (!list.includes(role)) list.push(role);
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

function validateRawConfigDocument(
  parsedRaw: unknown,
  invalidModelIdsOut: Set<string>,
): string[] {
  const errors: string[] = [];
  if (!isPlainObject(parsedRaw)) {
    errors.push('Root value in config.yaml must be a YAML mapping/object.');
    return errors;
  }

  if (parsedRaw.version !== undefined && parsedRaw.version !== 1) {
    errors.push('`version` in config.yaml must be 1.');
  }

  if (parsedRaw.roles !== undefined) {
    if (!isPlainObject(parsedRaw.roles)) {
      errors.push('`roles` must be a mapping/object.');
    } else {
      for (const slot of ['critic', 'judge', 'delta'] as const) {
        const val = parsedRaw.roles[slot];
        if (val !== undefined && (typeof val !== 'string' || val.trim().length === 0)) {
          errors.push(`\`roles.${slot}\` must be a non-empty model ID string.`);
        }
      }
      const cr = parsedRaw.roles.code_reviewers;
      if (
        cr !== undefined &&
        (!Array.isArray(cr) ||
          cr.length === 0 ||
          cr.some((entry) => typeof entry !== 'string' || entry.trim().length === 0))
      ) {
        errors.push('`roles.code_reviewers` must be a non-empty array of model ID strings.');
      }
    }
  }

  if (parsedRaw.models !== undefined) {
    if (!isPlainObject(parsedRaw.models)) {
      errors.push('`models` must be a mapping/object.');
    } else {
      for (const [rawId, def] of Object.entries(parsedRaw.models)) {
        const trimmedId = rawId.trim();
        const id = redactInlineSecrets(trimmedId || '<empty>').text;
        const markBad = (msg: string): void => {
          if (trimmedId) invalidModelIdsOut.add(trimmedId);
          errors.push(msg);
        };

        if (!isPlainObject(def)) {
          markBad(`Model "${id}" must be an object definition.`);
          continue;
        }
        if (
          typeof def.adapter !== 'string' ||
          !VALID_ADAPTER_KINDS.has(def.adapter as AdapterKind)
        ) {
          markBad(
            `Model "${id}" has unsupported adapter "${redactInlineSecrets(String(def.adapter ?? '')).text}".`,
          );
          continue;
        }
        if (typeof def.model !== 'string' || def.model.trim().length === 0) {
          markBad(`Model "${id}" must specify a non-empty "model" name.`);
        }
        if (def.command !== undefined && typeof def.command !== 'string') {
          markBad(`Model "${id}" field "command" must be a string.`);
        }
        if (
          def.adapter === 'custom-cli' &&
          (typeof def.command !== 'string' || def.command.trim().length === 0)
        ) {
          markBad(`Custom CLI model "${id}" requires a non-empty "command" field.`);
        }
        if (
          def.argsTemplate !== undefined &&
          (!Array.isArray(def.argsTemplate) ||
            def.argsTemplate.some((item) => typeof item !== 'string'))
        ) {
          markBad(`Model "${id}" field "argsTemplate" must be an array of strings.`);
        }
        if (
          def.timeoutSec !== undefined &&
          (typeof def.timeoutSec !== 'number' ||
            !Number.isFinite(def.timeoutSec) ||
            def.timeoutSec <= 0)
        ) {
          markBad(`Model "${id}" field "timeoutSec" must be a positive number.`);
        }
        if (
          def.agent !== undefined &&
          def.agent !== false &&
          (typeof def.agent !== 'string' || def.agent.trim().length === 0)
        ) {
          markBad(`Model "${id}" field "agent" must be a non-empty string or false.`);
        }
        if (
          def.effort !== undefined &&
          (typeof def.effort !== 'string' ||
            !['low', 'medium', 'high', 'xhigh', 'max'].includes(def.effort))
        ) {
          markBad(`Model "${id}" field "effort" must be one of: low, medium, high, xhigh, max.`);
        }
        if (
          def.disableSlashCommands !== undefined &&
          typeof def.disableSlashCommands !== 'boolean'
        ) {
          markBad(`Model "${id}" field "disableSlashCommands" must be a boolean.`);
        }
        if (
          def.outputFormat !== undefined &&
          def.outputFormat !== 'json' &&
          def.outputFormat !== 'stream-json'
        ) {
          markBad(`Model "${id}" field "outputFormat" must be "json" or "stream-json".`);
        }
        if (def.useJsonSchema !== undefined && typeof def.useJsonSchema !== 'boolean') {
          markBad(`Model "${id}" field "useJsonSchema" must be a boolean.`);
        }
        if ('apiKey' in def || 'api_key' in def) {
          markBad(
            `Model "${id}" contains a raw API key field in config.yaml; use "apiKeyEnv" with an environment variable name instead.`,
          );
        }
        if ('baseUrl' in def || 'base_url' in def) {
          markBad(
            `Model "${id}" contains a literal "baseUrl" field in config.yaml; use "baseUrlEnv" with an environment variable name instead.`,
          );
        }
        if (def.apiKeyEnv !== undefined) {
          if (typeof def.apiKeyEnv !== 'string' || !isSafeEnvVarIdentifier(def.apiKeyEnv.trim())) {
            markBad(
              `Model "${id}" has an invalid or secret-like "apiKeyEnv" setting (configure an environment variable NAME such as OPENAI_API_KEY, never a raw secret).`,
            );
          }
        }
        if (def.baseUrlEnv !== undefined) {
          if (typeof def.baseUrlEnv !== 'string' || !isSafeEnvVarIdentifier(def.baseUrlEnv.trim())) {
            markBad(
              `Model "${id}" has an invalid "baseUrlEnv" setting (configure an environment variable NAME such as OPENAI_BASE_URL, never a literal URL or token).`,
            );
          }
        }
        if (
          def.adapter === 'api' &&
          def.provider !== undefined &&
          (typeof def.provider !== 'string' ||
            !VALID_API_PROVIDERS.has(def.provider as ApiProvider))
        ) {
          markBad(
            `API model "${id}" has invalid provider "${redactInlineSecrets(String(def.provider)).text}".`,
          );
        }
      }
    }
  }

  if (parsedRaw.defaults !== undefined) {
    if (!isPlainObject(parsedRaw.defaults)) {
      errors.push('`defaults` must be a mapping/object.');
    } else {
      const d = parsedRaw.defaults;
      if (d.maxRetries !== undefined && (typeof d.maxRetries !== 'number' || !Number.isFinite(d.maxRetries) || d.maxRetries < 0)) {
        errors.push('`defaults.maxRetries` must be a non-negative number.');
      }
      if (d.retryBaseDelayMs !== undefined && (typeof d.retryBaseDelayMs !== 'number' || !Number.isFinite(d.retryBaseDelayMs) || d.retryBaseDelayMs < 0)) {
        errors.push('`defaults.retryBaseDelayMs` must be a non-negative number.');
      }
      if (d.contextBudgetChars !== undefined && (typeof d.contextBudgetChars !== 'number' || !Number.isFinite(d.contextBudgetChars) || d.contextBudgetChars <= 0)) {
        errors.push('`defaults.contextBudgetChars` must be a positive number.');
      }
      if (d.protectAiCredits !== undefined && typeof d.protectAiCredits !== 'boolean') {
        errors.push('`defaults.protectAiCredits` must be a boolean.');
      }
    }
  }

  return errors;
}

function checkConfigAndActiveRoles(params: {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): {
  item: DoctorCheckItem;
  effectiveConfig: CouncilConfig | null;
} {
  const { homeDir, env, platform } = params;
  const configPath = getConfigFilePath(homeDir);

  if (!fs.existsSync(configPath)) {
    const defaults = createDefaultConfig();
    return {
      effectiveConfig: defaults,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'warn',
        summary: `Config file not initialized yet at ${configPath} (using built-in subscription defaults).`,
        remediation: 'Run `council init` or `council install` to persist ~/.dev-council/config.yaml.',
        details: { configPath, exists: false, roles: defaults.roles, apiEnvChecks: [] },
      },
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = YAML.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    const safeMsg = redactInlineSecrets(err instanceof Error ? err.message : String(err)).text;
    return {
      effectiveConfig: null,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'fail',
        summary: `Failed to parse YAML in ${configPath}: ${safeMsg}`,
        remediation: 'Fix YAML syntax in config.yaml or reset with `council init --force`.',
        details: { configPath, exists: true, validYaml: false },
      },
    };
  }

  const invalidModelIds = new Set<string>();
  const schemaErrors = validateRawConfigDocument(parsedRaw, invalidModelIds);
  if (!isPlainObject(parsedRaw)) {
    return {
      effectiveConfig: null,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'fail',
        summary: schemaErrors.join(' '),
        remediation: 'Fix root structure in config.yaml or reset with `council init --force`.',
        details: { configPath, exists: true, validYaml: false, errors: schemaErrors },
      },
    };
  }

  const effectiveConfig = loadConfig(homeDir);
  const activeRoleMap = collectActiveRoleModelMap(effectiveConfig);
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
    if (invalidModelIds.has(modelId)) {
      continue;
    }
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
          ? modelDef.provider
          : 'openai-compatible';
      const rawEnvName =
        typeof modelDef.apiKeyEnv === 'string' && modelDef.apiKeyEnv.trim().length > 0
          ? modelDef.apiKeyEnv.trim()
          : defaultApiKeyEnvForProvider(provider);

      const keyPresent = Boolean(lookupEnvCaseInsensitive(env, rawEnvName, platform)?.trim());
      const rawBaseEnv =
        typeof modelDef.baseUrlEnv === 'string' ? modelDef.baseUrlEnv.trim() : '';
      const validBaseEnv =
        rawBaseEnv && isSafeEnvVarIdentifier(rawBaseEnv) ? rawBaseEnv : undefined;
      const basePresent = validBaseEnv
        ? Boolean(lookupEnvCaseInsensitive(env, validBaseEnv, platform)?.trim())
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
    const safeErrors = schemaErrors.map((e) => redactInlineSecrets(e).text);
    return {
      effectiveConfig,
      item: {
        id: 'config',
        title: 'Global Configuration & Active Roles',
        status: 'fail',
        summary: safeErrors.join(' '),
        remediation:
          'Fix invalid entries in ~/.dev-council/config.yaml, export missing API key env vars, or switch roles with `council use <role> <model>`.',
        details: { configPath, exists: true, roles: effectiveConfig.roles, errors: safeErrors, apiEnvChecks },
      },
    };
  }

  return {
    effectiveConfig,
    item: {
      id: 'config',
      title: 'Global Configuration & Active Roles',
      status: 'pass',
      summary: `Valid config.yaml (${configPath}); active roles -> critic=${effectiveConfig.roles.critic}, judge=${effectiveConfig.roles.judge}, delta=${effectiveConfig.roles.delta}, code_reviewers=[${effectiveConfig.roles.code_reviewers.join(', ')}].`,
      details: { configPath, exists: true, roles: effectiveConfig.roles, apiEnvChecks },
    },
  };
}

function checkActiveSubscriptionClis(params: {
  config: CouncilConfig | null;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): DoctorCheckItem {
  const { config, cwd, env, platform } = params;
  if (!config) {
    return {
      id: 'subscription-cli',
      title: 'Active Subscription CLI Executables',
      status: 'warn',
      summary: 'Skipped subscription CLI probe because config.yaml could not be parsed.',
      details: { clis: [] },
    };
  }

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
    if (!modelDef || modelDef.adapter === 'api') continue;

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
      .map((m) => `${m.modelId} (${m.adapter} -> "${m.command || '<empty>'}"): ${m.reason ?? 'not found on PATH'}`)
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

  const uniqueResolved = Array.from(new Set(cliEntries.map((c) => `${c.command} (${c.resolvedPath})`)));
  return {
    id: 'subscription-cli',
    title: 'Active Subscription CLI Executables',
    status: 'pass',
    summary: `All active subscription CLI executables resolved: ${uniqueResolved.join(', ')}.`,
    details: { clis: cliEntries },
  };
}

function checkAgyAiCreditsProtection(config: CouncilConfig | null): DoctorCheckItem {
  if (!config) {
    return {
      id: 'agy-credits-guard',
      title: 'Antigravity AI Credits Overage Guard',
      status: 'pass',
      summary: 'Skipped AI Credits check because config.yaml could not be parsed.',
      details: { agyActive: false, activeAgyModels: [], protectAiCredits: false, reminderRequired: false },
    };
  }

  const activeRoleMap = collectActiveRoleModelMap(config);
  const agyModels = Array.from(activeRoleMap.keys()).filter(
    (modelId) => config.models[modelId]?.adapter === 'agy',
  );
  const agyActive = agyModels.length > 0;
  const protectAiCredits = Boolean(config.defaults.protectAiCredits);

  if (agyActive && protectAiCredits) {
    return {
      id: 'agy-credits-guard',
      title: 'Antigravity AI Credits Overage Guard',
      status: 'warn',
      summary: `Antigravity (\`agy\`) is active (${agyModels.join(', ')}) with protectAiCredits=true: please disable "Use AI Credits" (overage auto-billing) in Antigravity Settings -> Account / Billing to prevent unexpected overage charges.`,
      remediation:
        'Open Antigravity Settings -> Account / Billing and turn OFF "Use AI Credits" so exhausted subscription quota triggers safe 429 backoff instead of paid credit deduction.',
      details: { agyActive: true, activeAgyModels: agyModels, protectAiCredits: true, reminderRequired: true },
    };
  }

  return {
    id: 'agy-credits-guard',
    title: 'Antigravity AI Credits Overage Guard',
    status: 'pass',
    summary: agyActive
      ? 'protectAiCredits reminder disabled via config.yaml (`defaults.protectAiCredits: false`).'
      : 'Antigravity (`agy`) is not used by active roles; Use AI Credits reminder not needed.',
    details: { agyActive, activeAgyModels: agyModels, protectAiCredits, reminderRequired: false },
  };
}

function checkWorkspaceAndGitExcludes(params: {
  cwd: string;
  homeDir: string;
  workspace: WorkspaceInfo;
}): DoctorCheckItem {
  const { cwd, homeDir, workspace } = params;
  const canonicalCwd = canonicalizePath(cwd);
  const enclosingRepo = findEnclosingGitRoot(canonicalCwd);
  const candidates = new Set(enclosingRepo ? [canonicalCwd, enclosingRepo] : [canonicalCwd]);
  const matchedGroup = loadWorkspaceRegistry(homeDir).groups.find(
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
    const brokenSuffix =
      brokenLinkedPaths.length > 0
        ? `; linked workspace has missing repository path(s): ${brokenLinkedPaths.join(', ')}`
        : '';
    return {
      id: 'workspace',
      title: 'Workspace Multi-Repo & .git/info/exclude Status',
      status: 'warn',
      summary: `No Git repository detected at ${workspace.rootDir} (mode: none)${brokenSuffix}.`,
      remediation:
        brokenLinkedPaths.length > 0
          ? 'Re-bind moved repositories with `council link <paths...>` or clear stale links with `council link --clear`.'
          : 'Open a Git repository, a parent folder containing Vue/Python/Go sub-repos, or bind scattered repos via `council link <paths...>`.',
      details: { mode: workspace.mode, rootDir: workspace.rootDir, devFlowDir: workspace.devFlowDir, repos: [], brokenLinkedPaths },
    };
  }

  const excludedRepos = workspace.excludedRepos ?? [];
  const excludedSuffix =
    excludedRepos.length > 0 ? `; excluded: ${excludedRepos.join(', ')}` : '';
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
      summary: `Detected ${workspace.mode} workspace (${workspace.repos.length} repo(s)${excludedSuffix}); ${parts.join('; ')}.`,
      remediation:
        'Run `council init` or `council start <task>` to configure `.git/info/exclude` automatically without touching `.gitignore`.',
      details: {
        mode: workspace.mode,
        rootDir: workspace.rootDir,
        devFlowDir: workspace.devFlowDir,
        ...(workspace.linkedGroupId ? { linkedGroupId: workspace.linkedGroupId } : {}),
        ...(excludedRepos.length > 0 ? { excludedRepos } : {}),
        repos: reposView,
        brokenLinkedPaths,
      },
    };
  }

  const rolesSummary = workspace.repos.map((r) => `${r.name}[${r.role}:${r.stack}]`).join(', ');
  return {
    id: 'workspace',
    title: 'Workspace Multi-Repo & .git/info/exclude Status',
    status: 'pass',
    summary: `Detected ${workspace.mode} workspace (${workspace.repos.length} repo(s): ${rolesSummary}${excludedSuffix}); .dev-flow/ excluded in all .git/info/exclude files.`,
    details: {
      mode: workspace.mode,
      rootDir: workspace.rootDir,
      devFlowDir: workspace.devFlowDir,
      ...(workspace.linkedGroupId ? { linkedGroupId: workspace.linkedGroupId } : {}),
      ...(excludedRepos.length > 0 ? { excludedRepos } : {}),
      repos: reposView,
      brokenLinkedPaths: [],
    },
  };
}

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
  const envHome = lookupEnvCaseInsensitive(env, 'DEV_COUNCIL_HOME', platform)?.trim();
  const homeDir = options?.homeDir?.trim()
    ? path.resolve(options.homeDir.trim())
    : envHome
      ? path.resolve(envHome)
      : getCouncilHomeDir();
  const nodeVersion = options?.nodeVersion ?? process.versions.node;

  const workspace = resolveWorkspace(cwd, { homeDir, ensureExclude: false });
  const configOutcome = checkConfigAndActiveRoles({ homeDir, env, platform });

  const checks: DoctorCheckItem[] = [
    checkToolchain({ cwd, workspace, env, nodeVersion, platform }),
    configOutcome.item,
    checkActiveSubscriptionClis({ config: configOutcome.effectiveConfig, cwd, env, platform }),
    checkAgyAiCreditsProtection(configOutcome.effectiveConfig),
    checkWorkspaceAndGitExcludes({ cwd, homeDir, workspace }),
  ];

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return { ok: summary.fail === 0, summary, checks };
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
      const report = runDoctor({ cwd: opts.cwd });

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write('dev-council doctor (read-only diagnostics)\n\n');
        for (const check of report.checks) {
          process.stdout.write(
            `  [${check.status.toUpperCase()}] ${check.title}\n        ${check.summary}\n`,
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
