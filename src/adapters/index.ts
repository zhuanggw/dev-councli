import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { normalizePosixPath } from '../context-pack.js';
import { DEV_FLOW_DIR_NAME } from '../paths.js';
import { killProcessTree, registerChildProcess } from '../process-cleanup.js';
import type {
  AdapterInvokeOptions,
  AdapterInvokeResult,
  AdapterKind,
  AdapterProgressEvent,
  CliAdapter,
  CliInvocationPlan,
  CliPromptPayload,
  DirtyWriteAudit,
  DirtyWriteMutation,
  FailedModelRun,
  ModelDefinition,
  ParallelInvokeOptions,
  ParallelInvokeReport,
  ParallelModelOutcome,
  WorkspaceInfo,
} from '../types.js';
import { resolveWorkspace } from '../workspace.js';
import {
  agyAdapter,
  createAgyStreamProgressTracker,
  inspectAgyStreamProgress,
} from './agy.js';
import { AdapterHttpError, invokeApiAdapter } from './api.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { cursorAdapter } from './cursor.js';
import { customCliAdapter } from './custom-cli.js';

export const DEV_COUNCIL_CHILD_ENV = 'DEV_COUNCIL_CHILD';
export const DEV_COUNCIL_PROMPT_FILE_ENV = 'DEV_COUNCIL_PROMPT_FILE';

const DEFAULT_TIMEOUT_SEC = 180;
const DEFAULT_CONCURRENCY = 4;
const MAX_ADAPTER_STDOUT_CHARS = 4 * 1024 * 1024;
const MAX_ADAPTER_STDERR_CHARS = 512 * 1024;
const GIT_SNAPSHOT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_HASHABLE_FILE_BYTES = 20 * 1024 * 1024;

export class RecursiveInvocationError extends Error {
  constructor(
    message = 'Detected recursive dev-council invocation (DEV_COUNCIL_CHILD=1). Child reviewer CLIs must NEVER call `council` recursively.',
  ) {
    super(message);
    this.name = 'RecursiveInvocationError';
  }
}

export class DirtyWriteViolationError extends Error {
  readonly audit: DirtyWriteAudit;

  constructor(audit: DirtyWriteAudit) {
    super(audit.warning ?? 'Read-only adapter modified workspace files.');
    this.name = 'DirtyWriteViolationError';
    this.audit = audit;
  }
}

class CliSubprocessError extends Error {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly spawnErrorCode?: string;

  constructor(params: {
    message: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
    aborted?: boolean;
    spawnErrorCode?: string;
  }) {
    super(params.message);
    this.name = 'CliSubprocessError';
    this.exitCode = params.exitCode;
    this.stdout = params.stdout;
    this.stderr = params.stderr;
    this.timedOut = params.timedOut ?? false;
    this.aborted = params.aborted ?? false;
    if (params.spawnErrorCode) {
      this.spawnErrorCode = params.spawnErrorCode;
    }
  }
}

const CLI_ADAPTER_REGISTRY: Record<Exclude<AdapterKind, 'api'>, CliAdapter> = {
  agy: agyAdapter,
  cursor: cursorAdapter,
  codex: codexAdapter,
  claude: claudeAdapter,
  'custom-cli': customCliAdapter,
};

export function getCliAdapter(kind: Exclude<AdapterKind, 'api'>): CliAdapter {
  const adapter = CLI_ADAPTER_REGISTRY[kind];
  if (!adapter) {
    throw new Error(`Unsupported CLI adapter kind: "${String(kind)}"`);
  }
  return adapter;
}

function mergeEnvCrossPlatform(
  base: NodeJS.ProcessEnv,
  ...overrides: Array<NodeJS.ProcessEnv | undefined>
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const upperToKey = new Map<string, string>();

  const applyRecord = (rec: NodeJS.ProcessEnv | undefined): void => {
    if (!rec) return;
    for (const [key, value] of Object.entries(rec)) {
      if (process.platform === 'win32') {
        const upper = key.toUpperCase();
        const prevKey = upperToKey.get(upper);
        if (prevKey && prevKey !== key) {
          delete result[prevKey];
        }
        upperToKey.set(upper, key);
      }
      result[key] = value;
    }
  };

  applyRecord(base);
  for (const ov of overrides) {
    applyRecord(ov);
  }
  return result;
}

/**
 * Throws `RecursiveInvocationError` if `DEV_COUNCIL_CHILD` is active in the environment.
 */
export function assertNotRecursiveChild(env: NodeJS.ProcessEnv = process.env): void {
  let raw = env[DEV_COUNCIL_CHILD_ENV];
  if (raw === undefined && process.platform === 'win32') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === DEV_COUNCIL_CHILD_ENV) {
        raw = v;
        break;
      }
    }
  }
  const normalized = raw?.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') {
    throw new RecursiveInvocationError();
  }
}

