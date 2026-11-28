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
    'response' in obj || 'error' in obj || 'structured_output' in obj;

  return (hasAgyStatus && hasPayloadField) || (hasEnvelopeMeta && hasPayloadField);
}

function unwrapAgyEnvelopeRecord(
  rawObj: Record<string, unknown>,
  stderr: string,
): AdapterParsedOutput {
  const obj =
    rawObj.event === 'result' && isPlainObject(rawObj.result) ? rawObj.result : rawObj;

  const status = typeof obj.status === 'string' ? obj.status.toUpperCase() : undefined;
  const errorText = typeof obj.error === 'string' ? obj.error.trim() : '';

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

  const usage = extractAgyUsage(obj.usage);

  return {
    content,
    ...(usage ? { usage } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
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
    // 1. Direct single-JSON-object check
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainObject(parsed) && isAgyEnvelopeObject(parsed)) {
          const result = unwrapAgyEnvelopeRecord(parsed, stderr);
          if (exitCode !== 0) {
            throw new Error(
              `[agy:EXIT_${exitCode}] ${stderr.trim() || result.content}`,
            );
          }
          return result;
        }
      } catch (err) {
        // Re-throw explicit envelope errors (`[agy:...]`), otherwise try NDJSON / line scan below
        if (err instanceof Error && err.message.startsWith('[agy:')) {
          throw err;
        }
      }
    }

    // 2. NDJSON (`stream-json`) or stdout with diagnostic prefix lines before the JSON envelope
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    let resultEnvelope: Record<string, unknown> | null = null;
    const streamedDeltas: string[] = [];

    for (const line of lines) {
      if (!line.startsWith('{') || !line.endsWith('}')) {
        continue;
      }
      try {
        const obj = JSON.parse(line) as unknown;
        if (!isPlainObject(obj)) continue;
        if (isAgyEnvelopeObject(obj)) {
          resultEnvelope = obj;
        } else if (obj.event === 'step_update' && isPlainObject(obj.step_update)) {
          const delta = obj.step_update.text_delta;
          if (typeof delta === 'string') {
            streamedDeltas.push(delta);
          }
        }
      } catch {
        // Non-JSON line; ignore during scan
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
    throw new Error('Antigravity CLI (`agy`) produced empty stdout.');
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

    const env: Record<string, string> = {};
    if (context.protectAiCredits !== false) {
      env.AGY_PROTECT_AI_CREDITS = '1';
    }

    return {
      adapter: 'agy',
      command,
      args,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
  },

  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput {
    return unwrapAgyOutput(stdout, stderr, exitCode);
  },
};
