import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  atomicWriteFileSync,
  getConfigFilePath,
  getCouncilHomeDir,
  getUserPromptsDir,
} from './paths.js';
import type {
  AdapterKind,
  CouncilConfig,
  CouncilDefaults,
  ModelDefinition,
  ModelListEntry,
  RoleSlotKey,
  RoleSlots,
} from './types.js';

const CONFIG_HEADER_COMMENT = [
  ' dev-council Global Configuration (~/.dev-council/config.yaml)',
  ' Subscription-first CLI routing: defaults use local CLI subscriptions (0 API token billing).',
  ' Tip for Antigravity (`agy`): disable "Use AI Credits" / overage auto-billing in settings to prevent unexpected charges.',
].join('\n');

export const VALID_ADAPTER_KINDS: ReadonlySet<AdapterKind> = new Set<AdapterKind>([
  'agy',
  'cursor',
  'codex',
  'claude',
  'custom-cli',
  'api',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidModelDefinition(value: unknown): value is ModelDefinition {
  if (!isPlainObject(value)) return false;
  if (typeof value.adapter !== 'string' || !VALID_ADAPTER_KINDS.has(value.adapter as AdapterKind)) {
    return false;
  }
  if (typeof value.model !== 'string' || value.model.trim().length === 0) {
    return false;
  }
  return true;
}

export function createDefaultModels(): Record<string, ModelDefinition> {
  return {
    'agy-neon': {
      adapter: 'agy',
      command: 'agy',
      model: 'neon',
      timeoutSec: 180,
      description: 'Antigravity 订阅 CLI - Neon (高速对抗审 & SaaS 红线审计)',
    },
    'agy-opus': {
      adapter: 'agy',
      command: 'agy',
      model: 'claude-opus-4-6',
      timeoutSec: 240,
      description: 'Antigravity 订阅 CLI - Opus (深度逻辑终审 & Spec 对齐)',
    },
    'cursor-sonnet': {
      adapter: 'cursor',
      command: 'agent',
      model: 'sonnet-4.5',
      timeoutSec: 180,
      description: 'Cursor CLI (agent -p --mode plan) - Claude Sonnet',
    },
    'cursor-opus': {
      adapter: 'cursor',
      command: 'agent',
      model: 'opus-4.5',
      timeoutSec: 240,
      description: 'Cursor CLI (agent -p --mode plan) - Claude Opus',
    },
    'codex-gpt5': {
      adapter: 'codex',
      command: 'codex',
      model: 'gpt-5-codex',
      timeoutSec: 180,
      description: 'OpenAI Codex CLI (codex exec --sandbox read-only)',
    },
    'claude-sonnet': {
      adapter: 'claude',
      command: 'claude',
      model: 'sonnet',
      timeoutSec: 180,
      description: 'Claude Code CLI (claude -p --allowedTools Read,Grep,Glob) - Sonnet',
    },
    'claude-opus': {
      adapter: 'claude',
      command: 'claude',
      model: 'opus',
      timeoutSec: 240,
      description: 'Claude Code CLI (claude -p --allowedTools Read,Grep,Glob) - Opus',
    },
    'api-openai': {
      adapter: 'api',
      provider: 'openai-compatible',
      model: 'gpt-4.1',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseUrlEnv: 'OPENAI_BASE_URL',
      timeoutSec: 180,
      description: 'OpenAI 兼容 API 备选（仅显式切换时启用，需 OPENAI_API_KEY）',
    },
    'api-anthropic': {
      adapter: 'api',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      timeoutSec: 240,
      description: 'Anthropic API 备选（仅显式切换时启用，需 ANTHROPIC_API_KEY）',
    },
    'api-gemini': {
      adapter: 'api',
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutSec: 180,
      description: 'Gemini API 备选（仅显式切换时启用，需 GEMINI_API_KEY）',
    },
  };
}

export function createDefaultConfig(): CouncilConfig {
  return {
    version: 1,
    roles: {
      critic: 'agy-neon',
      judge: 'agy-opus',
      delta: 'agy-opus',
      code_reviewers: ['agy-neon', 'agy-opus'],
    },
    models: createDefaultModels(),
    defaults: {
      maxRetries: 2,
      retryBaseDelayMs: 1500,
      contextBudgetChars: 120000,
      protectAiCredits: true,
    },
  };
}

function normalizeDefaults(rawDefaults: unknown, fallback: CouncilDefaults): CouncilDefaults {
  if (!isPlainObject(rawDefaults)) {
    return fallback;
  }
  return {
    maxRetries:
      typeof rawDefaults.maxRetries === 'number' && Number.isFinite(rawDefaults.maxRetries) && rawDefaults.maxRetries >= 0
        ? Math.floor(rawDefaults.maxRetries)
        : fallback.maxRetries,
    retryBaseDelayMs:
      typeof rawDefaults.retryBaseDelayMs === 'number' && Number.isFinite(rawDefaults.retryBaseDelayMs) && rawDefaults.retryBaseDelayMs >= 0
        ? Math.floor(rawDefaults.retryBaseDelayMs)
        : fallback.retryBaseDelayMs,
    contextBudgetChars:
      typeof rawDefaults.contextBudgetChars === 'number' && Number.isFinite(rawDefaults.contextBudgetChars) && rawDefaults.contextBudgetChars > 0
        ? Math.floor(rawDefaults.contextBudgetChars)
        : fallback.contextBudgetChars,
    protectAiCredits:
      typeof rawDefaults.protectAiCredits === 'boolean'
        ? rawDefaults.protectAiCredits
        : fallback.protectAiCredits,
  };
}

function normalizeLoadedConfig(raw: unknown): CouncilConfig {
  const defaults = createDefaultConfig();
  if (!isPlainObject(raw)) {
    return defaults;
  }

  const mergedModels: Record<string, ModelDefinition> = { ...defaults.models };
  if (isPlainObject(raw.models)) {
    for (const [modelId, def] of Object.entries(raw.models)) {
      if (modelId.trim() && isValidModelDefinition(def)) {
        mergedModels[modelId.trim()] = def;
      }
    }
  }

  const rawRoles: Partial<RoleSlots> = isPlainObject(raw.roles)
    ? (raw.roles as Partial<RoleSlots>)
    : {};

  const critic =
    typeof rawRoles.critic === 'string' && rawRoles.critic.trim()
      ? rawRoles.critic.trim()
      : defaults.roles.critic;
  const judge =
    typeof rawRoles.judge === 'string' && rawRoles.judge.trim()
      ? rawRoles.judge.trim()
      : defaults.roles.judge;
  const delta =
    typeof rawRoles.delta === 'string' && rawRoles.delta.trim()
      ? rawRoles.delta.trim()
      : judge;
  const codeReviewers = Array.isArray(rawRoles.code_reviewers)
    ? rawRoles.code_reviewers
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : defaults.roles.code_reviewers;

  return {
    version: 1,
    roles: {
      critic,
      judge,
      delta,
      code_reviewers: codeReviewers.length > 0 ? codeReviewers : defaults.roles.code_reviewers,
    },
    models: mergedModels,
    defaults: normalizeDefaults(raw.defaults, defaults.defaults),
  };
}

export function loadConfig(overrideHomeDir?: string): CouncilConfig {
  const configPath = getConfigFilePath(overrideHomeDir);
  if (!fs.existsSync(configPath)) {
    return createDefaultConfig();
  }
  const content = fs.readFileSync(configPath, 'utf8');
  const parsed = YAML.parse(content) as unknown;
  return normalizeLoadedConfig(parsed);
}

export function saveConfig(config: CouncilConfig, overrideHomeDir?: string): string {
  const homeDir = getCouncilHomeDir(overrideHomeDir);
  const promptsDir = getUserPromptsDir(overrideHomeDir);
  const configPath = getConfigFilePath(overrideHomeDir);

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });

  const doc = new YAML.Document(config);
  doc.commentBefore = CONFIG_HEADER_COMMENT;
  atomicWriteFileSync(configPath, doc.toString());
  return configPath;
}

