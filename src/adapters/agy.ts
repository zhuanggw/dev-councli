import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterParsedOutput,
  AdapterTokenUsage,
  CliAdapter,
  CliAdapterContext,
  CliInvocationPlan,
  CliPromptPayload,
  ModelDefinition,
  WorkspaceInfo,
} from '../types.js';

export const DEFAULT_AGY_REVIEW_AGENT = 'council-reviewer';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isSameOrSubdir(candidate: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Checks whether an Antigravity agent markdown definition (e.g. `council-reviewer.md`)
 * exists in the workspace (`.agents/agents/`) or global (`~/.gemini/antigravity/agents/`) directory.
 */
export function isAgyAgentInstalled(
  agentName: string,
  cwd: string,
  workspace?: WorkspaceInfo,
  userHome?: string,
): boolean {
  const trimmed = agentName.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    return false;
  }
  const filename = `${trimmed}.md`;
  const candidates: string[] = [];
  if (workspace?.rootDir) {
    candidates.push(path.join(workspace.rootDir, '.agents', 'agents', filename));
  }
  candidates.push(path.join(cwd, '.agents', 'agents', filename));
  candidates.push(path.join(userHome ?? os.homedir(), '.gemini', 'antigravity', 'agents', filename));
  return candidates.some((p) => isRegularFile(p));
}

/**
 * Returns linked/workspace repository paths located outside `cwd` so `agy --add-dir`
 * can read cross-repo type/contract files in scattered multi-repo setups without triggering
 * headless out-of-workspace `denied_actions`.
 */
export function resolveExternalWorkspaceDirs(cwd: string, workspace?: WorkspaceInfo): string[] {
  if (!workspace || workspace.repos.length === 0) {
    return [];
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const repo of workspace.repos) {
    const resolved = path.resolve(repo.path);
    if (isSameOrSubdir(resolved, cwd)) {
      continue;
    }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(resolved);
    }
  }
  return dirs;
}

function renderTemplateArgs(
  template: string[],
  modelDef: ModelDefinition,
  payload: CliPromptPayload,
  context: CliAdapterContext,
): string[] {
  return template.map((token) =>
    token
      .replaceAll('{model}', modelDef.model)
      .replaceAll('{prompt_file}', payload.promptFilePath)
      .replaceAll('{pointer_prompt}', payload.pointerPrompt)
      .replaceAll('{prompt}', payload.pointerPrompt)
      .replaceAll('{cwd}', context.cwd)
      .replaceAll('{json_schema_file}', context.jsonSchemaFilePath ?? ''),
  );
}

