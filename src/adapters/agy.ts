import type {
  AdapterParsedOutput,
  AdapterTokenUsage,
  CliAdapter,
  CliAdapterContext,
  CliInvocationPlan,
  CliPromptPayload,
  ModelDefinition,
} from '../types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function renderTemplateArgs(
  template: string[],
  modelDef: ModelDefinition,
  payload: CliPromptPayload,
  cwd: string,
): string[] {
  return template.map((token) =>
    token
      .replaceAll('{model}', modelDef.model)
      .replaceAll('{prompt_file}', payload.promptFilePath)
      .replaceAll('{pointer_prompt}', payload.pointerPrompt)
      .replaceAll('{prompt}', payload.pointerPrompt)
      .replaceAll('{cwd}', cwd),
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
    ['SUCCESS', 'ERROR', 'CANCELED', 'CANCELLED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING'].includes(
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

  let content = '';
  if (typeof obj.response === 'string' && obj.response.trim().length > 0) {
    content = obj.response.trim();
  } else if (obj.structured_output !== undefined && obj.structured_output !== null) {
    content =
      typeof obj.structured_output === 'string'
        ? obj.structured_output.trim()
        : JSON.stringify(obj.structured_output, null, 2);
  } else if (typeof obj.result === 'string' && obj.result.trim().length > 0) {
    content = obj.result.trim();
  } else if (typeof obj.output === 'string' && obj.output.trim().length > 0) {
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
    const args =
      modelDef.argsTemplate && modelDef.argsTemplate.length > 0
        ? renderTemplateArgs(modelDef.argsTemplate, modelDef, payload, context.cwd)
        : [
            '-p',
            payload.pointerPrompt,
            '--mode',
            'plan',
            '--output-format',
            'json',
            '--model',
            modelDef.model,
          ];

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