export interface InitConfigOptions {
  homeDir?: string;
  force?: boolean;
}

export interface InitConfigResult {
  configPath: string;
  promptsDir: string;
  created: boolean;
  config: CouncilConfig;
}

export function initConfig(options?: InitConfigOptions): InitConfigResult {
  const configPath = getConfigFilePath(options?.homeDir);
  const promptsDir = getUserPromptsDir(options?.homeDir);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });

  if (fs.existsSync(configPath) && !options?.force) {
    const existing = loadConfig(options?.homeDir);
    return {
      configPath,
      promptsDir,
      created: false,
      config: existing,
    };
  }

  const fresh = createDefaultConfig();
  saveConfig(fresh, options?.homeDir);
  return {
    configPath,
    promptsDir,
    created: true,
    config: fresh,
  };
}

const ROLE_ALIASES: Record<string, RoleSlotKey> = {
  critic: 'critic',
  judge: 'judge',
  delta: 'delta',
  code: 'code_reviewers',
  reviewers: 'code_reviewers',
  code_reviewers: 'code_reviewers',
  'code-reviewers': 'code_reviewers',
};

export function resolveRoleSlot(roleInput: string): RoleSlotKey {
  const normalized = roleInput.trim().toLowerCase();
  const mapped = ROLE_ALIASES[normalized];
  if (!mapped) {
    const validRoles = ['critic', 'judge', 'delta', 'code_reviewers (alias: code)'];
    throw new Error(
      `Unknown role "${roleInput}". Valid roles: ${validRoles.join(', ')}`,
    );
  }
  return mapped;
}