function extractAgyUsage(rawUsage: unknown): AdapterTokenUsage | undefined {
  if (!isPlainObject(rawUsage)) {
    return undefined;
  }
  const usage: AdapterTokenUsage = {};
  if (typeof rawUsage.input_tokens === 'number') usage.inputTokens = rawUsage.input_tokens;
  if (typeof rawUsage.output_tokens === 'number') usage.outputTokens = rawUsage.output_tokens;
  if (typeof rawUsage.thinking_tokens === 'number') usage.thinkingTokens = rawUsage.thinking_tokens;
  if (typeof rawUsage.cache_read_tokens === 'number') usage.cacheReadTokens = rawUsage.cache_read_tokens;
  if (typeof rawUsage.total_tokens === 'number') usage.totalTokens = rawUsage.total_tokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function isAgyEnvelopeObject(obj: Record<string, unknown>): boolean {
  if (obj.event === 'result' && isPlainObject(obj.result)) {
    return true;
  }
  const hasEnvelopeMeta =
    typeof obj.conversation_id === 'string' ||
    typeof obj.duration_seconds === 'number' ||
    typeof obj.num_turns === 'number' ||
    isPlainObject(obj.usage);
  const hasAgyStatus =
    typeof obj.status === 'string' &&
    ['SUCCESS', 'ERROR', 'CANCELED', 'CANCELLED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING', 'TIMEOUT'].includes(
      obj.status.toUpperCase(),
    );
  const hasPayloadField =
    'response' in obj ||
    'error' in obj ||
    'structured_output' in obj ||
    'denied_actions' in obj ||
    'denied_hints' in obj;

  return (hasAgyStatus && hasPayloadField) || (hasEnvelopeMeta && hasPayloadField);
}

function extractDeniedActions(obj: Record<string, unknown>): string[] {
  const denied: string[] = [];

  const pushUnique = (label: string): void => {
    const trimmed = label.trim();
    if (trimmed && !denied.includes(trimmed)) {
      denied.push(trimmed);
    }
  };

  if (Array.isArray(obj.denied_actions)) {
    for (const entry of obj.denied_actions) {
      if (typeof entry === 'string') {
        pushUnique(entry);
      } else if (isPlainObject(entry)) {
        const displayName =
          typeof entry.display_name === 'string'
            ? entry.display_name.trim()
            : typeof entry.name === 'string'
              ? entry.name.trim()
              : typeof entry.tool === 'string'
                ? entry.tool.trim()
                : '';
        const action = typeof entry.action === 'string' ? entry.action.trim() : '';
        if (displayName && action && displayName.toLowerCase() !== action.toLowerCase()) {
          pushUnique(`${action}:${displayName}`);
        } else if (displayName || action) {
          pushUnique(displayName || action);
        }
      }
    }
  }

  if (Array.isArray(obj.denied_hints)) {
    for (const hint of obj.denied_hints) {
      if (typeof hint === 'string') {
        pushUnique(hint);
      }
    }
  }

  return denied;
}

function unwrapAgyEnvelopeRecord(
  rawObj: Record<string, unknown>,
  stderr: string,
): AdapterParsedOutput {
  const obj =
    rawObj.event === 'result' && isPlainObject(rawObj.result) ? rawObj.result : rawObj;

  const status = typeof obj.status === 'string' ? obj.status.toUpperCase() : undefined;
  const errorText = typeof obj.error === 'string' ? obj.error.trim() : '';
  const deniedActions = extractDeniedActions(obj);

  if ((status && status !== 'SUCCESS') || obj.is_error === true) {
    const detail = errorText || stderr.trim() || `Antigravity CLI exited with status "${status ?? 'ERROR'}"`;
    throw new Error(`[agy:${status ?? 'ERROR'}] ${detail}`);
  }

  // Prefer schema-enforced `structured_output` when populated (e.g. via `--json-schema`),
  // falling back cleanly to `response` / `result` / `output`.
  let content = '';
  if (obj.structured_output !== undefined && obj.structured_output !== null) {
    const serialized =
      typeof obj.structured_output === 'string'
        ? obj.structured_output.trim()
        : JSON.stringify(obj.structured_output, null, 2);
    if (serialized.length > 0) {
      content = serialized;
    }
  }
  if (!content && typeof obj.response === 'string' && obj.response.trim().length > 0) {
    content = obj.response.trim();
  } else if (!content && typeof obj.result === 'string' && obj.result.trim().length > 0) {
    content = obj.result.trim();
  } else if (!content && typeof obj.output === 'string' && obj.output.trim().length > 0) {
    content = obj.output.trim();
  }

  if (!content) {
    if (errorText) {
      throw new Error(`[agy:ERROR] ${errorText}`);
    }
    if (deniedActions.length > 0) {
      throw new Error(
        `[agy:DENIED] Antigravity CLI (\`agy\`) returned an empty response after headless mode auto-denied action(s): ${deniedActions.join(', ')}. Keep review prompts strictly read-only without shell commands.`,
      );
    }
    throw new Error('Antigravity CLI (`agy`) returned an empty response in JSON envelope.');
  }

  const metadata: Record<string, unknown> = {};
  if (typeof obj.conversation_id === 'string' && obj.conversation_id) {
    metadata.conversationId = obj.conversation_id;
  }
  if (typeof obj.duration_seconds === 'number') {
    metadata.durationSeconds = obj.duration_seconds;
  }
  if (typeof obj.num_turns === 'number') {
    metadata.numTurns = obj.num_turns;
  }
  if (status) {
    metadata.status = status;
  }
  if (deniedActions.length > 0) {
    metadata.deniedActions = deniedActions;
  }

  const usage = extractAgyUsage(obj.usage);

  return {
    content,
    ...(usage ? { usage } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw.startsWith('{') || !raw.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface AgyStreamProgressSummary {
  eventCount: number;
  turnCount: number;
  lastEvent?: string;
  deniedActions: string[];
}

/**
 * Inspects partial or complete `--output-format stream-json` NDJSON output for live progress
 * and post-timeout diagnostics.
 */
export function inspectAgyStreamProgress(stdout: string): AgyStreamProgressSummary {
  let eventCount = 0;
  let turnCount = 0;
  let lastEvent: string | undefined;
  const deniedSet = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const obj = tryParseJsonObject(line);
    if (!obj) continue;

    eventCount += 1;
    if (typeof obj.event === 'string' && obj.event.trim()) {
      lastEvent = obj.event.trim();
    }

    const candidate =
      obj.event === 'result' && isPlainObject(obj.result)
        ? obj.result
        : isPlainObject(obj.step_update)
          ? obj.step_update
          : obj;

    if (typeof candidate.num_turns === 'number' && candidate.num_turns > turnCount) {
      turnCount = candidate.num_turns;
    } else if (typeof candidate.turn === 'number' && candidate.turn > turnCount) {
      turnCount = candidate.turn;
    } else if (obj.event === 'step_update' && turnCount === 0) {
      turnCount = 1;
    }

    for (const d of extractDeniedActions(candidate)) {
      deniedSet.add(d);
    }
  }

  return {
    eventCount,
    turnCount,
    ...(lastEvent ? { lastEvent } : {}),
    deniedActions: Array.from(deniedSet),
  };
}

/**
 * Unwraps Antigravity CLI (`agy`) output across:
 * 1. `--output-format json` single-object envelopes (`{ conversation_id, status, response, error, usage }`)
 * 2. `--output-format stream-json` NDJSON streams (`init` / `step_update` / `result` events)
 * 3. Plain-text fallback when custom flags omit JSON envelope formatting
 */
export function unwrapAgyOutput(stdout: string, stderr = '', exitCode = 0): AdapterParsedOutput {
  const trimmed = stdout.trim();

  if (trimmed.length > 0) {
    // 1. Direct single-JSON-object check (JSON syntax errors fall through; envelope errors always throw)
    const directObj = tryParseJsonObject(trimmed);
    if (directObj && isAgyEnvelopeObject(directObj)) {
      const result = unwrapAgyEnvelopeRecord(directObj, stderr);
      if (exitCode !== 0) {
        throw new Error(`[agy:EXIT_${exitCode}] ${stderr.trim() || result.content}`);
      }
      return result;
    }

    // 2. NDJSON (`stream-json`) or stdout with diagnostic prefix lines before the JSON envelope
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    let resultEnvelope: Record<string, unknown> | null = null;
    const streamedDeltas: string[] = [];

    for (const line of lines) {
      const obj = tryParseJsonObject(line);
      if (!obj) continue;
      if (isAgyEnvelopeObject(obj)) {
        resultEnvelope = obj;
      } else if (obj.event === 'step_update' && isPlainObject(obj.step_update)) {
        const delta = obj.step_update.text_delta;
        if (typeof delta === 'string') {
          streamedDeltas.push(delta);
        }
      }
    }

    if (resultEnvelope) {
      const unwrapped = unwrapAgyEnvelopeRecord(resultEnvelope, stderr);
      if (exitCode !== 0) {
        throw new Error(`[agy:EXIT_${exitCode}] ${stderr.trim() || unwrapped.content}`);
      }
      return unwrapped;
    }

    if (streamedDeltas.length > 0 && exitCode === 0) {
      const joined = streamedDeltas.join('').trim();
      if (joined.length > 0) {
        return { content: joined, metadata: { streamReconstructed: true } };
      }
    }
  }

  if (exitCode !== 0) {
    const detail = stderr.trim() || trimmed || `Process exited with code ${exitCode}`;
    throw new Error(`[agy:EXIT_${exitCode}] ${detail}`);
  }

  if (!trimmed) {
    throw new Error('[agy:EMPTY] Antigravity CLI (`agy`) produced empty stdout.');
  }

  return { content: trimmed };
}

export const agyAdapter: CliAdapter = {
  kind: 'agy',

  buildInvocation(
    modelDef: ModelDefinition,
    payload: CliPromptPayload,
    context: CliAdapterContext,
  ): CliInvocationPlan {
    const command = modelDef.command?.trim() || 'agy';
    if (modelDef.argsTemplate && modelDef.argsTemplate.length > 0) {
      return {
        adapter: 'agy',
        command,
        args: renderTemplateArgs(modelDef.argsTemplate, modelDef, payload, context),
      };
    }

    const outputFormat = modelDef.outputFormat ?? 'stream-json';
    const args: string[] = [
      '-p',
      payload.pointerPrompt,
      '--mode',
      'plan',
      '--output-format',
      outputFormat,
      '--model',
      modelDef.model,
    ];

    if (modelDef.disableSlashCommands !== false) {
      args.push('--disable-slash-commands');
    }

    const explicitAgent = typeof modelDef.agent === 'string' ? modelDef.agent.trim() : '';
    if (explicitAgent) {
      args.push('--agent', explicitAgent);
    } else if (
      modelDef.agent !== false &&
      isAgyAgentInstalled(DEFAULT_AGY_REVIEW_AGENT, context.cwd, context.workspace, context.userHome)
    ) {
      args.push('--agent', DEFAULT_AGY_REVIEW_AGENT);
    }

    if (modelDef.effort) {
      args.push('--effort', modelDef.effort);
    }

    // Ask `agy` to gracefully time out slightly before our hard subprocess kill so it can flush diagnostics
    if (typeof context.timeoutMs === 'number' && context.timeoutMs >= 15_000) {
      const gracefulSec = Math.max(10, Math.floor(context.timeoutMs / 1000) - 5);
      args.push('--print-timeout', `${gracefulSec}s`);
    }

    if (modelDef.useJsonSchema !== false && context.jsonSchemaFilePath) {
      args.push('--json-schema', context.jsonSchemaFilePath);
    }

    for (const extraDir of resolveExternalWorkspaceDirs(context.cwd, context.workspace)) {
      args.push('--add-dir', extraDir);
    }

    return {
      adapter: 'agy',
      command,
      args,
    };
  },

  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput {
    return unwrapAgyOutput(stdout, stderr, exitCode);
  },
};