function isSameOrSubdir(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Writes the full prompt to a temporary UTF-8 file so CLI adapters receive a compact
 * pointer instruction on `argv` instead of hitting OS `ARG_MAX` / Windows 32KB command-line limits.
 *
 * Uses `<cwd>/.dev-flow/.tmp/` (or `workspace.devFlowDir/.tmp/` when `cwd` is inside `workspace.rootDir`)
 * when `.dev-flow/` is already initialized (avoiding cross-directory read denials while staying git-excluded),
 * otherwise falls back cleanly to `os.tmpdir()`.
 */
export function createTempPromptPayload(
  rawPrompt: string,
  cwd: string,
  workspace?: WorkspaceInfo,
): CliPromptPayload & { cleanup: () => void } {
  const candidates: string[] = [path.join(cwd, DEV_FLOW_DIR_NAME)];
  if (workspace?.devFlowDir && isSameOrSubdir(cwd, workspace.rootDir)) {
    candidates.push(workspace.devFlowDir);
  }

  let tempDir = os.tmpdir();
  let createdInsideDevFlow = false;

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        tempDir = path.join(candidate, '.tmp');
        fs.mkdirSync(tempDir, { recursive: true });
        createdInsideDevFlow = true;
        break;
      }
    } catch {
      // Try next candidate or fall back to os.tmpdir()
    }
  }

  const filename = `dev-council-prompt-${process.pid}-${crypto.randomUUID()}.md`;
  const promptFilePath = path.join(tempDir, filename);

  fs.writeFileSync(promptFilePath, rawPrompt, { encoding: 'utf8', mode: 0o600 });

  // Avoid double quotes `"` and cmd.exe metacharacters (`< > | & ^ %`) so Windows `.cmd` shims forward `%*` intact
  const pointerPrompt = `Read the complete review prompt and context from UTF-8 file: ${promptFilePath} -- Follow all instructions inside strictly in read-only mode, do not modify any repository files, and do not run any shell commands.`;

  const cleanup = (): void => {
    try {
      fs.rmSync(promptFilePath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    if (createdInsideDevFlow) {
      try {
        fs.rmdirSync(tempDir);
      } catch {
        // Directory still in use by concurrent peer or already removed
      }
    }
  };

  return {
    rawPrompt,
    promptFilePath,
    pointerPrompt,
    cleanup,
  };
}

/**
 * Writes an optional JSON Schema into the same temp directory as the prompt file
 * for CLI adapters that support `--json-schema <file>` (e.g. `agy`), ensuring cleanup in `finally`.
 */
export function createTempJsonSchemaFile(
  schema: Record<string, unknown>,
  baseTempDir: string,
): { filePath: string; cleanup: () => void } {
  fs.mkdirSync(baseTempDir, { recursive: true });
  const filename = `dev-council-schema-${process.pid}-${crypto.randomUUID()}.json`;
  const filePath = path.join(baseTempDir, filename);
  fs.writeFileSync(filePath, `${JSON.stringify(schema, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  const cleanup = (): void => {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  };

  return { filePath, cleanup };
}

// ---------------------------------------------------------------------------
// Cross-Platform CLI Spawning (including Windows `.cmd`/`.bat` & Node `.mjs`)
// ---------------------------------------------------------------------------

const WINDOWS_RUNNABLE_EXTS = ['.exe', '.cmd', '.bat', '.com'] as const;

export interface ExecutableProbeResult {
  command: string;
  found: boolean;
  resolvedPath: string | null;
  reason?: string;
}

function isFileExecutableCandidate(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isPosixExecutableCandidate(filePath: string): {
  exists: boolean;
  executable: boolean;
} {
  if (!isFileExecutableCandidate(filePath)) {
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

function getEffectivePathValue(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (platform === 'win32') {
    if (typeof env.PATH === 'string') {
      return env.PATH;
    }
    let matched: string | undefined;
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'PATH' && typeof v === 'string') {
        matched = v;
      }
    }
    return matched ?? '';
  }
  return typeof env.PATH === 'string' ? env.PATH : '';
}

function resolveCommandAgainstCwd(
  command: string,
  cwd: string,
  platform: NodeJS.Platform,
): string {
  if (path.isAbsolute(command)) {
    return command;
  }
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(command)) {
      return command;
    }
    if (/^[A-Za-z]:/.test(command)) {
      return path.win32.resolve(cwd, command);
    }
  }
  return path.resolve(cwd, command);
}

/**
 * Unified cross-platform executable resolver shared by CLI adapters and `council doctor`.
 * Only matches extensions that `resolveSpawnTarget` can actually execute without `which`/`where`.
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

  // Node scripts (`.js`/`.mjs`/`.cjs`) are spawned directly via `process.execPath`
  if (isNodeScriptCommand(command)) {
    if (hasPathSep) {
      const scriptPath = resolveCommandAgainstCwd(command, cwd, platform);
      return isFileExecutableCandidate(scriptPath)
        ? { command, found: true, resolvedPath: scriptPath }
        : {
            command,
            found: false,
            resolvedPath: null,
            reason: `script file not found: ${scriptPath}`,
          };
    }
    const delimiter = platform === 'win32' ? ';' : ':';
    const dirs = getEffectivePathValue(env, platform)
      .split(delimiter)
      .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    for (const dir of dirs) {
      const candidate = path.join(dir, command);
      if (isFileExecutableCandidate(candidate)) {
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
    const ext = path.win32.extname(command).toLowerCase();
    const checkBase = (basePath: string): string | null => {
      if (ext) {
        if (isFileExecutableCandidate(basePath)) {
          return basePath;
        }
        if (!(WINDOWS_RUNNABLE_EXTS as readonly string[]).includes(ext)) {
          for (const candidateExt of WINDOWS_RUNNABLE_EXTS) {
            const withExt = `${basePath}${candidateExt}`;
            if (isFileExecutableCandidate(withExt)) {
              return withExt;
            }
          }
        }
        return null;
      }
      for (const candidateExt of WINDOWS_RUNNABLE_EXTS) {
        const withExt = `${basePath}${candidateExt}`;
        if (isFileExecutableCandidate(withExt)) {
          return withExt;
        }
      }
      return null;
    };

    if (hasPathSep) {
      const absCandidate = resolveCommandAgainstCwd(command, cwd, 'win32');
      const hit = checkBase(absCandidate);
      return hit
        ? { command, found: true, resolvedPath: hit }
        : {
            command,
            found: false,
            resolvedPath: null,
            reason: `executable not found at ${absCandidate}`,
          };
    }

    // Never search `cwd` for bare command names so untrusted repositories cannot hijack CLI binaries on Windows
    const searchDirs = getEffectivePathValue(env, 'win32')
      .split(';')
      .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    for (const dir of searchDirs) {
      const hit = checkBase(path.join(dir, command));
      if (hit) {
        return { command, found: true, resolvedPath: hit };
      }
    }
    return {
      command,
      found: false,
      resolvedPath: null,
      reason: `"${command}" (${WINDOWS_RUNNABLE_EXTS.join('/')}) not found on PATH`,
    };
  }

  // POSIX (`linux`, `darwin`, etc.)
  if (hasPathSep) {
    const absCandidate = path.resolve(cwd, command);
    const check = isPosixExecutableCandidate(absCandidate);
    return check.executable
      ? { command, found: true, resolvedPath: absCandidate }
      : {
          command,
          found: false,
          resolvedPath: null,
          reason: check.exists
            ? `file exists without executable (+x) permission: ${absCandidate}`
            : `executable not found at ${absCandidate}`,
        };
  }

  const searchDirs = getEffectivePathValue(env, platform)
    .split(':')
    .map((d) => d.trim())
    .filter(Boolean);
  let nonExecutableMatch: string | null = null;
  for (const dir of searchDirs) {
    const candidate = path.join(dir, command);
    const check = isPosixExecutableCandidate(candidate);
    if (check.executable) {
      return { command, found: true, resolvedPath: candidate };
    }
    if (check.exists && !nonExecutableMatch) {
      nonExecutableMatch = candidate;
    }
  }
  return {
    command,
    found: false,
    resolvedPath: null,
    reason: nonExecutableMatch
      ? `found "${nonExecutableMatch}" on PATH, but missing executable (+x) permission`
      : `"${command}" not found on PATH`,
  };
}

function quoteCmdToken(token: string): string {
  let escaped = token.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\+)$/, '$1$1');
  escaped = `"${escaped}"`;
  // Prevent unintended `%VAR%` expansion inside `cmd.exe`
  escaped = escaped.replace(/%/g, '%%');
  return escaped;
}

export function resolveSpawnTarget(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  // Direct Node script support (cross-platform `.js` / `.mjs` / `.cjs` without shell/shebang friction)
  if (isNodeScriptCommand(command)) {
    const hasSep =
      command.includes('/') ||
      command.includes('\\') ||
      (process.platform === 'win32' && /^[A-Za-z]:/.test(command));
    const scriptPath = hasSep
      ? resolveCommandAgainstCwd(command, cwd, process.platform)
      : (resolveExecutableOnPath(command, { cwd, env }).resolvedPath ?? command);
    return {
      file: process.execPath,
      args: [scriptPath, ...args],
      windowsVerbatimArguments: false,
    };
  }

  if (process.platform !== 'win32') {
    return { file: command, args, windowsVerbatimArguments: false };
  }

  const resolvedWin = resolveExecutableOnPath(command, {
    cwd,
    env,
    platform: 'win32',
  }).resolvedPath;
  if (!resolvedWin) {
    return { file: command, args, windowsVerbatimArguments: false };
  }

  const winExt = path.extname(resolvedWin).toLowerCase();
  if (winExt === '.cmd' || winExt === '.bat') {
    const comspec = env.ComSpec || process.env.ComSpec || 'cmd.exe';
    const innerCommand = [quoteCmdToken(resolvedWin), ...args.map(quoteCmdToken)].join(' ');
    return {
      file: comspec,
      args: ['/d', '/s', '/c', `"${innerCommand}"`],
      windowsVerbatimArguments: true,
    };
  }

  return {
    file: resolvedWin,
    args,
    windowsVerbatimArguments: false,
  };
}

interface RawSubprocessOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnErrorCode?: string;
  spawnErrorMessage?: string;
}

function executeCliPlan(
  plan: CliInvocationPlan,
  options: {
    modelId: string;
    cwd: string;
    timeoutMs: number;
    promptFilePath: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    onProgress?: (event: AdapterProgressEvent) => void;
    heartbeatIntervalMs?: number;
  },
): Promise<RawSubprocessOutcome> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: 'Aborted before spawning subprocess.',
        timedOut: false,
        aborted: true,
      });
      return;
    }

    const childEnv = mergeEnvCrossPlatform(
      process.env,
      { NO_COLOR: '1' },
      plan.env,
      options.env,
      {
        // Enforce child recursion marker last so caller overrides can never strip it
        [DEV_COUNCIL_CHILD_ENV]: '1',
        [DEV_COUNCIL_PROMPT_FILE_ENV]: options.promptFilePath,
      },
    );

    const target = resolveSpawnTarget(plan.command, plan.args, options.cwd, childEnv);
    const useStdinPipe = typeof plan.stdinText === 'string';

    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const streamTracker =
      plan.adapter === 'agy' && options.onProgress
        ? createAgyStreamProgressTracker()
        : null;

    const child = spawn(target.file, target.args, {
      cwd: options.cwd,
      env: childEnv,
      shell: false,
      windowsVerbatimArguments: target.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: [useStdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const unregister = registerChildProcess(child);

    if (useStdinPipe && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before consuming stdin
      });
      child.stdin.end(plan.stdinText, 'utf8');
    }

    const terminateChildTree = (): void => {
      if (typeof child.pid === 'number') {
        killProcessTree(child.pid, 'SIGKILL');
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already-dead child
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildTree();
    }, options.timeoutMs);

    const heartbeatMs = options.heartbeatIntervalMs ?? 15_000;
    const heartbeatTimer =
      options.onProgress && heartbeatMs > 0
        ? setInterval(() => {
            if (settled) return;
            const elapsedMs = Date.now() - startedAt;
            if (streamTracker) {
              const streamInfo = streamTracker.getSummary();
              if (streamInfo.eventCount > 0 || streamInfo.turnCount > 0) {
                const detailParts: string[] = [`${Math.round(elapsedMs / 1000)}s elapsed`];
                if (streamInfo.turnCount > 0) detailParts.push(`turns=${streamInfo.turnCount}`);
                if (streamInfo.eventCount > 0) detailParts.push(`events=${streamInfo.eventCount}`);
                if (streamInfo.lastEvent) detailParts.push(`last=${streamInfo.lastEvent}`);
                options.onProgress!({
                  modelId: options.modelId,
                  adapter: plan.adapter,
                  elapsedMs,
                  ...(streamInfo.turnCount > 0 ? { turnCount: streamInfo.turnCount } : {}),
                  ...(streamInfo.eventCount > 0 ? { eventCount: streamInfo.eventCount } : {}),
                  message: `running (${detailParts.join(', ')})`,
                });
                return;
              }
            }
            options.onProgress!({
              modelId: options.modelId,
              adapter: plan.adapter,
              elapsedMs,
              message: `running (${Math.round(elapsedMs / 1000)}s elapsed)`,
            });
          }, heartbeatMs)
        : null;
    if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    const onAbort = (): void => {
      aborted = true;
      terminateChildTree();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdoutTruncated) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let appended = text;
      if (stdout.length + text.length > MAX_ADAPTER_STDOUT_CHARS) {
        appended = text.slice(0, Math.max(0, MAX_ADAPTER_STDOUT_CHARS - stdout.length));
        stdout += appended;
        stdoutTruncated = true;
      } else {
        stdout += appended;
      }
      streamTracker?.pushChunk(appended);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderrTruncated) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length + text.length > MAX_ADAPTER_STDERR_CHARS) {
        stderr += text.slice(0, Math.max(0, MAX_ADAPTER_STDERR_CHARS - stderr.length));
        stderrTruncated = true;
      } else {
        stderr += text;
      }
    });

    const finish = (
      exitCode: number | null,
      spawnErr?: NodeJS.ErrnoException,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      unregister();
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        aborted,
        ...(spawnErr?.code ? { spawnErrorCode: spawnErr.code } : {}),
        ...(spawnErr?.message ? { spawnErrorMessage: spawnErr.message } : {}),
      });
    };

    child.once('error', (err: NodeJS.ErrnoException) => {
      finish(null, err);
    });

    child.once('close', (code) => {
      finish(code);
    });
  });
}

// ---------------------------------------------------------------------------
// 429 / Capacity Rate-Limit Classification & Abort-Aware Exponential Backoff
// ---------------------------------------------------------------------------

const PERMANENT_ERROR_PATTERNS = [
  /\bENOENT\b/i,
  /command not found/i,
  /not recognized as an internal or external command/i,
  /\b(?:401|403)\b.*(?:unauthorized|forbidden|invalid.*key|authentication)/i,
  /authentication[\s_-]?failed/i,
  /invalid[\s_-]?api[\s_-]?key/i,
  /not logged in/i,
  /missing api key/i,
];

const RETRYABLE_CAPACITY_PATTERNS = [
  /\b429\b/,
  /\b529\b/,
  /too many requests/i,
  /rate[\s_-]?limit/i,
  /resource[\s_-]?exhausted/i,
  /model[\s_-]?capacity/i,
  /\bat capacity\b/i,
  /\bno capacity\b/i,
  /\bcapacity[\s_-]?(?:exceeded|exhausted|unavailable|error|limit)\b/i,
  /\boverloaded(?:_error)?\b/i,
  /service[\s_-]?unavailable/i,
  /temporarily[\s_-]?unavailable/i,
  /try again later/i,
];

export function classifyRetryableError(err: unknown): {
  retryable: boolean;
  retryAfterMs?: number;
  reason: string;
} {
  if (err instanceof RecursiveInvocationError || err instanceof DirtyWriteViolationError) {
    return { retryable: false, reason: err.message };
  }

  if (err instanceof CliSubprocessError) {
    if (err.aborted || err.timedOut || err.spawnErrorCode === 'ENOENT') {
      return { retryable: false, reason: err.message };
    }
  }

  if (err instanceof AdapterHttpError) {
    if (err.statusCode === 429 || err.statusCode === 503 || err.statusCode === 529) {
      return {
        retryable: true,
        ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        reason: err.message,
      };
    }
    if (err.statusCode >= 400 && err.statusCode < 500) {
      return { retryable: false, reason: err.message };
    }
  }

  const message = err instanceof Error ? err.message : String(err);

  if (/^\[[a-z0-9_-]+:(?:[a-z0-9_-]+:)?(?:ABORTED|TIMEOUT)\]/i.test(message)) {
    return { retryable: false, reason: message };
  }

  for (const perm of PERMANENT_ERROR_PATTERNS) {
    if (perm.test(message)) {
      return { retryable: false, reason: message };
    }
  }

  for (const pattern of RETRYABLE_CAPACITY_PATTERNS) {
    if (pattern.test(message)) {
      return { retryable: true, reason: message };
    }
  }

  return { retryable: false, reason: message };
}

function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('[ABORTED] Retry backoff cancelled.'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('[ABORTED] Retry backoff cancelled.'));
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delayMs);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// ---------------------------------------------------------------------------
// Read-Only Dirty-Write Audit (`git status` + `git diff` + Dirty File Hashing)
// ---------------------------------------------------------------------------

export interface RepoGitSnapshot {
  repoName: string;
  repoPath: string;
  isGitRepo: boolean;
  headSha: string;
  statusByPath: Map<string, string>;
  stagedDiffHash: string;
  unstagedDiffHash: string;
  dirtyFileHashes: Map<string, string>;
}

export interface WorkspaceGitSnapshot {
  repos: RepoGitSnapshot[];
}

function runGitBuffer(
  repoPath: string,
  args: string[],
): { ok: boolean; stdout: Buffer } {
  try {
    const stdout = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: repoPath,
      maxBuffer: GIT_SNAPSHOT_MAX_BUFFER,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: Buffer.alloc(0) };
  }
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isInternalDevFlowRelPath(relPath: string): boolean {
  const normalized = normalizePosixPath(relPath);
  return normalized.split('/').includes(DEV_FLOW_DIR_NAME);
}

function parsePorcelainStatusZ(buf: Buffer): Map<string, string> {
  const text = buf.toString('utf8');
  const tokens = text.split('\0');
  const map = new Map<string, string>();

  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i]!;
    if (entry.length < 4) {
      i += 1;
      continue;
    }

    const xy = entry.slice(0, 2);
    const rawPath = normalizePosixPath(entry.slice(3));

    if (
      (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') &&
      i + 1 < tokens.length
    ) {
      const origPath = normalizePosixPath(tokens[i + 1]!);
      if (!isInternalDevFlowRelPath(rawPath)) {
        map.set(rawPath, `${xy}<-${origPath}`);
      }
      i += 2;
      continue;
    }

    if (!isInternalDevFlowRelPath(rawPath)) {
      map.set(rawPath, xy);
    }
    i += 1;
  }

  return map;
}

function hashDiskFileForSnapshot(absPath: string): string {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absPath);
  } catch {
    return 'MISSING';
  }

  if (lstat.isSymbolicLink()) {
    try {
      const linkTarget = fs.readlinkSync(absPath);
      return `SYMLINK:${linkTarget}`;
    } catch {
      return 'SYMLINK_UNREADABLE';
    }
  }

  if (lstat.isDirectory()) {
    return 'DIR';
  }

  if (!lstat.isFile()) {
    return 'OTHER';
  }

  if (lstat.size > MAX_HASHABLE_FILE_BYTES) {
    return `LARGE:${lstat.size}:${lstat.mtimeMs}`;
  }

  try {
    const buf = fs.readFileSync(absPath);
    return `SHA256:${sha256Buffer(buf)}`;
  } catch {
    return `UNREADABLE:${lstat.size}:${lstat.mtimeMs}`;
  }
}

function resolveAuditRepoTargets(
  cwd: string,
  workspace?: WorkspaceInfo,
): Array<{ name: string; path: string }> {
  if (workspace && workspace.repos.length > 0) {
    return workspace.repos.map((r) => ({ name: r.name, path: r.path }));
  }
  try {
    const resolved = resolveWorkspace(cwd, { ensureExclude: false });
    if (resolved.repos.length > 0) {
      return resolved.repos.map((r) => ({ name: r.name, path: r.path }));
    }
  } catch {
    // Fall back to direct cwd git check
  }
  return [{ name: path.basename(path.resolve(cwd)) || 'repo', path: path.resolve(cwd) }];
}

export function captureRepoGitSnapshot(repoName: string, repoPath: string): RepoGitSnapshot {
  const statusRes = runGitBuffer(repoPath, ['status', '--porcelain=v1', '-z', '-uall']);
  if (!statusRes.ok) {
    return {
      repoName,
      repoPath,
      isGitRepo: false,
      headSha: '',
      statusByPath: new Map(),
      stagedDiffHash: '',
      unstagedDiffHash: '',
      dirtyFileHashes: new Map(),
    };
  }

  const headRes = runGitBuffer(repoPath, ['rev-parse', '--verify', 'HEAD']);
  const headSha = headRes.ok ? headRes.stdout.toString('utf8').trim() : 'UNBORN';

  const statusByPath = parsePorcelainStatusZ(statusRes.stdout);

  const stagedDiffRes = runGitBuffer(repoPath, [
    'diff',
    '--no-ext-diff',
    '--no-color',
    '--binary',
    '--cached',
    '--',
    '.',
    `:(exclude)${DEV_FLOW_DIR_NAME}`,
  ]);
  const unstagedDiffRes = runGitBuffer(repoPath, [
    'diff',
    '--no-ext-diff',
    '--no-color',
    '--binary',
    '--',
    '.',
    `:(exclude)${DEV_FLOW_DIR_NAME}`,
  ]);

  const dirtyFileHashes = new Map<string, string>();
  for (const relPath of statusByPath.keys()) {
    dirtyFileHashes.set(relPath, hashDiskFileForSnapshot(path.join(repoPath, relPath)));
  }

  return {
    repoName,
    repoPath,
    isGitRepo: true,
    headSha,
    statusByPath,
    stagedDiffHash: sha256Buffer(stagedDiffRes.stdout),
    unstagedDiffHash: sha256Buffer(unstagedDiffRes.stdout),
    dirtyFileHashes,
  };
}

export function captureWorkspaceGitSnapshot(
  cwd: string,
  workspace?: WorkspaceInfo,
): WorkspaceGitSnapshot {
  const targets = resolveAuditRepoTargets(cwd, workspace);
  return {
    repos: targets.map((t) => captureRepoGitSnapshot(t.name, t.path)),
  };
}

export function diffWorkspaceGitSnapshots(
  before: WorkspaceGitSnapshot,
  after: WorkspaceGitSnapshot,
  actorLabel: string,
): DirtyWriteAudit {
  const mutations: DirtyWriteMutation[] = [];

  for (let idx = 0; idx < before.repos.length; idx += 1) {
    const prev = before.repos[idx];
    const next = after.repos[idx];
    if (!prev || !next || !prev.isGitRepo || !next.isGitRepo) {
      continue;
    }

    const repoInitialLen = mutations.length;

    if (prev.headSha !== next.headSha) {
      mutations.push({
        repoPath: prev.repoPath,
        repoName: prev.repoName,
        path: 'HEAD',
        kind: 'head-changed',
        detail: `HEAD changed from ${prev.headSha.slice(0, 8)} to ${next.headSha.slice(0, 8)}`,
      });
    }

    const allPaths = new Set<string>([
      ...prev.statusByPath.keys(),
      ...next.statusByPath.keys(),
    ]);

    for (const relPath of Array.from(allPaths).sort()) {
      const prevStatus = prev.statusByPath.get(relPath);
      const nextStatus = next.statusByPath.get(relPath);

      if (prevStatus === undefined && nextStatus !== undefined) {
        const nextHash = next.dirtyFileHashes.get(relPath);
        const kind =
          nextHash === 'MISSING' || nextStatus.includes('D')
            ? 'deleted'
            : nextStatus === '??' || nextStatus.includes('A')
              ? 'created'
              : 'modified';
        mutations.push({
          repoPath: prev.repoPath,
          repoName: prev.repoName,
          path: relPath,
          kind,
          detail: `new git status "${nextStatus.trim()}"`,
        });
        continue;
      }

      if (prevStatus !== undefined && nextStatus === undefined) {
        const stillExistsOnDisk = fs.existsSync(path.join(prev.repoPath, relPath));
        mutations.push({
          repoPath: prev.repoPath,
          repoName: prev.repoName,
          path: relPath,
          kind: stillExistsOnDisk ? 'status-changed' : 'deleted',
          detail: `previous git status "${prevStatus.trim()}" cleared during read-only run`,
        });
        continue;
      }

      // Present in BOTH `before` and `after` (e.g., file was ALREADY modified/untracked before review!)
      const prevHash = prev.dirtyFileHashes.get(relPath);
      const nextHash = next.dirtyFileHashes.get(relPath);

      if (prevHash !== nextHash) {
        mutations.push({
          repoPath: prev.repoPath,
          repoName: prev.repoName,
          path: relPath,
          kind: nextHash === 'MISSING' ? 'deleted' : 'modified',
          detail: 'already-dirty file content hash changed during read-only review',
        });
      } else if (prevStatus !== nextStatus) {
        mutations.push({
          repoPath: prev.repoPath,
          repoName: prev.repoName,
          path: relPath,
          kind: 'status-changed',
          detail: `git status changed from "${prevStatus?.trim()}" to "${nextStatus?.trim()}"`,
        });
      }
    }

    // Defense-in-depth fallback if `git diff` hash changed without per-file status entry (e.g. submodule / mode-only index change)
    if (
      mutations.length === repoInitialLen &&
      (prev.stagedDiffHash !== next.stagedDiffHash ||
        prev.unstagedDiffHash !== next.unstagedDiffHash)
    ) {
      mutations.push({
        repoPath: prev.repoPath,
        repoName: prev.repoName,
        path: '(git-diff)',
        kind: 'modified',
        detail: 'git diff SHA-256 hash changed during read-only review',
      });
    }
  }

  if (mutations.length === 0) {
    return { detected: false, mutations: [] };
  }

  const formattedItems = mutations
    .slice(0, 10)
    .map((m) => `[${m.repoName}] ${m.path} (${m.kind})`)
    .join(', ');
  const moreSuffix = mutations.length > 10 ? ` (+${mutations.length - 10} more)` : '';
  const warning = `[DIRTY_WRITE_DETECTED] Read-only violation by ${actorLabel}: unauthorized workspace modifications detected in ${formattedItems}${moreSuffix}. Inspect \`git diff\` / \`git status\` before committing!`;

  return {
    detected: true,
    mutations,
    warning,
  };
}

// ---------------------------------------------------------------------------
// Single-Model Execution (`invokeModel`)
// ---------------------------------------------------------------------------

function resolveModelDef(
  modelId: string,
  configModels: Record<string, ModelDefinition>,
  override?: ModelDefinition,
): ModelDefinition {
  if (override) {
    return override;
  }
  const found = configModels[modelId];
  if (!found) {
    const available = Object.keys(configModels).join(', ');
    throw new Error(
      `Unknown model "${modelId}". Available models in config.yaml: ${available}`,
    );
  }
  return found;
}

/**
 * Invokes a single configured review model (either a subscription CLI adapter or native-fetch API adapter)
 * with recursion protection (`DEV_COUNCIL_CHILD=1`), temp-file prompt delivery (`finally` cleanup),
 * `429/capacity` exponential backoff, subprocess tree tracking, and `git status` + `git diff` hash dirty-write auditing.
 */
export async function invokeModel(
  options: AdapterInvokeOptions,
): Promise<AdapterInvokeResult> {
  return invokeModelInternal(options, { skipDirtyWriteAudit: false });
}

async function invokeModelInternal(
  options: AdapterInvokeOptions,
  internalOpts: { skipDirtyWriteAudit: boolean },
): Promise<AdapterInvokeResult> {
  const mergedCallerEnv = mergeEnvCrossPlatform(process.env, options.env);
  assertNotRecursiveChild(mergedCallerEnv);

  const config = options.config ?? loadConfig();
  const modelDef = resolveModelDef(
    options.modelId,
    config.models,
    options.modelDefinitionOverride,
  );

  const cwd = path.resolve(options.cwd ?? options.workspace?.rootDir ?? process.cwd());
  const timeoutSec = options.timeoutSec ?? modelDef.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const timeoutMs = Math.max(50, Math.round(timeoutSec * 1000));
  const maxRetries = Math.max(0, options.maxRetries ?? config.defaults.maxRetries);
  const retryBaseDelayMs = Math.max(
    0,
    options.retryBaseDelayMs ?? config.defaults.retryBaseDelayMs,
  );

  const startedAt = Date.now();
  const snapshotBefore = internalOpts.skipDirtyWriteAudit
    ? null
    : captureWorkspaceGitSnapshot(cwd, options.workspace);

  const tempPayload =
    modelDef.adapter === 'api'
      ? null
      : createTempPromptPayload(options.prompt, cwd, options.workspace);

  const tempSchema =
    tempPayload && options.jsonSchema && modelDef.useJsonSchema !== false
      ? createTempJsonSchemaFile(options.jsonSchema, path.dirname(tempPayload.promptFilePath))
      : null;

  const cleanupTempFiles = (): void => {
    tempSchema?.cleanup();
    tempPayload?.cleanup();
  };

  if (tempPayload && options.onTempFileCreated) {
    options.onTempFileCreated(tempPayload.promptFilePath);
  }

  const computeAudit = (): DirtyWriteAudit => {
    if (!snapshotBefore) {
      return { detected: false, mutations: [] };
    }
    const snapshotAfter = captureWorkspaceGitSnapshot(cwd, options.workspace);
    return diffWorkspaceGitSnapshots(
      snapshotBefore,
      snapshotAfter,
      `model "${options.modelId}" (${modelDef.adapter})`,
    );
  };

  let attempts = 0;

  try {
    while (true) {
      attempts += 1;

      try {
        const parsed =
          modelDef.adapter === 'api'
            ? await invokeApiAdapter({
                modelId: options.modelId,
                modelDef,
                prompt: options.prompt,
                cwd,
                ...(options.workspace ? { workspace: options.workspace } : {}),
                ...(options.maxToolTurns !== undefined
                  ? { maxToolTurns: options.maxToolTurns }
                  : {}),
                timeoutMs,
                ...(options.env ? { env: options.env } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
              })
            : await runSingleCliAttempt({
                modelId: options.modelId,
                modelDef,
                payload: tempPayload!,
                cwd,
                ...(options.workspace ? { workspace: options.workspace } : {}),
                ...(tempSchema ? { jsonSchemaFilePath: tempSchema.filePath } : {}),
                ...(options.userHome ? { userHome: options.userHome } : {}),
                ...(options.disableDefaultAgent ? { disableDefaultAgent: true } : {}),
                timeoutMs,
                ...(options.env ? { env: options.env } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.onProgress ? { onProgress: options.onProgress } : {}),
              });

        // Clean up temporary prompt & schema files before taking the post-run git snapshot
        cleanupTempFiles();

        const dirtyWrite = computeAudit();
        if (dirtyWrite.detected && options.failOnDirtyWrite) {
          throw new DirtyWriteViolationError(dirtyWrite);
        }

        const warnings: string[] = [];
        if (dirtyWrite.detected && dirtyWrite.warning) {
          warnings.push(dirtyWrite.warning);
        }

        const deniedActions = parsed.metadata?.deniedActions;
        if (Array.isArray(deniedActions) && deniedActions.length > 0) {
          const labels = deniedActions
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
          if (labels.length > 0) {
            warnings.push(
              `[AGY_DENIED_ACTIONS] Model "${options.modelId}" had headless auto-denied action(s): ${labels.join(', ')}.`,
            );
          }
        }

        return {
          modelId: options.modelId,
          adapter: modelDef.adapter,
          model: modelDef.model,
          output: parsed.content,
          durationMs: Date.now() - startedAt,
          attempts,
          dirtyWrite,
          warnings,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
          ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
        };
      } catch (err) {
        const retryCheck = classifyRetryableError(err);
        const retriesUsed = attempts - 1;

        if (!retryCheck.retryable || retriesUsed >= maxRetries || options.signal?.aborted) {
          cleanupTempFiles();

          let finalErr = err instanceof Error ? err : new Error(String(err));
          if (!(finalErr instanceof DirtyWriteViolationError)) {
            const dirtyOnFailure = computeAudit();
            if (dirtyOnFailure.detected && dirtyOnFailure.warning) {
              finalErr = new Error(`${finalErr.message}\n${dirtyOnFailure.warning}`);
              Object.assign(finalErr, { dirtyWrite: dirtyOnFailure });
            }
          }

          throw Object.assign(finalErr, {
            attempts,
            retryable: retryCheck.retryable,
          });
        }

        const expDelay = retryBaseDelayMs * Math.pow(2, retriesUsed);
        const delayMs = Math.max(expDelay, retryCheck.retryAfterMs ?? 0);

        if (options.onRetry) {
          options.onRetry({
            modelId: options.modelId,
            adapter: modelDef.adapter,
            attempt: attempts,
            maxRetries,
            delayMs,
            reason: retryCheck.reason,
          });
        }

        await sleepWithAbort(delayMs, options.signal);
      }
    }
  } finally {
    cleanupTempFiles();
  }
}

async function runSingleCliAttempt(params: {
  modelId: string;
  modelDef: ModelDefinition;
  payload: CliPromptPayload;
  cwd: string;
  workspace?: WorkspaceInfo;
  jsonSchemaFilePath?: string;
  userHome?: string;
  disableDefaultAgent?: boolean;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onProgress?: (event: AdapterProgressEvent) => void;
}) {
  const cliAdapter = getCliAdapter(params.modelDef.adapter as Exclude<AdapterKind, 'api'>);
  const plan = cliAdapter.buildInvocation(params.modelDef, params.payload, {
    cwd: params.cwd,
    ...(params.workspace ? { workspace: params.workspace } : {}),
    timeoutMs: params.timeoutMs,
    ...(params.jsonSchemaFilePath ? { jsonSchemaFilePath: params.jsonSchemaFilePath } : {}),
    ...(params.userHome ? { userHome: params.userHome } : {}),
    ...(params.disableDefaultAgent ? { disableDefaultAgent: true } : {}),
  });

  const outcome = await executeCliPlan(plan, {
    modelId: params.modelId,
    cwd: params.cwd,
    timeoutMs: params.timeoutMs,
    promptFilePath: params.payload.promptFilePath,
    ...(params.env ? { env: params.env } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    ...(params.onProgress ? { onProgress: params.onProgress } : {}),
  });

  if (outcome.aborted) {
    throw new CliSubprocessError({
      message: `[${plan.adapter}:ABORTED] Model "${params.modelId}" was cancelled.`,
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      aborted: true,
    });
  }

  if (outcome.timedOut) {
    let diagSuffix = '';
    if (plan.adapter === 'agy' && outcome.stdout.trim().length > 0) {
      const streamInfo = inspectAgyStreamProgress(outcome.stdout);
      const parts: string[] = [];
      if (streamInfo.eventCount > 0) parts.push(`events=${streamInfo.eventCount}`);
      if (streamInfo.turnCount > 0) parts.push(`turns=${streamInfo.turnCount}`);
      if (streamInfo.lastEvent) parts.push(`last=${streamInfo.lastEvent}`);
      if (streamInfo.deniedActions.length > 0) {
        parts.push(`denied=${streamInfo.deniedActions.join(',')}`);
      }
      if (parts.length > 0) {
        diagSuffix = ` (stream diagnostics: ${parts.join(', ')})`;
      }
    }
    throw new CliSubprocessError({
      message: `[${plan.adapter}:TIMEOUT] Model "${params.modelId}" timed out after ${Math.round(params.timeoutMs / 1000)}s.${diagSuffix}`,
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      timedOut: true,
    });
  }

  if (outcome.spawnErrorCode) {
    throw new CliSubprocessError({
      message: `[${plan.adapter}:SPAWN_${outcome.spawnErrorCode}] Failed to launch "${plan.command}" for model "${params.modelId}": ${outcome.spawnErrorMessage ?? outcome.spawnErrorCode}`,
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      spawnErrorCode: outcome.spawnErrorCode,
    });
  }

  return cliAdapter.parseOutput(
    outcome.stdout,
    outcome.stderr,
    outcome.exitCode ?? 1,
  );
}

// ---------------------------------------------------------------------------
// Concurrent Multi-Model Scheduler (`runModelsParallel`)
// ---------------------------------------------------------------------------

/**
 * Runs multiple reviewer models concurrently using a bounded worker pool:
 * - Supports `--only <model>` single-model selective re-runs
 * - Isolates partial failures so a failing/rate-limited peer never discards healthy model outputs
 * - Generates actionable `--only <model>` retry hints for every failed model
 * - Performs a single authoritative pre-batch / post-batch dirty-write audit (avoiding cross-worker snapshot races)
 */
export async function runModelsParallel(
  options: ParallelInvokeOptions,
): Promise<ParallelInvokeReport> {
  const mergedCallerEnv = mergeEnvCrossPlatform(process.env, options.env);
  assertNotRecursiveChild(mergedCallerEnv);

  const config = options.config ?? loadConfig();
  const cwd = path.resolve(options.cwd ?? options.workspace?.rootDir ?? process.cwd());
  const retryPrefix = options.retryCommandPrefix?.trim() || 'council review-code <task>';

  let targetModelIds: string[];
  if (options.onlyModel && options.onlyModel.trim().length > 0) {
    const chosen = options.onlyModel.trim();
    resolveModelDef(chosen, config.models);
    targetModelIds = [chosen];
  } else {
    targetModelIds = Array.from(
      new Set(options.modelIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (targetModelIds.length === 0) {
      throw new Error('At least one model ID is required for parallel review execution.');
    }
    for (const id of targetModelIds) {
      resolveModelDef(id, config.models);
    }
  }

  const concurrency = Math.max(
    1,
    Math.min(targetModelIds.length, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)),
  );

  const startedAt = Date.now();
  const batchSnapshotBefore = captureWorkspaceGitSnapshot(cwd, options.workspace);

  const outcomes: Array<ParallelModelOutcome | undefined> = new Array(targetModelIds.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= targetModelIds.length) {
        return;
      }

      const modelId = targetModelIds[idx]!;
      const modelDef = config.models[modelId]!;
      const modelStartedAt = Date.now();
      const promptText =
        typeof options.prompt === 'function' ? options.prompt(modelId) : options.prompt;

      try {
        const result = await invokeModelInternal(
          {
            modelId,
            prompt: promptText,
            cwd,
            config,
            ...(options.workspace ? { workspace: options.workspace } : {}),
            ...(options.jsonSchema ? { jsonSchema: options.jsonSchema } : {}),
            ...(options.userHome ? { userHome: options.userHome } : {}),
            ...(options.disableDefaultAgent ? { disableDefaultAgent: true } : {}),
            ...(options.timeoutSec !== undefined ? { timeoutSec: options.timeoutSec } : {}),
            ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
            ...(options.retryBaseDelayMs !== undefined
              ? { retryBaseDelayMs: options.retryBaseDelayMs }
              : {}),
            ...(options.maxToolTurns !== undefined
              ? { maxToolTurns: options.maxToolTurns }
              : {}),
            ...(options.env ? { env: options.env } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onRetry ? { onRetry: options.onRetry } : {}),
            ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          },
          { skipDirtyWriteAudit: true },
        );

        outcomes[idx] = {
          modelId,
          ok: true,
          result,
        };
      } catch (err) {
        const errorObj = err as Error & { attempts?: number; retryable?: boolean };
        const errMessage = errorObj instanceof Error ? errorObj.message : String(err);
        const attempts = typeof errorObj.attempts === 'number' ? errorObj.attempts : 1;
        const retryable =
          typeof errorObj.retryable === 'boolean'
            ? errorObj.retryable
            : classifyRetryableError(err).retryable;
        const retryFlag = `--only ${modelId}`;
        const retryHint = `Model "${modelId}" failed after ${attempts} attempt(s): ${errMessage}. Re-run only this model with: \`${retryPrefix} ${retryFlag}\``;

        outcomes[idx] = {
          modelId,
          ok: false,
          failure: {
            modelId,
            adapter: modelDef.adapter,
            model: modelDef.model,
            error: errMessage,
            attempts,
            durationMs: Date.now() - modelStartedAt,
            retryable,
            retryFlag,
            retryHint,
          },
        };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const batchSnapshotAfter = captureWorkspaceGitSnapshot(cwd, options.workspace);
  const dirtyWrite = diffWorkspaceGitSnapshots(
    batchSnapshotBefore,
    batchSnapshotAfter,
    `parallel review (${targetModelIds.join(', ')})`,
  );

  if (dirtyWrite.detected && options.failOnDirtyWrite) {
    throw new DirtyWriteViolationError(dirtyWrite);
  }

  const finalizedOutcomes = outcomes.filter(
    (item): item is ParallelModelOutcome => item !== undefined,
  );
  const succeeded: AdapterInvokeResult[] = [];
  const failed: FailedModelRun[] = [];

  for (const item of finalizedOutcomes) {
    if (item.ok) {
      succeeded.push(item.result);
    } else {
      failed.push(item.failure);
    }
  }

  const retryHints = failed.map((f) => f.retryHint);
  const warnings: string[] = [];
  if (dirtyWrite.detected && dirtyWrite.warning) {
    warnings.push(dirtyWrite.warning);
  }
  if (succeeded.length > 0 && failed.length > 0) {
    warnings.push(
      `[PARTIAL_REVIEW] ${succeeded.length}/${finalizedOutcomes.length} model(s) succeeded; preserved peer results for [${succeeded.map((s) => s.modelId).join(', ')}].`,
    );
  }

  return {
    outcomes: finalizedOutcomes,
    succeeded,
    failed,
    allSucceeded: failed.length === 0 && succeeded.length > 0,
    partialFailure: succeeded.length > 0 && failed.length > 0,
    dirtyWrite,
    warnings,
    retryHints,
    durationMs: Date.now() - startedAt,
  };
}

export {
  AdapterHttpError,
  agyAdapter,
  claudeAdapter,
  codexAdapter,
  cursorAdapter,
  customCliAdapter,
  invokeApiAdapter,
};