export interface SwitchRoleResult {
  role: RoleSlotKey;
  previous: string | string[];
  current: string | string[];
  alsoUpdatedDelta: boolean;
  configPath: string;
}

/**
 * Hot-switches the target role in `~/.dev-council/config.yaml` without restarting IDE/CLI sessions.
 * For `code` / `code_reviewers`, accepts comma-separated model IDs (e.g. `agy-neon,claude-opus`).
 */
export function switchRoleModel(
  roleInput: string,
  modelInput: string,
  overrideHomeDir?: string,
): SwitchRoleResult {
  const role = resolveRoleSlot(roleInput);
  const config = loadConfig(overrideHomeDir);

  const requestedModels = modelInput
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  if (requestedModels.length === 0) {
    throw new Error('Model name cannot be empty.');
  }

  for (const modelId of requestedModels) {
    if (!config.models[modelId]) {
      const available = Object.keys(config.models).join(', ');
      throw new Error(
        `Unknown model "${modelId}". Available models in config.yaml: ${available}`,
      );
    }
  }

  if (role !== 'code_reviewers' && requestedModels.length > 1) {
    throw new Error(
      `Role "${role}" only accepts a single model ID (got "${modelInput}"). Use "code_reviewers" (or "code") for multi-model parallel review.`,
    );
  }

  let previous: string | string[];
  let current: string | string[];
  let alsoUpdatedDelta = false;

  if (role === 'code_reviewers') {
    const deduped = Array.from(new Set(requestedModels));
    previous = [...config.roles.code_reviewers];
    config.roles.code_reviewers = deduped;
    current = deduped;
  } else {
    const chosen = requestedModels[0]!;
    previous = config.roles[role];
    const deltaMatchedJudge = role === 'judge' && config.roles.delta === config.roles.judge;
    config.roles[role] = chosen;
    if (deltaMatchedJudge) {
      config.roles.delta = chosen;
      alsoUpdatedDelta = true;
    }
    current = chosen;
  }

  const configPath = saveConfig(config, overrideHomeDir);
  return {
    role,
    previous,
    current,
    alsoUpdatedDelta,
    configPath,
  };
}

export function listModelsView(config: CouncilConfig): ModelListEntry[] {
  return Object.entries(config.models).map(([id, definition]) => {
    const activeRoles: RoleSlotKey[] = [];
    if (config.roles.critic === id) activeRoles.push('critic');
    if (config.roles.judge === id) activeRoles.push('judge');
    if (config.roles.delta === id) activeRoles.push('delta');
    if (config.roles.code_reviewers.includes(id)) activeRoles.push('code_reviewers');

    return {
      id,
      definition,
      billingMode: definition.adapter === 'api' ? 'api-key' : 'subscription-cli',
      activeRoles,
    };
  });
}
