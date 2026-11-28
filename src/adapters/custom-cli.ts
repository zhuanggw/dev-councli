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

/**
 * Custom CLI template adapter (`adapter: 'custom-cli'`).
 *
 * Supported `argsTemplate` placeholders (substituted per-argument without shell interpolation):
 * - `{model}` -> `modelDef.model`
 * - `{prompt_file}` -> path to temporary UTF-8 prompt file
 * - `{pointer_prompt}` / `{prompt}` -> short pointer instruction referencing `{prompt_file}`
 * - `{cwd}` -> working directory path
 * - `{stdin}` -> sentinel token removed from `args` that pipes `rawPrompt` via child stdin
 */
export const customCliAdapter: CliAdapter = {
  kind: 'custom-cli',

  buildInvocation(
    modelDef: ModelDefinition,
    payload: CliPromptPayload,
    context: CliAdapterContext,
  ): CliInvocationPlan {
    const command = modelDef.command?.trim();
    if (!command) {
      throw new Error(
        `Custom CLI model "${modelDef.model}" requires a non-empty "command" field in config.yaml.`,
      );
    }

    const rawTemplate =
      modelDef.argsTemplate && modelDef.argsTemplate.length > 0
        ? modelDef.argsTemplate
        : ['--model', '{model}', '{pointer_prompt}'];

    let pipeStdin = false;
    const args: string[] = [];

    for (const item of rawTemplate) {
      if (item === '{stdin}') {
        pipeStdin = true;
        continue;
      }
      args.push(
        item
          .replaceAll('{model}', modelDef.model)
          .replaceAll('{prompt_file}', payload.promptFilePath)
          .replaceAll('{pointer_prompt}', payload.pointerPrompt)
          .replaceAll('{prompt}', payload.pointerPrompt)
          .replaceAll('{cwd}', context.cwd),
      );
    }

    return {
      adapter: 'custom-cli',
      command,
      args,
      ...(pipeStdin ? { stdinText: payload.rawPrompt } : {}),
    };
  },

  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput {
    const trimmed = stdout.trim();

    if (exitCode !== 0) {
      const detail = stderr.trim() || trimmed || `Process exited with code ${exitCode}`;
      throw new Error(`[custom-cli:EXIT_${exitCode}] ${detail}`);
    }

    if (!trimmed) {
      throw new Error('Custom CLI adapter produced empty stdout.');
    }

    // Unwrap optional explicit wrapper envelopes (`{ status, response }` without altering raw review JSON)
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }
      if (
        isPlainObject(parsed) &&
        typeof parsed.status === 'string' &&
        typeof parsed.response === 'string'
      ) {
        if (parsed.status.toUpperCase() !== 'SUCCESS') {
          const errMsg = typeof parsed.error === 'string' ? parsed.error : stderr.trim();
          throw new Error(`[custom-cli:${parsed.status}] ${errMsg || 'Non-success envelope'}`);
        }
        const unwrapped = parsed.response.trim();
        if (!unwrapped) {
          throw new Error('[custom-cli:EMPTY] Custom CLI returned an empty response in JSON envelope.');
        }
        return { content: unwrapped };
      }
    }

    return { content: trimmed };
  },
};
