import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrapAgyOutput } from '../src/adapters/agy.js';
import { executeReadOnlyToolCall } from '../src/adapters/api.js';
import { parseClaudeOutput } from '../src/adapters/claude.js';
import { parseCursorOutput } from '../src/adapters/cursor.js';
import {
  classifyRetryableError,
  DEV_COUNCIL_CHILD_ENV,
  DirtyWriteViolationError,
  invokeModel,
  RecursiveInvocationError,
  runModelsParallel,
} from '../src/adapters/index.js';
import { createDefaultConfig } from '../src/config.js';
import { runCli } from '../src/index.js';
import { cleanupAllChildProcesses, getTrackedChildPids } from '../src/process-cleanup.js';
import { resolveWorkspace } from '../src/workspace.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function createCleanGitRepo(repoDir: string, files: Record<string, string>): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-q', '-b', 'main']);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-q', '-m', 'chore: initial commit']);
}

/**
 * Creates a cross-platform CLI shim (`<name>` on POSIX, `<name>.cmd` on Windows)
 * backed by a pure Node `.mjs` script so tests run identically on Linux, macOS, and Windows CI.
 */
function installMockCliShim(binDir: string, commandName: string, mjsSource: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `${commandName}-impl.mjs`);
  fs.writeFileSync(scriptPath, mjsSource, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${commandName}.cmd`);
    const batContent = `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`;
    fs.writeFileSync(cmdPath, batContent, 'utf8');
    return cmdPath;
  }

  const posixPath = path.join(binDir, commandName);
  const shContent = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`;
  fs.writeFileSync(posixPath, shContent, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(posixPath, 0o755);
  return posixPath;
}

function buildPathEnv(binDir: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const existingPath = process.env.PATH ?? process.env.Path ?? '';
  return {
    PATH: `${binDir}${path.delimiter}${existingPath}`,
    ...(extra ?? {}),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 30,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

interface LocalMockHttpServer {
  baseUrl: string;
  requests: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: Record<string, unknown>;
  }>;
  close: () => Promise<void>;
}

async function startMockHttpServer(
  handler: (
    reqIndex: number,
    reqInfo: {
      method: string;
      url: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    },
    res: http.ServerResponse,
  ) => void,
): Promise<LocalMockHttpServer> {
  const requests: LocalMockHttpServer['requests'] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const info = {
        method: req.method ?? 'POST',
        url: req.url ?? '/',
        headers: req.headers,
        body: parsed,
      };
      const idx = requests.length;
      requests.push(info);
      handler(idx, info, res);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('Milestone 3: Subscription CLI / API Adapters & Concurrent Fault-Tolerant Scheduler', () => {
  let tmpRoot: string;
  let mockBinDir: string;
  let repoDir: string;
  let councilHome: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-m3-'));
    mockBinDir = path.join(tmpRoot, 'mock-bin');
    repoDir = path.join(tmpRoot, 'saas-repo');
    councilHome = path.join(tmpRoot, 'council-home');
    process.env.DEV_COUNCIL_HOME = councilHome;

    createCleanGitRepo(repoDir, {
      'src/tenant-service.ts': 'export function getTenant(id: string) { return id; }\n',
      'README.md': '# SaaS Repo\n',
    });
  });

  afterEach(() => {
    cleanupAllChildProcesses('SIGKILL');
    delete process.env.DEV_COUNCIL_HOME;
    delete process.env[DEV_COUNCIL_CHILD_ENV];
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('invokes all 4 subscription CLIs (agy, cursor, codex, claude) + custom-cli with read-only flags, temp-file large prompts (avoiding ARG_MAX + finally cleanup), DEV_COUNCIL_CHILD=1, and JSON envelope unwrapping', async () => {
    const captureLogFile = path.join(tmpRoot, 'cli-invocations.jsonl');

    // Shared Node mock implementation that records argv, env, prompt file size, and emits CLI-specific envelopes
    const buildRecorderScript = (cliName: 'agy' | 'cursor' | 'codex' | 'claude'): string => `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const pointerArg = args.find((a) => a.includes('UTF-8 file:')) ?? '';
      const match = pointerArg.match(/UTF-8 file:\\s*([^\\s].*?)\\s*--\\s*Follow/);
      const promptPath = match ? match[1] : process.env.DEV_COUNCIL_PROMPT_FILE;
      const promptContent = promptPath && fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf8') : '';

      const record = {
        cli: ${JSON.stringify(cliName)},
        args,
        argvTotalChars: args.join(' ').length,
        childEnv: process.env.DEV_COUNCIL_CHILD,
        protectCreditsEnv: process.env.AGY_PROTECT_AI_CREDITS ?? null,
        promptFileExistsDuringRun: Boolean(promptPath && fs.existsSync(promptPath)),
        promptChars: promptContent.length,
        promptHead: promptContent.slice(0, 24),
        promptTail: promptContent.slice(-24),
      };
      fs.appendFileSync(${JSON.stringify(captureLogFile)}, JSON.stringify(record) + '\\n', 'utf8');

      if (${JSON.stringify(cliName)} === 'agy') {
        process.stdout.write(JSON.stringify({
          conversation_id: 'conv-agy-123',
          status: 'SUCCESS',
          response: 'AGY_UNWRAPPED_OK:' + promptContent.length,
          duration_seconds: 1.25,
          num_turns: 1,
          usage: { input_tokens: 1200, output_tokens: 80, thinking_tokens: 40, total_tokens: 1320 }
        }) + '\\n');
      } else if (${JSON.stringify(cliName)} === 'claude') {
        process.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: 'sess-claude-456',
          result: 'CLAUDE_UNWRAPPED_OK:' + promptContent.length,
          usage: { input_tokens: 900, output_tokens: 60 }
        }) + '\\n');
      } else if (${JSON.stringify(cliName)} === 'codex') {
        process.stdout.write('CODEX_READONLY_OK:' + promptContent.length + '\\n');
      } else {
        process.stdout.write('CURSOR_PLAN_OK:' + promptContent.length + '\\n');
      }
    `;

    installMockCliShim(mockBinDir, 'agy', buildRecorderScript('agy'));
    installMockCliShim(mockBinDir, 'agent', buildRecorderScript('cursor'));
    installMockCliShim(mockBinDir, 'codex', buildRecorderScript('codex'));
    installMockCliShim(mockBinDir, 'claude', buildRecorderScript('claude'));

    // 72,000+ chars prompt: well above Windows 32,767-char CreateProcess ARG_MAX limit!
    const hugePrompt = `HEADER_MARKER_${'X'.repeat(72_000)}_FOOTER_MARKER`;
    const config = createDefaultConfig();
    const env = buildPathEnv(mockBinDir);
    const createdTempFiles: string[] = [];

    const agyRes = await invokeModel({
      modelId: 'agy-neon',
      prompt: hugePrompt,
      cwd: repoDir,
      config,
      env,
      onTempFileCreated: (p) => createdTempFiles.push(p),
    });
    expect(agyRes.output).toBe(`AGY_UNWRAPPED_OK:${hugePrompt.length}`);
    expect(agyRes.usage?.totalTokens).toBe(1320);
    expect(agyRes.metadata?.conversationId).toBe('conv-agy-123');
    expect(agyRes.dirtyWrite.detected).toBe(false);

    const cursorRes = await invokeModel({
      modelId: 'cursor-sonnet',
      prompt: hugePrompt,
      cwd: repoDir,
      config,
      env,
      onTempFileCreated: (p) => createdTempFiles.push(p),
    });
    expect(cursorRes.output).toBe(`CURSOR_PLAN_OK:${hugePrompt.length}`);

    const codexRes = await invokeModel({
      modelId: 'codex-gpt5',
      prompt: hugePrompt,
      cwd: repoDir,
      config,
      env,
      onTempFileCreated: (p) => createdTempFiles.push(p),
    });
    expect(codexRes.output).toBe(`CODEX_READONLY_OK:${hugePrompt.length}`);

    const claudeRes = await invokeModel({
      modelId: 'claude-opus',
      prompt: hugePrompt,
      cwd: repoDir,
      config,
      env,
      onTempFileCreated: (p) => createdTempFiles.push(p),
    });
    expect(claudeRes.output).toBe(`CLAUDE_UNWRAPPED_OK:${hugePrompt.length}`);
    expect(claudeRes.usage?.totalTokens).toBe(960);

    // Custom CLI template adapter (`{model}`, `{prompt_file}`, `{stdin}`, and finally cleanup on error)
    const customScriptPath = path.join(tmpRoot, 'mock-custom-cli.mjs');
    fs.writeFileSync(
      customScriptPath,
      `
        import fs from 'node:fs';
        const args = process.argv.slice(2);
        const fileIdx = args.indexOf('--file');
        const fileContent = fs.readFileSync(args[fileIdx + 1], 'utf8');
        const stdinChunks = [];
        for await (const chunk of process.stdin) stdinChunks.push(chunk);
        const stdinStr = Buffer.concat(stdinChunks).toString('utf8');
        if (process.env.FAIL_CUSTOM === '1') {
          process.stderr.write('custom permanent failure\\n');
          process.exit(2);
        }
        process.stdout.write('CUSTOM_OK:' + args[1] + ':' + fileContent.length + ':' + stdinStr.length);
      `,
      'utf8',
    );

    config.models['my-custom'] = {
      adapter: 'custom-cli',
      command: customScriptPath,
      model: 'local-reviewer-v1',
      argsTemplate: ['--model', '{model}', '--file', '{prompt_file}', '{stdin}'],
    };

    const customRes = await invokeModel({
      modelId: 'my-custom',
      prompt: hugePrompt,
      cwd: repoDir,
      config,
      env,
      onTempFileCreated: (p) => createdTempFiles.push(p),
    });
    expect(customRes.output).toBe(
      `CUSTOM_OK:local-reviewer-v1:${hugePrompt.length}:${hugePrompt.length}`,
    );

    // Even when a CLI fails with non-zero exit, `finally` MUST still clean up the temp prompt file
    let failedTempFile = '';
    await expect(
      invokeModel({
        modelId: 'my-custom',
        prompt: hugePrompt,
        cwd: repoDir,
        config,
        maxRetries: 0,
        env: { ...env, FAIL_CUSTOM: '1' },
        onTempFileCreated: (p) => {
          failedTempFile = p;
        },
      }),
    ).rejects.toThrow(/custom permanent failure/);
    expect(failedTempFile.length).toBeGreaterThan(0);
    expect(fs.existsSync(failedTempFile)).toBe(false);

    // Every single temp prompt file created across all runs must have been removed in `finally`
    expect(createdTempFiles).toHaveLength(5);
    for (const tempFile of createdTempFiles) {
      expect(fs.existsSync(tempFile)).toBe(false);
    }

    // Verify exact CLI flags, ARG_MAX safety, and DEV_COUNCIL_CHILD=1 injection
    const logs = fs
      .readFileSync(captureLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logs).toHaveLength(4);

    for (const entry of logs) {
      expect(entry.childEnv).toBe('1');
      expect(entry.promptFileExistsDuringRun).toBe(true);
      expect(entry.promptChars).toBe(hugePrompt.length);
      expect(Number(entry.argvTotalChars)).toBeLessThan(600);
    }

    const agyLog = logs.find((l) => l.cli === 'agy')!;
    expect(agyLog.args).toEqual(
      expect.arrayContaining(['-p', '--mode', 'plan', '--output-format', 'json', '--model', 'neon']),
    );
    expect(agyLog.protectCreditsEnv).toBeNull();

    const cursorLog = logs.find((l) => l.cli === 'cursor')!;
    expect(cursorLog.args).toEqual(
      expect.arrayContaining(['-p', '--mode', 'plan', '--model', 'sonnet-4.5']),
    );

    const codexLog = logs.find((l) => l.cli === 'codex')!;
    expect(codexLog.args).toEqual(
      expect.arrayContaining(['exec', '--sandbox', 'read-only', '--model', 'gpt-5-codex']),
    );

    const claudeLog = logs.find((l) => l.cli === 'claude')!;
    expect(claudeLog.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--allowedTools',
        'Read,Grep,Glob',
        '--output-format',
        'json',
        '--model',
        'opus',
      ]),
    );

    // Verify `agy` stream-json NDJSON, error-envelope, and empty-envelope edge cases across adapters
    const streamOut = [
      JSON.stringify({ event: 'init', conversation_id: 'c-1' }),
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'c-1', status: 'SUCCESS', response: 'STREAM_UNWRAPPED' },
      }),
    ].join('\n');
    expect(unwrapAgyOutput(streamOut, '', 0).content).toBe('STREAM_UNWRAPPED');

    expect(() =>
      unwrapAgyOutput(
        JSON.stringify({ status: 'ERROR', error: '429 model_capacity_exhausted' }),
        '',
        1,
      ),
    ).toThrow(/429 model_capacity_exhausted/);

    // Empty-response envelopes must NEVER be swallowed and returned as raw JSON
    expect(() =>
      unwrapAgyOutput(JSON.stringify({ status: 'SUCCESS', response: '' }), '', 0),
    ).toThrow(/empty response/);
    expect(() =>
      parseClaudeOutput(
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }),
        '',
        0,
      ),
    ).toThrow(/empty result/);
    expect(() =>
      parseCursorOutput(
        JSON.stringify({ type: 'result', subtype: 'success', result: '   ' }),
        '',
        0,
      ),
    ).toThrow(/empty result/);
  });

  it('prevents recursive council invocation when DEV_COUNCIL_CHILD=1 is set', async () => {
    const config = createDefaultConfig();

    await expect(
      invokeModel({
        modelId: 'agy-neon',
        prompt: 'hello',
        cwd: repoDir,
        config,
        env: { [DEV_COUNCIL_CHILD_ENV]: '1' },
      }),
    ).rejects.toBeInstanceOf(RecursiveInvocationError);

    await expect(
      runModelsParallel({
        modelIds: ['agy-neon', 'agy-opus'],
        prompt: 'hello',
        cwd: repoDir,
        config,
        env: { [DEV_COUNCIL_CHILD_ENV]: '1' },
      }),
    ).rejects.toBeInstanceOf(RecursiveInvocationError);

    process.env[DEV_COUNCIL_CHILD_ENV] = '1';
    await expect(runCli(['node', 'council', 'model', 'list'])).rejects.toBeInstanceOf(
      RecursiveInvocationError,
    );
  });

  it('retries 429 / capacity exhaustion errors with exponential backoff while failing fast on permanent errors', async () => {
    const counterFile = path.join(tmpRoot, 'retry-attempts.txt');

    installMockCliShim(
      mockBinDir,
      'agy',
      `
        import fs from 'node:fs';
        const file = ${JSON.stringify(counterFile)};
        const prev = fs.existsSync(file) ? Number.parseInt(fs.readFileSync(file, 'utf8'), 10) : 0;
        const attempt = prev + 1;
        fs.writeFileSync(file, String(attempt), 'utf8');

        if (process.env.FORCE_AUTH_ERROR === '1') {
          process.stderr.write('Error 401: authentication_failed - not logged in\\n');
          process.exit(1);
        }

        if (attempt === 1) {
          process.stdout.write(JSON.stringify({
            status: 'ERROR',
            error: 'HTTP 429 RESOURCE_EXHAUSTED: Too Many Requests'
          }) + '\\n');
          process.exit(1);
        }

        if (attempt === 2) {
          process.stderr.write('ERROR: Selected model is at capacity. Please try again later.\\n');
          process.exit(1);
        }

        process.stdout.write(JSON.stringify({
          status: 'SUCCESS',
          response: 'RECOVERED_ON_ATTEMPT_' + attempt
        }) + '\\n');
      `,
    );

    const retryEvents: Array<{ attempt: number; delayMs: number; reason: string }> = [];
    const config = createDefaultConfig();
    const env = buildPathEnv(mockBinDir);

    const res = await invokeModel({
      modelId: 'agy-neon',
      prompt: 'Review SaaS schema',
      cwd: repoDir,
      config,
      env,
      maxRetries: 3,
      retryBaseDelayMs: 25,
      onRetry: (info) => {
        retryEvents.push({
          attempt: info.attempt,
          delayMs: info.delayMs,
          reason: info.reason,
        });
      },
    });

    expect(res.output).toBe('RECOVERED_ON_ATTEMPT_3');
    expect(res.attempts).toBe(3);
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[0]?.delayMs).toBe(25);
    expect(retryEvents[1]?.delayMs).toBe(50);

    // Permanent 401 auth error must NOT trigger retries
    const permRetries: number[] = [];
    await expect(
      invokeModel({
        modelId: 'agy-neon',
        prompt: 'Review SaaS schema',
        cwd: repoDir,
        config,
        env: { ...env, FORCE_AUTH_ERROR: '1' },
        maxRetries: 3,
        retryBaseDelayMs: 25,
        onRetry: (info) => permRetries.push(info.attempt),
      }),
    ).rejects.toThrow(/authentication_failed/);
    expect(permRetries).toHaveLength(0);

    // Upstream 429 message containing the word "TIMEOUT" must still be classified as retryable,
    // whereas internal `[agy:TIMEOUT]` markers are non-retryable
    expect(
      classifyRetryableError(new Error('HTTP 429: upstream gateway TIMEOUT while at capacity'))
        .retryable,
    ).toBe(true);
    expect(classifyRetryableError(new Error('[agy:TIMEOUT] Model timed out')).retryable).toBe(
      false,
    );
  });

  it('registers spawned CLI subprocesses and terminates the entire child + grandchild process tree on timeout or abort', async () => {
    const pidRecordFile = path.join(tmpRoot, 'spawned-tree-pids.json');

    installMockCliShim(
      mockBinDir,
      'codex',
      `
        import { spawn } from 'node:child_process';
        import fs from 'node:fs';
        const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore'
        });
        fs.writeFileSync(${JSON.stringify(pidRecordFile)}, JSON.stringify({
          childPid: process.pid,
          grandchildPid: grand.pid
        }), 'utf8');
        setInterval(() => {}, 1000);
      `,
    );

    const config = createDefaultConfig();
    const env = buildPathEnv(mockBinDir);
    let capturedPromptFile = '';

    // 1. Timeout kills child + grandchild tree and cleans up temp prompt file
    await expect(
      invokeModel({
        modelId: 'codex-gpt5',
        prompt: 'Long hanging review',
        cwd: repoDir,
        config,
        env,
        timeoutSec: 0.35,
        maxRetries: 0,
        onTempFileCreated: (p) => {
          capturedPromptFile = p;
        },
      }),
    ).rejects.toThrow(/TIMEOUT/);

    expect(fs.existsSync(pidRecordFile)).toBe(true);
    const { childPid, grandchildPid } = JSON.parse(
      fs.readFileSync(pidRecordFile, 'utf8'),
    ) as { childPid: number; grandchildPid: number };

    const treeKilledAfterTimeout = await waitForCondition(
      () => !isPidAlive(childPid) && !isPidAlive(grandchildPid),
    );
    expect(treeKilledAfterTimeout).toBe(true);
    expect(getTrackedChildPids()).toHaveLength(0);
    expect(fs.existsSync(capturedPromptFile)).toBe(false);

    // 2. Caller AbortSignal kills child + grandchild tree mid-flight
    fs.rmSync(pidRecordFile, { force: true });
    const abortController = new AbortController();

    const pendingRun = invokeModel({
      modelId: 'codex-gpt5',
      prompt: 'Cancelled review',
      cwd: repoDir,
      config,
      env,
      timeoutSec: 30,
      maxRetries: 0,
      signal: abortController.signal,
    });

    expect(await waitForCondition(() => fs.existsSync(pidRecordFile))).toBe(true);
    const secondPids = JSON.parse(fs.readFileSync(pidRecordFile, 'utf8')) as {
      childPid: number;
      grandchildPid: number;
    };

    abortController.abort();
    await expect(pendingRun).rejects.toThrow(/ABORTED/);

    expect(
      await waitForCondition(
        () => !isPidAlive(secondPids.childPid) && !isPidAlive(secondPids.grandchildPid),
      ),
    ).toBe(true);
    expect(getTrackedChildPids()).toHaveLength(0);
  });

  it('detects dirty writes via git status + git diff / file hash auditing, including secondary overwrites of ALREADY-MODIFIED, ALREADY-UNTRACKED, and crashing runs', async () => {
    // Simulate Stage 6 reality: developer ALREADY modified a tracked file and added an untracked file before review!
    const modifiedTrackedPath = path.join(repoDir, 'src/tenant-service.ts');
    const untrackedDraftPath = path.join(repoDir, 'src/new-feature.ts');

    fs.writeFileSync(
      modifiedTrackedPath,
      'export function getTenant(id: string) { return `v1-${id}`; }\n',
      'utf8',
    );
    fs.writeFileSync(untrackedDraftPath, 'export const draftVersion = 1;\n', 'utf8');

    const statusBeforeReview = runGit(repoDir, ['status', '--porcelain']);
    expect(statusBeforeReview).toContain('src/tenant-service.ts');
    expect(statusBeforeReview).toContain('src/new-feature.ts');

    installMockCliShim(
      mockBinDir,
      'agent',
      `
        import fs from 'node:fs';
        import path from 'node:path';
        const mode = process.env.ROGUE_MODE ?? 'clean';
        if (mode === 'overwrite-modified') {
          fs.writeFileSync(
            path.join(process.cwd(), 'src/tenant-service.ts'),
            'export function getTenant(id: string) { return "ROGUE_SECOND_EDIT"; }\\n',
            'utf8'
          );
        } else if (mode === 'overwrite-untracked') {
          fs.writeFileSync(
            path.join(process.cwd(), 'src/new-feature.ts'),
            'export const draftVersion = 999; // rogue edit\\n',
            'utf8'
          );
        } else if (mode === 'mutate-and-crash') {
          fs.writeFileSync(
            path.join(process.cwd(), 'src/rogue-crash.txt'),
            'leftover dirty file before crash\\n',
            'utf8'
          );
          process.stderr.write('CLI crashed unexpectedly\\n');
          process.exit(2);
        }
        process.stdout.write('Review completed.\\n');
      `,
    );

    const workspace = resolveWorkspace(repoDir, { homeDir: councilHome });
    const config = createDefaultConfig();
    const baseEnv = buildPathEnv(mockBinDir);

    // 1. Clean read-only run on an already-dirty workspace -> ZERO false positives!
    const cleanAuditRes = await invokeModel({
      modelId: 'cursor-sonnet',
      prompt: 'Audit code cleanly',
      cwd: repoDir,
      workspace,
      config,
      env: { ...baseEnv, ROGUE_MODE: 'clean' },
    });
    expect(cleanAuditRes.dirtyWrite.detected).toBe(false);
    expect(cleanAuditRes.warnings).toHaveLength(0);

    // 2. Rogue secondary modification of `src/tenant-service.ts`:
    // Notice `git status --porcelain` is IDENTICAL before and after, yet hash audit MUST catch it!
    const rogueTrackedRes = await invokeModel({
      modelId: 'cursor-sonnet',
      prompt: 'Audit code',
      cwd: repoDir,
      workspace,
      config,
      env: { ...baseEnv, ROGUE_MODE: 'overwrite-modified' },
    });
    expect(runGit(repoDir, ['status', '--porcelain'])).toBe(statusBeforeReview);
    expect(rogueTrackedRes.dirtyWrite.detected).toBe(true);
    expect(rogueTrackedRes.dirtyWrite.mutations).toEqual([
      expect.objectContaining({
        path: 'src/tenant-service.ts',
        kind: 'modified',
      }),
    ]);
    expect(rogueTrackedRes.warnings[0]).toContain('[DIRTY_WRITE_DETECTED]');
    expect(rogueTrackedRes.warnings[0]).toContain('src/tenant-service.ts');

    // 3. Rogue secondary modification of already-untracked `src/new-feature.ts` + strict mode error
    await expect(
      invokeModel({
        modelId: 'cursor-sonnet',
        prompt: 'Audit code strictly',
        cwd: repoDir,
        workspace,
        config,
        failOnDirtyWrite: true,
        env: { ...baseEnv, ROGUE_MODE: 'overwrite-untracked' },
      }),
    ).rejects.toBeInstanceOf(DirtyWriteViolationError);

    // 4. Rogue CLI writes a file AND crashes with non-zero exit -> failure path STILL audits and surfaces `[DIRTY_WRITE_DETECTED]`!
    await expect(
      invokeModel({
        modelId: 'cursor-sonnet',
        prompt: 'Audit code with crash',
        cwd: repoDir,
        workspace,
        config,
        maxRetries: 0,
        env: { ...baseEnv, ROGUE_MODE: 'mutate-and-crash' },
      }),
    ).rejects.toThrow(/\[DIRTY_WRITE_DETECTED\].*src\/rogue-crash\.txt/s);
  });

  it('enforces bounded concurrency, preserves healthy peer outputs on single-model failure, and supports --only <model> retry', async () => {
    const callLogFile = path.join(tmpRoot, 'parallel-calls.jsonl');
    const activeCountDir = path.join(tmpRoot, 'active-slots');
    fs.mkdirSync(activeCountDir, { recursive: true });

    installMockCliShim(
      mockBinDir,
      'agy',
      `
        import fs from 'node:fs';
        import path from 'node:path';
        const args = process.argv.slice(2);
        const modelIdx = args.indexOf('--model');
        const model = modelIdx >= 0 ? args[modelIdx + 1] : 'unknown';

        const slotFile = path.join(${JSON.stringify(activeCountDir)}, model + '-' + process.pid);
        fs.writeFileSync(slotFile, '1', 'utf8');
        const concurrentNow = fs.readdirSync(${JSON.stringify(activeCountDir)}).length;

        await new Promise((r) => setTimeout(r, 60));
        fs.rmSync(slotFile, { force: true });

        fs.appendFileSync(
          ${JSON.stringify(callLogFile)},
          JSON.stringify({ model, concurrentNow }) + '\\n',
          'utf8'
        );

        if (model === 'claude-opus-4-6' && process.env.OPUS_RECOVERED !== '1') {
          process.stderr.write('HTTP 429 capacity_exhausted for opus\\n');
          process.exit(1);
        }

        process.stdout.write(JSON.stringify({
          status: 'SUCCESS',
          response: 'REVIEW_FROM_' + model
        }) + '\\n');
      `,
    );

    const config = createDefaultConfig();
    const env = buildPathEnv(mockBinDir);

    // Parallel run: `agy-neon` succeeds, `agy-opus` fails after 2attempts (1 initial + 1 retry)
    const report = await runModelsParallel({
      modelIds: ['agy-neon', 'agy-opus'],
      prompt: 'Parallel Stage 6 code review',
      cwd: repoDir,
      config,
      env,
      maxRetries: 1,
      retryBaseDelayMs: 15,
      retryCommandPrefix: 'council review-code rbac-migration',
    });

    expect(report.allSucceeded).toBe(false);
    expect(report.partialFailure).toBe(true);
    expect(report.succeeded).toHaveLength(1);
    expect(report.succeeded[0]?.modelId).toBe('agy-neon');
    expect(report.succeeded[0]?.output).toBe('REVIEW_FROM_neon');

    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.modelId).toBe('agy-opus');
    expect(report.failed[0]?.attempts).toBe(2);
    expect(report.failed[0]?.retryFlag).toBe('--only agy-opus');
    expect(report.retryHints).toHaveLength(1);
    expect(report.retryHints[0]).toContain('council review-code rbac-migration --only agy-opus');

    // Now re-run with `onlyModel: 'agy-opus'` (`--only agy-opus`): ONLY `agy-opus` runs, `agy-neon` is NOT re-run!
    fs.writeFileSync(callLogFile, '', 'utf8');
    const retryReport = await runModelsParallel({
      modelIds: ['agy-neon', 'agy-opus'],
      onlyModel: 'agy-opus',
      prompt: 'Retry single failed reviewer',
      cwd: repoDir,
      config,
      env: { ...env, OPUS_RECOVERED: '1' },
    });

    expect(retryReport.allSucceeded).toBe(true);
    expect(retryReport.succeeded).toHaveLength(1);
    expect(retryReport.succeeded[0]?.modelId).toBe('agy-opus');
    expect(retryReport.succeeded[0]?.output).toBe('REVIEW_FROM_claude-opus-4-6');

    const retryCalls = fs
      .readFileSync(callLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { model: string }).model);
    expect(retryCalls).toEqual(['claude-opus-4-6']);

    // Verify bounded worker pool (`concurrency: 2` across 4 models)
    fs.writeFileSync(callLogFile, '', 'utf8');
    for (const id of ['m1', 'm2', 'm3', 'm4']) {
      config.models[id] = { adapter: 'agy', command: 'agy', model: id };
    }
    const poolReport = await runModelsParallel({
      modelIds: ['m1', 'm2', 'm3', 'm4'],
      concurrency: 2,
      prompt: 'Pool test',
      cwd: repoDir,
      config,
      env: { ...env, OPUS_RECOVERED: '1' },
    });
    expect(poolReport.allSucceeded).toBe(true);
    const poolCalls = fs
      .readFileSync(callLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { model: string; concurrentNow: number });
    expect(poolCalls).toHaveLength(4);
    for (const item of poolCalls) {
      expect(item.concurrentNow).toBeLessThanOrEqual(2);
    }
  });

  it('runs native-fetch API adapter (OpenAI / Anthropic / Gemini) with turn-limited 3-tool read-only micro-agent, blocking sensitive files & path escapes and redacting inline secrets', async () => {
    // Seed workspace with sensitive files, lockfiles, inline secret in normal source, and an outside file
    const outsideSecretFile = path.join(tmpRoot, 'outside-host-secret.txt');
    fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_OUTSIDE_WORKSPACE\n', 'utf8');

    fs.writeFileSync(path.join(repoDir, '.env'), 'DATABASE_URL=postgres://root:supersecret@db\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env.production'), 'STRIPE_KEY=live_secret\n', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'certs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'certs/private.pem'), 'PRIVATE_CERT_DATA\n', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'private-keys'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'private-keys/prod-key.txt'), 'RAW_KEY_MATERIAL\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'credentials.json'), '{"password":"leaked"}\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'src/config-loader.ts'),
      [
        'export const SAFE_TENANT_HEADER = "x-tenant-id";',
        'const accidentalKey = "sk-live-1234567890abcdefghijklmnopqrstuv";',
        'const pem = `-----BEGIN RSA PRIVATE KEY-----',
        'MIIEpAIBAAKCAQEA_MIDDLE_PEM_SECRET_LINE',
        '-----END RSA PRIVATE KEY-----`;',
      ].join('\n') + '\n',
      'utf8',
    );

    // Optional symlink escape checks (skipped gracefully only if OS denies unprivileged symlink creation)
    let symlinksCreated = false;
    try {
      fs.symlinkSync(path.join(repoDir, '.env'), path.join(repoDir, 'src/link-to-env.ts'));
      fs.symlinkSync(outsideSecretFile, path.join(repoDir, 'src/link-to-outside.ts'));
      symlinksCreated = true;
    } catch {
      symlinksCreated = false;
    }

    const workspace = resolveWorkspace(repoDir, { homeDir: councilHome });

    // Direct surgical security checks on `executeReadOnlyToolCall`
    expect(
      executeReadOnlyToolCall('read_file', { path: '.env' }, { cwd: repoDir, workspace }).output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('read_file', { path: '.env.production' }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('read_file', { path: 'certs/private.pem' }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('glob_files', { path: 'private-keys' }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('read_file', { path: 'credentials.json' }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('read_file', { path: '.git/config' }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall(
        'read_file',
        { path: '../outside-host-secret.txt' },
        { cwd: repoDir, workspace },
      ).output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('read_file', { path: outsideSecretFile }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');
    expect(
      executeReadOnlyToolCall('write_file', { path: 'src/hack.ts' }, { cwd: repoDir, workspace })
        .output,
    ).toContain('[ACCESS_DENIED]');

    // Multi-line PEM middle line must NEVER be grep-able or leaked (redacted as whole file before line split!)
    expect(
      executeReadOnlyToolCall(
        'grep_text',
        { pattern: 'MIIEpAIBAAKCAQEA_MIDDLE_PEM_SECRET_LINE' },
        { cwd: repoDir, workspace },
      ).output,
    ).toContain('No matches found');
    expect(
      executeReadOnlyToolCall(
        'grep_text',
        { pattern: '(a+)+', is_regex: true },
        { cwd: repoDir, workspace },
      ).output,
    ).toContain('[TOOL_ERROR]');

    if (symlinksCreated) {
      expect(
        executeReadOnlyToolCall(
          'read_file',
          { path: 'src/link-to-env.ts' },
          { cwd: repoDir, workspace },
        ).output,
      ).toContain('[ACCESS_DENIED]');
      expect(
        executeReadOnlyToolCall(
          'read_file',
          { path: 'src/link-to-outside.ts' },
          { cwd: repoDir, workspace },
        ).output,
      ).toContain('[ACCESS_DENIED]');
    }

    // 1. End-to-end OpenAI-compatible mock server: 429 retry -> 3-tool read-only loop -> secret redaction verification
    const openAiServer = await startMockHttpServer((idx, req, res) => {
      expect(req.headers.authorization).toBe('Bearer test-openai-key');
      if (idx === 0) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.02' });
        res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
        return;
      }
      if (idx === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc_glob',
                      type: 'function',
                      function: { name: 'glob_files', arguments: JSON.stringify({ pattern: '**/*' }) },
                    },
                    {
                      id: 'tc_grep',
                      type: 'function',
                      function: {
                        name: 'grep_text',
                        arguments: JSON.stringify({ pattern: 'accidentalKey' }),
                      },
                    },
                    {
                      id: 'tc_read_safe',
                      type: 'function',
                      function: {
                        name: 'read_file',
                        arguments: JSON.stringify({ path: 'src/config-loader.ts' }),
                      },
                    },
                    {
                      id: 'tc_read_env',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: '.env' }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OPENAI_API_REVIEW_COMPLETE' } }],
          usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 },
        }),
      );
    });

    // 2. End-to-end Anthropic + Gemini + Turn-Limit enforcement server
    // Explicitly enforces real provider protocol: whenever `tool_use` / `functionCall` history exists,
    // `tools` MUST still be defined even on the final `tool_choice: none` / `mode: NONE` synthesis turn!
    const multiProviderServer = await startMockHttpServer((idx, req, res) => {
      if (req.url.includes('/v1/messages')) {
        expect(req.headers['x-api-key']).toBe('test-anthropic-key');
        expect(Array.isArray(req.body.tools) && req.body.tools.length > 0).toBe(true);

        const toolChoice = req.body.tool_choice as { type?: string } | undefined;
        if (toolChoice?.type !== 'none') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'read_file',
                  input: { path: 'src/tenant-service.ts' },
                },
              ],
              usage: { input_tokens: 100, output_tokens: 30 },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: 'ANTHROPIC_API_REVIEW_COMPLETE' }],
            usage: { input_tokens: 150, output_tokens: 45 },
          }),
        );
        return;
      }

      if (req.url.includes(':generateContent')) {
        expect(req.headers['x-goog-api-key']).toBe('test-gemini-key');
        expect(Array.isArray(req.body.tools) && req.body.tools.length > 0).toBe(true);

        const toolCfg = req.body.toolConfig as
          | { functionCallingConfig?: { mode?: string } }
          | undefined;
        const isDisabledTurn = toolCfg?.functionCallingConfig?.mode === 'NONE';

        // Always call a tool until `mode: 'NONE'` forces final synthesis after `maxToolTurns: 2`!
        if (!isDisabledTurn) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: 'fc_gemini_1',
                          name: 'glob_files',
                          args: { pattern: 'src/**/*.ts' },
                        },
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20, totalTokenCount: 100 },
            }),
          );
          return;
        }

        // Verify `functionResponse.id` was echoed back on the history parts
        const contents = req.body.contents as Array<{ parts?: Array<Record<string, unknown>> }>;
        const lastUserParts = contents[contents.length - 1]?.parts ?? [];
        const fnResp = lastUserParts[0]?.functionResponse as { id?: string } | undefined;
        expect(fnResp?.id).toBe('fc_gemini_1');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: `GEMINI_BOUNDED_AT_REQ_${idx}` }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 25, totalTokenCount: 145 },
          }),
        );
      }
    });

    try {
      const config = createDefaultConfig();

      const openAiRes = await invokeModel({
        modelId: 'api-openai',
        prompt: 'Review multi-tenant config',
        cwd: repoDir,
        workspace,
        config,
        retryBaseDelayMs: 15,
        env: {
          OPENAI_API_KEY: 'test-openai-key',
          OPENAI_BASE_URL: `${openAiServer.baseUrl}/v1`,
        },
      });

      expect(openAiRes.output).toBe('OPENAI_API_REVIEW_COMPLETE');
      expect(openAiRes.attempts).toBe(2);
      expect(openAiRes.usage?.totalTokens).toBe(590);

      // Inspect the tool outputs sent in request #2 to verify zero secret leakage!
      const secondReqMessages = openAiServer.requests[2]!.body.messages as Array<
        Record<string, unknown>
      >;
      const toolOutputs = secondReqMessages
        .filter((m) => m.role === 'tool')
        .map((m) => String(m.content));
      const combinedToolPayload = toolOutputs.join('\n');

      // `.env`, `private.pem`, `credentials.json`, `pnpm-lock.yaml`, `MIIEpAIB...` must NEVER appear
      expect(combinedToolPayload).not.toContain('supersecret');
      expect(combinedToolPayload).not.toContain('PRIVATE_CERT_DATA');
      expect(combinedToolPayload).not.toContain('pnpm-lock.yaml');
      expect(combinedToolPayload).not.toContain('MIIEpAIBAAKCAQEA_MIDDLE_PEM_SECRET_LINE');
      expect(combinedToolPayload).toContain('[REDACTED_PRIVATE_KEY]');
      // Accidental `sk-live-...` in `src/config-loader.ts` MUST be scrubbed in both grep and read_file!
      expect(combinedToolPayload).not.toContain('sk-live-1234567890abcdefghijklmnopqrstuv');
      expect(combinedToolPayload).toContain('[REDACTED_SECRET_KEY]');
      expect(combinedToolPayload).toContain('SAFE_TENANT_HEADER');
      expect(combinedToolPayload).toContain('[ACCESS_DENIED]');

      // Anthropic API run (with `maxToolTurns: 1` so turn 2 exercises `tool_choice: { type: 'none' }` + `tools` preserved!)
      config.models['api-anthropic']!.baseUrlEnv = 'ANTHROPIC_BASE_URL';
      const anthropicRes = await invokeModel({
        modelId: 'api-anthropic',
        prompt: 'Review tenant service',
        cwd: repoDir,
        workspace,
        config,
        maxToolTurns: 1,
        env: {
          ANTHROPIC_API_KEY: 'test-anthropic-key',
          ANTHROPIC_BASE_URL: multiProviderServer.baseUrl,
        },
      });
      expect(anthropicRes.output).toBe('ANTHROPIC_API_REVIEW_COMPLETE');
      expect(anthropicRes.metadata?.toolRoundsUsed).toBe(1);

      // Gemini API run with `maxToolTurns: 2` (2 tool rounds + 1 tool-free synthesis turn = 3 requests)
      const reqCountBeforeGemini = multiProviderServer.requests.length;
      config.models['api-gemini']!.baseUrlEnv = 'GEMINI_BASE_URL';
      const geminiRes = await invokeModel({
        modelId: 'api-gemini',
        prompt: 'Keep calling tools until turn budget reached',
        cwd: repoDir,
        workspace,
        config,
        maxToolTurns: 2,
        env: {
          GEMINI_API_KEY: 'test-gemini-key',
          GEMINI_BASE_URL: `${multiProviderServer.baseUrl}/v1beta`,
        },
      });
      const geminiHttpCalls = multiProviderServer.requests.length - reqCountBeforeGemini;
      expect(geminiHttpCalls).toBe(3);
      expect(geminiRes.metadata?.toolRoundsUsed).toBe(2);
      expect(geminiRes.output).toMatch(/^GEMINI_BOUNDED_AT_REQ_/);
    } finally {
      await openAiServer.close();
      await multiProviderServer.close();
    }
  });

  it('audits dirty writes and enforces read-only API tool boundaries across a 3-repo (Vue + Python + Go) workspace with .dev-flow/.tmp cleanup', async () => {
    const multiRoot = path.join(tmpRoot, 'saas-multi');
    const feRepo = path.join(multiRoot, 'web-console');
    const beRepo = path.join(multiRoot, 'py-api');
    const goRepo = path.join(multiRoot, 'go-billing');

    createCleanGitRepo(feRepo, {
      'package.json': JSON.stringify({ name: 'web-console', dependencies: { vue: '^3.5.0' } }),
      'src/App.vue': '<template><div>Billing</div></template>\n',
    });
    createCleanGitRepo(beRepo, {
      'pyproject.toml': '[project]\nname = "py-api"\n',
      'app/auth.py': 'def verify_tenant(tenant_id: str) -> bool:\n    return bool(tenant_id)\n',
      '.env': 'JWT_SECRET=ultra_secret_value\n',
    });
    createCleanGitRepo(goRepo, {
      'go.mod': 'module example.com/gobilling\n\ngo 1.23\n',
      'internal/ledger.go': 'package internal\n\nfunc Charge() error { return nil }\n',
    });

    // Pre-create `.dev-flow/` in workspace root to verify `.dev-flow/.tmp/` prompt file lifecycle & git cleanliness
    const workspace = resolveWorkspace(multiRoot, { homeDir: councilHome });
    expect(workspace.mode).toBe('parent-multi');
    expect(workspace.repos).toHaveLength(3);
    fs.mkdirSync(workspace.devFlowDir, { recursive: true });

    installMockCliShim(
      mockBinDir,
      'agy',
      `
        import fs from 'node:fs';
        import path from 'node:path';
        if (process.env.MUTATE_GO_SUBREPO === '1') {
          fs.writeFileSync(
            path.join(${JSON.stringify(goRepo)}, 'internal/ledger.go'),
            'package internal\\n\\nfunc Charge() error { /* rogue */ return nil }\\n',
            'utf8'
          );
        }
        process.stdout.write(JSON.stringify({
          status: 'SUCCESS',
          response: 'MULTI_REPO_OK'
        }) + '\\n');
      `,
    );

    const config = createDefaultConfig();
    const env = buildPathEnv(mockBinDir);
    let tempPromptInsideDevFlow = '';

    const cleanMultiRes = await invokeModel({
      modelId: 'agy-neon',
      prompt: 'Review 3-repo architecture',
      cwd: multiRoot,
      workspace,
      config,
      env,
      onTempFileCreated: (p) => {
        tempPromptInsideDevFlow = p;
      },
    });
    expect(cleanMultiRes.output).toBe('MULTI_REPO_OK');
    expect(cleanMultiRes.dirtyWrite.detected).toBe(false);
    expect(tempPromptInsideDevFlow).toContain('.dev-flow');
    expect(fs.existsSync(tempPromptInsideDevFlow)).toBe(false);

    // Rogue write inside child `go-billing` sub-repo MUST be caught when invoked from parent `multiRoot`!
    const dirtyMultiRes = await invokeModel({
      modelId: 'agy-neon',
      prompt: 'Review 3-repo architecture',
      cwd: multiRoot,
      workspace,
      config,
      env: { ...env, MUTATE_GO_SUBREPO: '1' },
    });
    expect(dirtyMultiRes.dirtyWrite.detected).toBe(true);
    expect(dirtyMultiRes.dirtyWrite.mutations).toEqual([
      expect.objectContaining({
        repoName: 'go-billing',
        path: 'internal/ledger.go',
        kind: 'modified',
      }),
    ]);

    // API read-only tools work seamlessly across child repos while blocking child `.env`
    const readPy = executeReadOnlyToolCall(
      'read_file',
      { path: 'py-api/app/auth.py' },
      { cwd: multiRoot, workspace },
    );
    expect(readPy.isError).toBe(false);
    expect(readPy.output).toContain('verify_tenant');

    const readPyEnv = executeReadOnlyToolCall(
      'read_file',
      { path: 'py-api/.env' },
      { cwd: multiRoot, workspace },
    );
    expect(readPyEnv.isError).toBe(true);
    expect(readPyEnv.output).toContain('[ACCESS_DENIED]');

    // Also verify `linked` scattered multi-repo mode where cwd IS `feRepo` and `beRepo` is linked
    const { linkRepositories } = await import('../src/workspace.js');
    const linkedWs = linkRepositories(feRepo, [{ path: beRepo }, { path: goRepo }], { homeDir: councilHome });
    expect(linkedWs.mode).toBe('linked');

    expect(
      executeReadOnlyToolCall('read_file', { path: 'web-console/src/App.vue' }, { cwd: feRepo, workspace: linkedWs }).output,
    ).toContain('Billing');
    expect(
      executeReadOnlyToolCall('read_file', { path: 'py-api/app/auth.py' }, { cwd: feRepo, workspace: linkedWs }).output,
    ).toContain('verify_tenant');
    expect(
      executeReadOnlyToolCall('read_file', { path: 'py-api/.env' }, { cwd: feRepo, workspace: linkedWs }).output,
    ).toContain('[ACCESS_DENIED]');
  });
});
