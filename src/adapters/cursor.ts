import type {
  AdapterParsedOutput,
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

function isCursorEnvelope(obj: Record<string, unknown>): boolean {
  return (
    obj.type === 'result' &&
    ('result' in obj || 'response' in obj || 'is_error' in obj || 'subtype' in obj)
  );
}

export function parseCursorOutput(
  stdout: string,
  stderr = '',
  exitCode = 0,
): AdapterParsedOutput {
  const trimmed = stdout.trim();

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainObject(parsed) && isCursorEnvelope(parsed)) {
        const isError =
          parsed.is_error === true ||
          (typeof parsed.subtype === 'string' && parsed.subtype.toLowerCase() === 'error');
        const text =
          typeof parsed.result === 'string'
            ? parsed.result.trim()
            : typeof parsed.response === 'string'
              ? parsed.response.trim()
              : '';
        const errText =
          typeof parsed.error === 'string' ? parsed.error.trim() : text || stderr.trim();

        if (isError || exitCode !== 0) {
          throw new Error(`[cursor:ERROR] ${errText || `Cursor CLI exited with code ${exitCode}`}`);
        }
        if (!text) {
          throw new Error('Cursor CLI (`agent`) returned an empty result envelope.');
        }
        return {
          content: text,
          ...(typeof parsed.session_id === 'string'
            ? { metadata: { sessionId: parsed.session_id } }
            : {}),
        };
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('[cursor:')) {
        throw err;
      }
    }
  }

  if (exitCode !== 0) {
    const detail = stderr.trim() || trimmed || `Process exited with code ${exitCode}`;
    throw new Error(`[cursor:EXIT_${exitCode}] ${detail}`);
  }

  if (!trimmed) {
    throw new Error('Cursor CLI (`agent`) produced empty stdout.');
  }

  return { content: trimmed };
}

export const cursorAdapter: CliAdapter = {
  kind: 'cursor',

  buildInvocation(
    modelDef: ModelDefinition,
    payload: CliPromptPayload,
    context: CliAdapterContext,
  ): CliInvocationPlan {
    const command = modelDef.command?.trim() || 'agent';
    const args =
      modelDef.argsTemplate && modelDef.argsTemplate.length > 0
        ? renderTemplateArgs(modelDef.argsTemplate, modelDef, payload, context.cwd)
        : ['-p', payload.pointerPrompt, '--mode', 'plan', '--model', modelDef.model];

    return {
      adapter: 'cursor',
      command,
      args,
    };
  },

  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput {
    return parseCursorOutput(stdout, stderr, exitCode);
  },
};
