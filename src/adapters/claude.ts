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

function extractClaudeUsage(rawUsage: unknown): AdapterTokenUsage | undefined {
  if (!isPlainObject(rawUsage)) {
    return undefined;
  }
  const usage: AdapterTokenUsage = {};
  if (typeof rawUsage.input_tokens === 'number') usage.inputTokens = rawUsage.input_tokens;
  if (typeof rawUsage.output_tokens === 'number') usage.outputTokens = rawUsage.output_tokens;
  if (typeof rawUsage.cache_read_input_tokens === 'number') {
    usage.cacheReadTokens = rawUsage.cache_read_input_tokens;
  }
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    usage.totalTokens = usage.inputTokens + usage.outputTokens;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function isClaudeEnvelopeObject(obj: Record<string, unknown>): boolean {
  return (
    obj.type === 'result' &&
    ('result' in obj || 'structured_output' in obj || 'is_error' in obj || 'subtype' in obj)
  );
}

function unwrapClaudeEnvelopeRecord(
  obj: Record<string, unknown>,
  stderr: string,
): AdapterParsedOutput {
  const subtype = typeof obj.subtype === 'string' ? obj.subtype : undefined;
  const isError =
    obj.is_error === true ||
    (subtype !== undefined && subtype.toLowerCase().startsWith('error'));

  const resultStr = typeof obj.result === 'string' ? obj.result.trim() : '';
  const errStr = typeof obj.error === 'string' ? obj.error.trim() : '';

  if (isError) {
    const detail = errStr || resultStr || stderr.trim() || `Claude CLI returned subtype "${subtype ?? 'error'}"`;
    throw new Error(`[claude:ERROR] ${detail}`);
  }

  let content = resultStr;
  if (!content && obj.structured_output !== undefined && obj.structured_output !== null) {
    content =
      typeof obj.structured_output === 'string'
        ? obj.structured_output.trim()
        : JSON.stringify(obj.structured_output, null, 2);
  }

  if (!content) {
    throw new Error('Claude Code CLI (`claude`) returned an empty result in JSON envelope.');
  }

  const metadata: Record<string, unknown> = {};
  if (typeof obj.session_id === 'string' && obj.session_id) {
    metadata.sessionId = obj.session_id;
  }
  if (typeof obj.duration_ms === 'number') {
    metadata.durationMs = obj.duration_ms;
  }
  if (typeof obj.num_turns === 'number') {
    metadata.numTurns = obj.num_turns;
  }

  const usage = extractClaudeUsage(obj.usage);

  return {
    content,
    ...(usage ? { usage } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

export function parseClaudeOutput(
  stdout: string,
  stderr = '',
  exitCode = 0,
): AdapterParsedOutput {
  const trimmed = stdout.trim();

  if (trimmed.length > 0) {
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainObject(parsed) && isClaudeEnvelopeObject(parsed)) {
          const result = unwrapClaudeEnvelopeRecord(parsed, stderr);
          if (exitCode !== 0) {
            throw new Error(`[claude:EXIT_${exitCode}] ${stderr.trim() || result.content}`);
          }
          return result;
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('[claude:')) {
          throw err;
        }
      }
    }

    // Also handle NDJSON (`stream-json`) or multi-line JSON envelopes
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const obj = JSON.parse(line) as unknown;
        if (isPlainObject(obj) && isClaudeEnvelopeObject(obj)) {
          const unwrapped = unwrapClaudeEnvelopeRecord(obj, stderr);
          if (exitCode !== 0) {
            throw new Error(`[claude:EXIT_${exitCode}] ${stderr.trim() || unwrapped.content}`);
          }
          return unwrapped;
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('[claude:')) {
          throw err;
        }
      }
    }
  }

  if (exitCode !== 0) {
    const detail = stderr.trim() || trimmed || `Process exited with code ${exitCode}`;
    throw new Error(`[claude:EXIT_${exitCode}] ${detail}`);
  }

  if (!trimmed) {
    throw new Error('Claude Code CLI (`claude`) produced empty stdout.');
  }

  return { content: trimmed };
}

export const claudeAdapter: CliAdapter = {
  kind: 'claude',

  buildInvocation(
    modelDef: ModelDefinition,
    payload: CliPromptPayload,
    context: CliAdapterContext,
  ): CliInvocationPlan {
    const command = modelDef.command?.trim() || 'claude';
    const args =
      modelDef.argsTemplate && modelDef.argsTemplate.length > 0
        ? renderTemplateArgs(modelDef.argsTemplate, modelDef, payload, context.cwd)
        : [
            '-p',
            payload.pointerPrompt,
            '--allowedTools',
            'Read,Grep,Glob',
            '--output-format',
            'json',
            '--model',
            modelDef.model,
          ];

    return {
      adapter: 'claude',
      command,
      args,
    };
  },

  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput {
    return parseClaudeOutput(stdout, stderr, exitCode);
  },
};
