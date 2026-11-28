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

export function parseCodexOutput(
  stdout: string,
  stderr = '',
  exitCode = 0,
): AdapterParsedOutput {
  const trimmed = stdout.trim();

  // Support optional `--json` NDJSON event streams emitted by `codex exec --json`
  if (trimmed.includes('\n') && trimmed.startsWith('{')) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let allJsonEvents = lines.length > 0;
    const agentMessages: string[] = [];
    let streamError = '';

    for (const line of lines) {
      if (!line.startsWith('{') || !line.endsWith('}')) {
        allJsonEvents = false;
        break;
      }
      try {
        const evt = JSON.parse(line) as unknown;
        if (!isPlainObject(evt) || typeof evt.type !== 'string') {
          allJsonEvents = false;
          break;
        }
        if (evt.type === 'error' && typeof evt.message === 'string') {
          streamError = evt.message;
        } else if (
          evt.type === 'turn.failed' &&
          isPlainObject(evt.error) &&
          typeof evt.error.message === 'string'
        ) {
          streamError = evt.error.message;
        } else if (evt.type === 'item.completed' && isPlainObject(evt.item)) {
          if (evt.item.type === 'agent_message' && typeof evt.item.text === 'string') {
            agentMessages.push(evt.item.text);
          }
        }
      } catch {
        allJsonEvents = false;
        break;
      }
    }

    if (allJsonEvents) {
      if (streamError || exitCode !== 0) {
        throw new Error(
          `[codex:ERROR] ${streamError || stderr.trim() || `Codex CLI exited with code ${exitCode}`}`,
        );
      }
      const lastMsg = agentMessages[agentMessages.length - 1]?.trim() ?? '';
      if (lastMsg) {
        return { content: lastMsg, metadata: { jsonEventStream: true } };
      }
    }
  }

  if (exitCode !== 0) {
    const detail = stderr.trim() || trimmed || `Process exited with code ${exitCode}`;
    throw new Error(`[codex:EXIT_${exitCode}] ${detail}`);
  }

  if (!trimmed) {
    throw new Error('Codex CLI (`codex exec`) produced empty stdout.');
  }

  return { content: trimmed };
}

export const codexAdapter: CliAdapter = {
  kind: 'codex',

  buildInvocation(
    modelDef: ModelDefinition,
    payload: CliPromptPayload,
    context: CliAdapterContext,
  ): CliInvocationPlan {
    const command = modelDef.command?.trim() || 'codex';
    const args =
      modelDef.argsTemplate && modelDef.argsTemplate.length > 0
        ? renderTemplateArgs(modelDef.argsTemplate, modelDef, payload, context.cwd)
        : ['exec', '--sandbox', 'read-only', '--model', modelDef.model, payload.pointerPrompt];

    return {
      adapter: 'codex',
      command,
      args,
    };
  },

  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput {
    return parseCodexOutput(stdout, stderr, exitCode);
  },
};
