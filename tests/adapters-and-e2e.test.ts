import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agyAdapter,
  createAgyStreamProgressTracker,
  inspectAgyStreamProgress,
  unwrapAgyOutput,
} from '../src/adapters/agy.js';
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
import {
  CODE_REVIEW_JSON_SCHEMA,
  DESIGN_CRITIC_JSON_SCHEMA,
  DESIGN_JUDGE_JSON_SCHEMA,
} from '../src/schemas.js';
import { readTaskTelemetry } from '../src/task.js';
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
      expect.arrayContaining([
        '-p',
        '--mode',
        'plan',
        '--output-format',
        'stream-json',
        '--model',
        'neon',
        '--disable-slash-commands',
      ]),
    );
    expect(agyLog.args).not.toContain('--print-timeout');
    expect((agyLog.args as string[]).some((a) => a.includes('do not run any shell commands'))).toBe(
      true,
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

    // Verify `agy` stream-json NDJSON, error-envelope, denied_actions, and empty-envelope edge cases across adapters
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
      unwrapAgyOutput(
        JSON.stringify({
          status: 'SUCCESS',
          response: '',
          structured_output: null,
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        }),
        '',
        0,
      ),
    ).toThrow(/\[agy:DENIED\].*command:Bash/);
    const partialDenied = unwrapAgyOutput(
      JSON.stringify({
        status: 'SUCCESS',
        response: '{"verdict":"approve","summary":"ok","findings":[]}',
        denied_hints: ['command(git status) denied'],
      }),
      '',
      0,
    );
    expect(partialDenied.metadata?.deniedActions).toEqual(['command(git status) denied']);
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

  it('passes verified agy runtime flags (--agent auto-detect, --effort, --json-schema with cleanup, --add-dir), prefers structured_output, and surfaces deniedActions + timeout stream diagnostics', async () => {
    const fakeHome = path.join(tmpRoot, 'agy-fake-home');
    const externalRepo = path.join(tmpRoot, 'linked-fe-repo');
    createCleanGitRepo(externalRepo, { 'package.json': '{"name":"fe"}' });

    const workspace = {
      mode: 'linked' as const,
      rootDir: repoDir,
      devFlowDir: path.join(repoDir, '.dev-flow'),
      repos: [
        { name: 'backend', path: repoDir, role: 'backend' as const, stack: 'python' as const },
        { name: 'linked-fe', path: externalRepo, role: 'frontend' as const, stack: 'vue' as const },
      ],
    };

    // 1. Without council-reviewer.md installed, `--agent` is omitted; with it installed, auto-detected!
    const planWithoutAgent = agyAdapter.buildInvocation(
      { adapter: 'agy', model: 'neon', effort: 'high' },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, workspace, timeoutMs: 120_000, jsonSchemaFilePath: '/tmp/s.json', userHome: fakeHome },
    );
    expect(planWithoutAgent.args).not.toContain('--agent');
    expect(planWithoutAgent.args).not.toContain('--print-timeout');
    expect(planWithoutAgent.args).toEqual(
      expect.arrayContaining([
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--effort',
        'high',
        '--json-schema',
        '/tmp/s.json',
        '--add-dir',
        path.resolve(externalRepo),
      ]),
    );
    // Same-dir repoDir should NOT be duplicated in `--add-dir`
    expect(planWithoutAgent.args.filter((a) => a === '--add-dir')).toHaveLength(1);

    // Legacy `~/.gemini/antigravity/agents/council-reviewer.md` is NOT scanned by `agy` CLI -> MUST NOT false-positive `--agent`
    const legacyAgentsDir = path.join(fakeHome, '.gemini', 'antigravity', 'agents');
    fs.mkdirSync(legacyAgentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyAgentsDir, 'council-reviewer.md'),
      '---\nname: council-reviewer\n---\n',
      'utf8',
    );
    const planWithOnlyLegacyAgent = agyAdapter.buildInvocation(
      { adapter: 'agy', model: 'neon' },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, workspace, userHome: fakeHome },
    );
    expect(planWithOnlyLegacyAgent.args).not.toContain('--agent');

    // Install folder-style `~/.gemini/config/agents/council-reviewer/agent.md` -> auto-detected
    const globalAgentsDir = path.join(fakeHome, '.gemini', 'config', 'agents');
    const nestedAgentFile = path.join(globalAgentsDir, 'council-reviewer', 'agent.md');
    fs.mkdirSync(path.dirname(nestedAgentFile), { recursive: true });
    fs.writeFileSync(nestedAgentFile, '---\nname: council-reviewer\n---\n', 'utf8');
    const planWithFolderAgent = agyAdapter.buildInvocation(
      { adapter: 'agy', model: 'neon' },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, workspace, userHome: fakeHome },
    );
    expect(planWithFolderAgent.args).toEqual(expect.arrayContaining(['--agent', 'council-reviewer']));
    fs.rmSync(path.join(globalAgentsDir, 'council-reviewer'), { recursive: true, force: true });

    // Install flat `~/.gemini/config/agents/council-reviewer.md` -> auto-detected
    fs.mkdirSync(globalAgentsDir, { recursive: true });
    fs.writeFileSync(path.join(globalAgentsDir, 'council-reviewer.md'), '---\nname: council-reviewer\n---\n', 'utf8');

    const planWithAutoAgent = agyAdapter.buildInvocation(
      { adapter: 'agy', model: 'neon' },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, workspace, userHome: fakeHome },
    );
    expect(planWithAutoAgent.args).toEqual(expect.arrayContaining(['--agent', 'council-reviewer']));

    // `disableDefaultAgent: true` (used by `checklist --ai`) suppresses default `council-reviewer`
    // while still honoring an explicit `modelDef.agent` override
    const planDisableDefaultAgent = agyAdapter.buildInvocation(
      { adapter: 'agy', model: 'neon' },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, workspace, userHome: fakeHome, disableDefaultAgent: true },
    );
    expect(planDisableDefaultAgent.args).not.toContain('--agent');

    const planExplicitAgentWithDisableDefault = agyAdapter.buildInvocation(
      { adapter: 'agy', model: 'neon', agent: 'custom-helper' },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, workspace, userHome: fakeHome, disableDefaultAgent: true },
    );
    expect(planExplicitAgentWithDisableDefault.args).toEqual(
      expect.arrayContaining(['--agent', 'custom-helper']),
    );

    // Explicit `agent: false`, `disableSlashCommands: false`, `outputFormat: 'json'`, `useJsonSchema: false`
    const planOverrides = agyAdapter.buildInvocation(
      {
        adapter: 'agy',
        model: 'neon',
        agent: false,
        disableSlashCommands: false,
        outputFormat: 'json',
        useJsonSchema: false,
      },
      { promptFilePath: '/tmp/p.md', pointerPrompt: 'Read /tmp/p.md' },
      { cwd: repoDir, jsonSchemaFilePath: '/tmp/s.json', userHome: fakeHome },
    );
    expect(planOverrides.args).not.toContain('--agent');
    expect(planOverrides.args).not.toContain('--disable-slash-commands');
    expect(planOverrides.args).not.toContain('--json-schema');
    expect(planOverrides.args).toEqual(expect.arrayContaining(['--output-format', 'json']));

    // Verify `fatal_reason` is optional (not in `required`) in both Critic & Judge schemas
    expect(DESIGN_CRITIC_JSON_SCHEMA.required).not.toContain('fatal_reason');
    expect(DESIGN_JUDGE_JSON_SCHEMA.required).not.toContain('fatal_reason');

    // 2. `unwrapAgyOutput` prefers non-empty `structured_output` over `response`, ignores empty `{}` / `[]`,
    // rejects `TIMEOUT`, and fails fast on truncated NDJSON streams without terminal `result`
    const structuredRes = unwrapAgyOutput(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'prose wrapper that is not json',
          structured_output: { verdict: 'approve', summary: 'from schema', findings: [] },
          usage: { input_tokens: 1200, output_tokens: 300, total_tokens: 1500 },
          num_turns: 2,
          duration_seconds: 8.4,
        },
      }),
      '',
      0,
    );
    expect(JSON.parse(structuredRes.content).summary).toBe('from schema');
    expect(structuredRes.usage?.totalTokens).toBe(1500);
    expect(structuredRes.metadata?.numTurns).toBe(2);

    const emptyObjectStructuredRes = unwrapAgyOutput(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          structured_output: {},
          response: '{"verdict":"approve","summary":"fell through empty object","findings":[]}',
        },
      }),
      '',
      0,
    );
    expect(JSON.parse(emptyObjectStructuredRes.content).summary).toBe('fell through empty object');

    const emptyArrayStructuredRes = unwrapAgyOutput(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          structured_output: [],
          response: '{"verdict":"approve","summary":"fell through empty array","findings":[]}',
        },
      }),
      '',
      0,
    );
    expect(JSON.parse(emptyArrayStructuredRes.content).summary).toBe('fell through empty array');

    expect(() =>
      unwrapAgyOutput(
        JSON.stringify({
          event: 'result',
          result: { status: 'TIMEOUT', error: 'print-timeout exceeded' },
        }),
        '',
        1,
      ),
    ).toThrow(/\[agy:TIMEOUT\]/);

    // 3. `inspectAgyStreamProgress` & incremental `createAgyStreamProgressTracker` handle chunked NDJSON,
    // and `unwrapAgyOutput` rejects incomplete streams (even on exitCode 0) instead of returning partial text
    const partialStream = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-1' }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          turn: 3,
          text_delta: '{"verdict":"approve"',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      }),
    ].join('\n');
    expect(() => unwrapAgyOutput(partialStream, '', 0)).toThrow(
      /\[agy:INCOMPLETE_STREAM\].*events=2.*turns=3.*last=step_update.*denied=command:Bash/,
    );

    const progressSummary = inspectAgyStreamProgress(partialStream);
    expect(progressSummary.eventCount).toBe(2);
    expect(progressSummary.turnCount).toBe(3);
    expect(progressSummary.lastEvent).toBe('step_update');
    expect(progressSummary.deniedActions).toEqual(['command:Bash']);

    const tracker = createAgyStreamProgressTracker();
    const splitPoint = Math.floor(partialStream.length / 2);
    tracker.pushChunk(partialStream.slice(0, splitPoint));
    tracker.pushChunk(partialStream.slice(splitPoint));
    tracker.flush();
    expect(tracker.getSummary()).toEqual(progressSummary);

    // 4. End-to-end `invokeModel` creates & cleans up `--json-schema` temp file, propagates `[AGY_DENIED_ACTIONS]` warning,
    // and emits stream diagnostics on timeout
    const schemaSeenPathFile = path.join(tmpRoot, 'schema-seen.txt');
    installMockCliShim(
      mockBinDir,
      'agy',
      `
        import fs from 'node:fs';
        const args = process.argv.slice(2);
        const schemaIdx = args.indexOf('--json-schema');
        const schemaPath = schemaIdx >= 0 ? args[schemaIdx + 1] : '';
        if (schemaPath) {
          fs.writeFileSync(${JSON.stringify(schemaSeenPathFile)}, JSON.stringify({
            schemaPath,
            exists: fs.existsSync(schemaPath),
            parsed: JSON.parse(fs.readFileSync(schemaPath, 'utf8')),
          }), 'utf8');
        }
        if (process.env.MOCK_STREAM_TIMEOUT === '1') {
          process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'c-timeout' }) + '\\n');
          process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { turn: 2 } }) + '\\n');
          setTimeout(() => {}, 10000);
        } else {
          process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'c-ok' }) + '\\n');
          process.stdout.write(JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'c-ok',
              status: 'SUCCESS',
              structured_output: { verdict: 'approve', summary: 'clean', findings: [] },
              denied_hints: ['command(git log) denied'],
              num_turns: 2,
              usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
            },
          }) + '\\n');
        }
      `,
    );

    const config = createDefaultConfig();
    const env = { ...process.env, PATH: `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}` };

    const okRes = await invokeModel({
      modelId: 'agy-neon',
      prompt: 'Review this code',
      cwd: repoDir,
      workspace,
      config,
      env,
      userHome: fakeHome,
      jsonSchema: CODE_REVIEW_JSON_SCHEMA,
      maxRetries: 0,
    });
    expect(okRes.warnings.some((w) => w.includes('[AGY_DENIED_ACTIONS]') && w.includes('command(git log) denied'))).toBe(true);
    expect(okRes.usage?.totalTokens).toBe(140);
    expect(okRes.metadata?.numTurns).toBe(2);

    const schemaRecord = JSON.parse(fs.readFileSync(schemaSeenPathFile, 'utf8')) as {
      schemaPath: string;
      exists: boolean;
      parsed: { required?: string[] };
    };
    expect(schemaRecord.exists).toBe(true);
    expect(schemaRecord.parsed.required).toEqual(expect.arrayContaining(['verdict', 'summary', 'findings']));
    // Temp JSON schema file MUST be removed in `finally`
    expect(fs.existsSync(schemaRecord.schemaPath)).toBe(false);

    // Timeout case: stream diagnostics appended to error message
    await expect(
      invokeModel({
        modelId: 'agy-neon',
        prompt: 'Slow review',
        cwd: repoDir,
        workspace,
        config,
        env: { ...env, MOCK_STREAM_TIMEOUT: '1' },
        userHome: fakeHome,
        jsonSchema: DESIGN_JUDGE_JSON_SCHEMA,
        timeoutSec: 0.45,
        maxRetries: 0,
      }),
    ).rejects.toThrow(/stream diagnostics: events=2, turns=2, last=step_update/);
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

function captureCliStdout(fn: () => Promise<void>): Promise<{ stdout: string; error?: unknown }> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;

  return fn()
    .then(() => ({ stdout: chunks.join('') }))
    .catch((error: unknown) => ({ stdout: chunks.join(''), error }))
    .finally(() => {
      process.stdout.write = origWrite;
    });
}

describe('Milestone 4: 3-Repo (Vue + Python + Go) Core Workflow Commands End-to-End', () => {
  let originalCwd: string;
  let originalPath: string | undefined;
  let tmpRoot: string;
  let mockBinDir: string;
  let multiRoot: string;
  let feRepo: string;
  let beRepo: string;
  let goRepo: string;
  let councilHome: string;
  let invocationLogFile: string;

  function buildScenarioMockAgyScript(): string {
    return `
      import fs from 'node:fs';

      const args = process.argv.slice(2);
      const modelIdx = args.indexOf('--model');
      const model = modelIdx >= 0 ? (args[modelIdx + 1] ?? '') : '';
      const promptPath = process.env.DEV_COUNCIL_PROMPT_FILE;
      const promptText = promptPath && fs.existsSync(promptPath)
        ? fs.readFileSync(promptPath, 'utf8')
        : '';
      const scenario = process.env.MOCK_COUNCIL_SCENARIO || 'happy';
      const logFile = process.env.MOCK_COUNCIL_LOG;

      const isNeon = model.includes('neon');
      const isOpus = model.includes('opus');

      if (logFile) {
        fs.appendFileSync(
          logFile,
          JSON.stringify({
            scenario,
            model,
            isNeon,
            isOpus,
            childEnv: process.env.DEV_COUNCIL_CHILD,
            promptChars: promptText.length,
            hasDeltaMarker: promptText.includes('--role delta'),
            hasDeltaSectionNote: promptText.includes('改为实时强一致扣减'),
            hasDeltaDocInSpec: promptText.includes('04-design-delta.md'),
            hasEnvSecret: promptText.includes('DO_NOT_LEAK_SECRET'),
            hasUniqueCriticBody: promptText.includes('UNIQUE_CRITIC_BODY_SHOULD_NOT_ENTER_DELTA'),
          }) + '\\n',
          'utf8',
        );
      }

      const emitAgy = (payloadObj) => {
        const responseStr = typeof payloadObj === 'string'
          ? payloadObj
          : '\`\`\`json\\n' + JSON.stringify(payloadObj, null, 2) + '\\n\`\`\`';
        process.stdout.write(JSON.stringify({
          status: 'SUCCESS',
          response: responseStr,
          usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 },
        }) + '\\n');
      };

      // Checklist AI enrichment
      if (promptText.includes('Stage 8 可执行验证清单补全指令')) {
        emitAgy({
          checklist_markdown: '# Stage 8 AI 补全验证清单\\n\\n- 已基于三仓变更生成真实 curl 与只读 SQL\\n- \`curl -X POST http://localhost:8000/api/v1/billing/seats\`\\n- \`SELECT tenant_id, seat_quota FROM tenant_quotas WHERE tenant_id = \\'t1\\';\`\\n',
        });
        process.exit(0);
      }

      // Stage 2: fatal_contradiction circuit breaker scenario
      if (scenario === 'halt' && promptText.includes('Role: \`critic\`')) {
        emitAgy({
          verdict: 'halt',
          summary: '检测到不可调和的租户计费模式矛盾，提前熔断。',
          fatal_contradiction: true,
          fatal_reason: 'decisions.md 明确要求按席位硬拦截，但 01-design-v1.md 设计为后付费无限透支。',
          assumptions: [],
          findings: [
            {
              severity: 'P0',
              category: 'spec-alignment',
              title: '计费拦截策略与 decisions.md 直接冲突',
              repo: 'multi-repo',
              description: '继续推进 Opus 终审会导致整套计费架构返工。',
              suggestion: '先与用户确认硬拦截 vs 后付费透支。',
            },
          ],
        });
        process.exit(0);
      }

      // Stage 4: Delta incremental review
      if (promptText.includes('Role: \`delta\`')) {
        emitAgy({
          verdict: 'approve',
          summary: '30 秒增量复核通过：实时强一致扣减已同步覆盖 Go 事务锁与 Python 错误码映射。',
          fatal_contradiction: false,
          assumptions: [
            {
              id: 'A2',
              impact: 'local',
              question: '配额不足提示 Toast 停留时长',
              defaultChoice: '5 秒',
              rationale: '仅影响前端提示文案与时长',
            },
          ],
          findings: [
            {
              severity: 'P1',
              category: 'concurrency-idempotency',
              title: 'Go 实时扣减需为 tenant_quotas 加行级锁 SELECT ... FOR UPDATE',
              repo: 'go-billing',
              file: 'internal/ledger.go',
              description: '避免并发请求同时通过余额检查造成超发。',
              suggestion: '在事务内加行锁并校验 Idempotency-Key。',
            },
          ],
          final_design_markdown: '### 增量修订确认\\n已确认 Go 侧强一致行锁扣减与 Python 409 错误码契约对齐。',
        });
        process.exit(0);
      }

      // Stage 2: Critic normal review
      if (promptText.includes('Role: \`critic\`')) {
        emitAgy({
          verdict: 'revise',
          summary: isNeon
            ? 'Critic 发现跨仓字段命名风险并给出安全默认假设。'
            : 'Opus 并发审校补充了零停机迁移约束。',
          fatal_contradiction: false,
          assumptions: [
            {
              id: 'A1',
              impact: 'architectural',
              question: '超配额时同步强一致拦截还是异步队列补偿？',
              defaultChoice: '同步强一致拦截（Go 事务扣减）',
              rationale: '若改为异步队列，将改变表结构、Go RPC 契约与失败回滚语义',
            },
          ],
          findings: [
            {
              severity: 'P1',
              category: 'cross-repo-contract',
              title: 'Vue 与 Python/Go 统一使用 seat_quota 字段',
              repo: 'multi-repo',
              description: '避免前端 camelCase 与后端 snake_case 错位导致 422。',
              suggestion: '在 proto 与 OpenAPI 中锁定 snake_case 契约。',
            },
          ],
        });
        process.exit(0);
      }

      // Stage 4: Judge final convergence
      if (promptText.includes('Role: \`judge\`')) {
        emitAgy({
          verdict: 'approve',
          summary: '设计方案满足多租户隔离、零停机迁移与三仓契约要求，确认上方假设后可进入 Phase B。',
          fatal_contradiction: false,
          assumptions: [
            {
              id: 'A2',
              impact: 'local',
              question: '超限提示文案与 Toast 展示时长',
              defaultChoice: '标准提示文案 + 5 秒自动关闭',
              rationale: '仅影响 Vue 单处 UI 交互',
            },
            {
              id: 'A1',
              impact: 'architectural',
              question: '配额超限后是否允许软超发并异步补扣？',
              defaultChoice: '严格硬拦截（同步事务扣减）',
              rationale: '推翻此项需联动修改 Go 计费状态机、表结构及跨仓错误码',
            },
          ],
          findings: [],
          implementation_notes: [
            '严格按 DB Migration -> go-billing -> py-api -> web-console 顺序发布',
            '所有查询必须绑定鉴权上下文中的 tenant_id',
          ],
          final_design_markdown: '### 最终锁定跨仓契约\\n- POST /api/v1/billing/seats 请求体使用 \`seat_quota\` (int)',
        });
        process.exit(0);
      }

      // Stage 6: Code Review
      if (promptText.includes('Vue + Python + Go 多仓 SaaS 代码审计 Rubric')) {
        if (scenario === 'opus-fails' && isOpus) {
          process.stderr.write('Authentication failed: mock opus temporary outage\\n');
          process.exit(1);
        }

        if (isNeon) {
          emitAgy({
            verdict: 'request-changes',
            summary: 'Neon 发现跨仓契约冲突、缺少幂等键与前端双提交风险。',
            findings: [
              {
                severity: 'P1',
                category: 'tenant-isolation',
                title: 'billing 路由查询未强制绑定 tenant_id 过滤',
                repo: 'py-api',
                file: 'app/routers/billing.py',
                line: 14,
                description: '直接按 quota_id 查询存在跨租户越权风险。',
                suggestion: '在 WHERE 条件中追加 tenant_id = current_user.tenant_id。',
              },
              {
                severity: 'P2',
                category: 'logic-bug',
                title: 'SeatQuota.vue 缺少提交防抖与 loading 锁',
                repo: 'web-console',
                file: 'src/SeatQuota.vue',
                line: 6,
                description: '双击按钮可能触发并发重复请求。',
                suggestion: '提交期间禁用按钮并携带 Idempotency-Key。',
              },
              {
                severity: 'P0',
                category: 'cross-repo-contract',
                cross_repo_contract: true,
                title: 'Vue 传入 seatLimit 但 Python/Go 契约字段为 seat_quota',
                repo: 'web-console',
                file: 'src/SeatQuota.vue',
                line: 8,
                description: '跨仓字段名不一致将导致后端返回 422 Unprocessable Entity。',
                suggestion: '将前端 payload 字段统一为 seat_quota。',
              },
            ],
          });
          process.exit(0);
        }

        // Opus confirms Neon's P1 (upgrades to P0!) & P2 (upgrades to P1!) and adds its own P0
        emitAgy({
          verdict: 'request-changes',
          summary: 'Opus 确认了 Python 租户越权、Vue 防抖问题并补充 Go 账本锁检查。',
          findings: [
            {
              severity: 'P1',
              category: 'tenant-isolation',
              title: 'billing 路由查询未强制绑定 tenant_id 过滤导致越权',
              file: 'py-api/app/routers/billing.py',
              line: 15,
              description: '不同租户可枚举并读取他人席位配额。',
              suggestion: '强制使用 JWT 上下文的 tenant_id 过滤。',
            },
            {
              severity: 'P2',
              category: 'logic-bug',
              title: 'SeatQuota.vue 缺少提交防抖与 loading 锁',
              repo: 'web-console',
              file: 'src/SeatQuota.vue',
              line: 7,
              description: '快速连点会发起两次并发配额更新。',
              suggestion: '增加 submitting 状态锁。',
            },
            {
              severity: 'P0',
              category: 'concurrency-idempotency',
              title: 'Go ChargeSeats 扣减配额未在事务内校验幂等键',
              repo: 'go-billing',
              file: 'internal/ledger.go',
              line: 8,
              description: '网络重试会导致重复扣减。',
              suggestion: '使用 Idempotency-Key 唯一约束防重。',
            },
          ],
        });
        process.exit(0);
      }

      emitAgy({ verdict: 'approve', summary: 'default ok', findings: [] });
    `;
  }

  function create3RepoWorkspace(): void {
    multiRoot = path.join(tmpRoot, 'saas-workspace');
    feRepo = path.join(multiRoot, 'web-console');
    beRepo = path.join(multiRoot, 'py-api');
    goRepo = path.join(multiRoot, 'go-billing');

    createCleanGitRepo(feRepo, {
      'package.json': JSON.stringify({ name: 'web-console', dependencies: { vue: '^3.5.0' } }),
      'src/SeatQuota.vue': '<template><div>Seat Quota</div></template>\n<script setup lang="ts">\nexport const limit = 10;\n</script>\n',
    });
    createCleanGitRepo(beRepo, {
      'pyproject.toml': '[project]\nname = "py-api"\n',
      'app/routers/billing.py': 'def get_quota(tenant_id: str) -> dict:\n    return {"tenant_id": tenant_id, "seat_quota": 10}\n',
    });
    createCleanGitRepo(goRepo, {
      'go.mod': 'module example.com/gobilling\n\ngo 1.23\n',
      'internal/ledger.go': 'package internal\n\nfunc ChargeSeats(seats int) int {\n\treturn seats\n}\n',
      'proto/billing.proto': 'syntax = "proto3";\npackage billing;\nmessage QuotaReq { string tenant_id = 1; int32 seat_quota = 2; }\n',
    });
  }

  function applyValidMultiRepoChanges(): void {
    fs.writeFileSync(
      path.join(feRepo, 'src/SeatQuota.vue'),
      [
        '<template>',
        '  <section>',
        '    <button @click="submitQuota">Update Quota</button>',
        '  </section>',
        '</template>',
        '<script setup lang="ts">',
        'export function submitQuota(seatLimit: number): { seatLimit: number } {',
        '  return { seatLimit };',
        '}',
        '</script>',
        '',
      ].join('\n'),
      'utf8',
    );

    fs.mkdirSync(path.join(beRepo, 'alembic/versions'), { recursive: true });
    fs.writeFileSync(
      path.join(beRepo, 'alembic/versions/001_add_seat_quota.py'),
      'def upgrade() -> None:\n    # ALTER TABLE tenant_quotas ADD COLUMN seat_quota INT DEFAULT 10\n    pass\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(beRepo, 'app/routers/billing.py'),
      [
        'def get_quota(quota_id: str) -> dict:',
        '    # Missing tenant_id check intentionally for review detection',
        '    return {"quota_id": quota_id, "seat_quota": 20}',
        '',
      ].join('\n'),
      'utf8',
    );
    // Secret file must be strictly excluded from Context Pack & never reach models
    fs.writeFileSync(path.join(beRepo, '.env'), 'STRIPE_SECRET=DO_NOT_LEAK_SECRET\n', 'utf8');

    fs.writeFileSync(
      path.join(goRepo, 'internal/ledger.go'),
      [
        'package internal',
        '',
        'func ChargeSeats(tenantID string, seatQuota int) int {',
        '\tif tenantID == "" {',
        '\t\treturn 0',
        '\t}',
        '\treturn seatQuota',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(goRepo, 'proto/billing.proto'),
      'syntax = "proto3";\npackage billing;\nmessage QuotaReq { string tenant_id = 1; int32 seat_quota = 2; string idempotency_key = 3; }\n',
      'utf8',
    );
  }

  beforeEach(() => {
    originalCwd = process.cwd();
    originalPath = process.env.PATH;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-m4-'));
    mockBinDir = path.join(tmpRoot, 'mock-bin');
    councilHome = path.join(tmpRoot, '.dev-council');
    invocationLogFile = path.join(tmpRoot, 'mock-invocations.jsonl');

    create3RepoWorkspace();
    installMockCliShim(mockBinDir, 'agy', buildScenarioMockAgyScript());

    process.env.DEV_COUNCIL_HOME = councilHome;
    process.env.PATH = `${mockBinDir}${path.delimiter}${originalPath ?? ''}`;
    process.env.MOCK_COUNCIL_LOG = invocationLogFile;
    process.env.MOCK_COUNCIL_SCENARIO = 'happy';
    process.chdir(multiRoot);
  });

  afterEach(() => {
    cleanupAllChildProcesses('SIGKILL');
    process.chdir(originalCwd);
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    delete process.env.DEV_COUNCIL_HOME;
    delete process.env.MOCK_COUNCIL_LOG;
    delete process.env.MOCK_COUNCIL_SCENARIO;
    delete process.env[DEV_COUNCIL_CHILD_ENV];
    process.exitCode = 0;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('runs full 3-repo happy-path lifecycle (start -> critic -> judge -> review-code -> offline & AI checklist -> status) with clean git status', async () => {
    // 1. council start
    const startRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'start',
        'billing-seats',
        '--title',
        '多租户席位配额',
        '--description',
        '实现 Vue + Python + Go 三仓席位配额管控',
        '--decisions',
        '- 决策 1：采用同步硬拦截，禁止透支席位',
        '--json',
      ]),
    );
    expect(startRes.error).toBeUndefined();
    const startJson = JSON.parse(startRes.stdout) as {
      task: { id: string; stage: string; repos: unknown[] };
      designCreated: boolean;
      decisionsPath: string;
    };
    expect(startJson.task.id).toBe('billing-seats');
    expect(startJson.task.stage).toBe('design-v1');
    expect(startJson.task.repos).toHaveLength(3);
    expect(startJson.designCreated).toBe(true);
    expect(fs.existsSync(startJson.decisionsPath)).toBe(true);

    // All 3 repos must remain 100% git-clean (.dev-flow excluded via .git/info/exclude)
    expect(runGit(feRepo, ['status', '--porcelain'])).toBe('');
    expect(runGit(beRepo, ['status', '--porcelain'])).toBe('');
    expect(runGit(goRepo, ['status', '--porcelain'])).toBe('');

    // 2. council review-design --role critic
    const criticRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'billing-seats', '--role', 'critic', '--json']),
    );
    expect(criticRes.error).toBeUndefined();
    const criticJson = JSON.parse(criticRes.stdout) as {
      stage: string;
      halted: boolean;
      outputPath: string;
    };
    expect(criticJson.stage).toBe('design-critic');
    expect(criticJson.halted).toBe(false);
    expect(fs.existsSync(criticJson.outputPath)).toBe(true);

    // 3. council review-design --role judge (pins [架构联动] + --role delta command above [局部改动])
    const judgeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'billing-seats', '--role', 'judge', '--json']),
    );
    expect(judgeRes.error).toBeUndefined();
    const judgeJson = JSON.parse(judgeRes.stdout) as {
      stage: string;
      halted: boolean;
      outputPath: string;
      architecturalAssumptionsCount: number;
      localAssumptionsCount: number;
    };
    expect(judgeJson.stage).toBe('design-final');
    expect(judgeJson.halted).toBe(false);
    expect(judgeJson.architecturalAssumptionsCount).toBe(1);
    expect(judgeJson.localAssumptionsCount).toBe(1);

    const finalDesignMd = fs.readFileSync(judgeJson.outputPath, 'utf8');
    const archHeadingIdx = finalDesignMd.indexOf('### `[架构联动]`');
    const deltaHintIdx = finalDesignMd.indexOf('council review-design billing-seats --role delta');
    const localHeadingIdx = finalDesignMd.indexOf('### `[局部改动]`');
    expect(archHeadingIdx).toBeGreaterThan(-1);
    expect(deltaHintIdx).toBeGreaterThan(archHeadingIdx);
    expect(localHeadingIdx).toBeGreaterThan(deltaHintIdx);
    expect(finalDesignMd).toContain('/saas-flow impl billing-seats');

    // 4. Phase B changes across Vue + Python + Go (+ .env secret which must be hard-excluded)
    applyValidMultiRepoChanges();

    // 5. council review-code (fast gates -> Smart Context Pack -> dual-model parallel consensus)
    const codeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'billing-seats', '--json']),
    );
    expect(codeRes.error).toBeUndefined();
    const codeJson = JSON.parse(codeRes.stdout) as {
      outputPath: string;
      cacheDir: string;
      gates: { passed: boolean };
      contextStats: { excludedSensitive: number; highRiskFiles: number };
      review: {
        models: string[];
        stats: { crossRepoP0: number; consensusUpgraded: number };
        findings: Array<{
          severity: string;
          originalSeverity?: string;
          isCrossRepoContract: boolean;
          consensusUpgraded: boolean;
        }>;
      };
    };
    expect(codeJson.gates.passed).toBe(true);
    expect(codeJson.contextStats.excludedSensitive).toBe(1);
    expect(codeJson.contextStats.highRiskFiles).toBeGreaterThanOrEqual(2);
    expect(codeJson.review.models).toEqual(['agy-neon', 'agy-opus']);
    expect(codeJson.review.stats.crossRepoP0).toBe(1);
    expect(codeJson.review.stats.consensusUpgraded).toBe(2);
    // [P0 跨仓契约冲突] MUST be index 0
    expect(codeJson.review.findings[0]!.isCrossRepoContract).toBe(true);
    expect(codeJson.review.findings[0]!.severity).toBe('P0');
    // Both model caches written under .dev-flow/billing-seats/.code-review-runs/
    expect(fs.existsSync(path.join(codeJson.cacheDir, 'agy-neon.json'))).toBe(true);
    expect(fs.existsSync(path.join(codeJson.cacheDir, 'agy-opus.json'))).toBe(true);

    const codeReviewMd = fs.readFileSync(codeJson.outputPath, 'utf8');
    expect(codeReviewMd).toContain('## 🚨 绝对置顶：[P0 跨仓契约冲突]');
    expect(codeReviewMd).toContain('共识升级 P1→P0 (2 模型)');
    expect(codeReviewMd).toContain('共识升级 P2→P1 (2 模型)');

    // Verify `.env` secret NEVER leaked into any mock CLI prompt
    const logLinesBeforeChecklist = fs
      .readFileSync(invocationLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { hasEnvSecret: boolean; childEnv: string });
    expect(logLinesBeforeChecklist.every((r) => r.hasEnvSecret === false)).toBe(true);
    expect(logLinesBeforeChecklist.every((r) => r.childEnv === '1')).toBe(true);

    // 6. council checklist (default offline skeleton: 0 additional model invocations!)
    const callsBeforeOfflineChecklist = logLinesBeforeChecklist.length;
    const offlineChecklistRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'checklist', 'billing-seats', '--json']),
    );
    expect(offlineChecklistRes.error).toBeUndefined();
    const offlineChecklistJson = JSON.parse(offlineChecklistRes.stdout) as {
      mode: string;
      stage: string;
      outputPath: string;
      deployOrder: string[];
      highRiskFiles: Array<{ path: string }>;
    };
    expect(offlineChecklistJson.mode).toBe('offline');
    expect(offlineChecklistJson.stage).toBe('verified');
    expect(offlineChecklistJson.deployOrder.join(' -> ')).toMatch(/数据库迁移.*Go.*Python.*Vue/);
    expect(offlineChecklistJson.highRiskFiles.length).toBeGreaterThanOrEqual(2);
    const callsAfterOfflineChecklist = fs
      .readFileSync(invocationLogFile, 'utf8')
      .trim()
      .split('\n').length;
    expect(callsAfterOfflineChecklist).toBe(callsBeforeOfflineChecklist);

    // 7. council checklist --ai --model agy-neon
    const aiChecklistRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'checklist',
        'billing-seats',
        '--ai',
        '--model',
        'agy-neon',
        '--json',
      ]),
    );
    expect(aiChecklistRes.error).toBeUndefined();
    const aiChecklistJson = JSON.parse(aiChecklistRes.stdout) as {
      mode: string;
      modelId: string;
      outputPath: string;
    };
    expect(aiChecklistJson.mode).toBe('ai');
    expect(aiChecklistJson.modelId).toBe('agy-neon');
    expect(fs.readFileSync(aiChecklistJson.outputPath, 'utf8')).toContain('AI 补全验证清单');

    // 8. council status (list + single task)
    const statusListRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'status', '--json']),
    );
    expect(statusListRes.error).toBeUndefined();
    const statusList = JSON.parse(statusListRes.stdout) as { tasks: Array<{ id: string }> };
    expect(statusList.tasks.map((t) => t.id)).toContain('billing-seats');

    const statusOneRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'status', 'billing-seats', '--json']),
    );
    expect(statusOneRes.error).toBeUndefined();
    const statusOne = JSON.parse(statusOneRes.stdout) as {
      stage: string;
      halted: boolean;
      artifactsPresentCount: number;
      cachedCodeReviewModels: string[];
      architecturalAssumptionsCount: number;
    };
    expect(statusOne.stage).toBe('verified');
    expect(statusOne.halted).toBe(false);
    expect(statusOne.artifactsPresentCount).toBeGreaterThanOrEqual(5);
    expect(statusOne.cachedCodeReviewModels).toEqual(['agy-neon', 'agy-opus']);
    expect(statusOne.architecturalAssumptionsCount).toBe(1);

    // No `.dev-flow` pollution in any repo's git status
    for (const repo of [feRepo, beRepo, goRepo]) {
      expect(runGit(repo, ['status', '--porcelain'])).not.toContain('.dev-flow');
    }
  });

  it('halts on Stage 2 fatal_contradiction (exit 0 default, halted: true, --fail-on-halt exit 2, blocks judge until critic clears)', async () => {
    await captureCliStdout(() => runCli(['node', 'council', 'start', 'halt-flow', '--json']));

    process.env.MOCK_COUNCIL_SCENARIO = 'halt';

    // Default exit 0 with explicit `halted: true` and `stage: "design-halt"`
    const haltRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'halt-flow', '--role', 'critic', '--json']),
    );
    expect(haltRes.error).toBeUndefined();
    const haltJson = JSON.parse(haltRes.stdout) as {
      stage: string;
      halted: boolean;
      fatalContradiction: boolean;
      fatalReason: string;
      outputPath: string;
    };
    expect(haltJson.stage).toBe('design-halt');
    expect(haltJson.halted).toBe(true);
    expect(haltJson.fatalContradiction).toBe(true);
    expect(haltJson.fatalReason).toContain('后付费无限透支');
    expect(fs.readFileSync(haltJson.outputPath, 'utf8')).toContain('DESIGN HALT');

    // `--fail-on-halt` emits JSON `halted: true` AND exits non-zero (exitCode = 2)
    const failOnHaltRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'review-design',
        'halt-flow',
        '--role',
        'critic',
        '--fail-on-halt',
        '--json',
      ]),
    );
    expect(failOnHaltRes.error).toBeInstanceOf(Error);
    expect((failOnHaltRes.error as { exitCode?: number }).exitCode).toBe(2);
    expect(JSON.parse(failOnHaltRes.stdout).halted).toBe(true);

    // Direct `judge` is BLOCKED by default while halted (zero Opus calls!)
    const callsBeforeBlockedJudge = fs.readFileSync(invocationLogFile, 'utf8').trim().split('\n').length;
    const blockedJudgeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'halt-flow', '--role', 'judge']),
    );
    expect(blockedJudgeRes.error).toBeInstanceOf(Error);
    expect((blockedJudgeRes.error as Error).message).toMatch(/design-halt|fatal_contradiction/);
    const callsAfterBlockedJudge = fs.readFileSync(invocationLogFile, 'utf8').trim().split('\n').length;
    expect(callsAfterBlockedJudge).toBe(callsBeforeBlockedJudge);

    // `council status halt-flow --json` reports halt state accurately
    const statusHalted = await captureCliStdout(() =>
      runCli(['node', 'council', 'status', 'halt-flow', '--json']),
    );
    const parsedStatus = JSON.parse(statusHalted.stdout) as { halted: boolean; stage: string };
    expect(parsedStatus.halted).toBe(true);
    expect(parsedStatus.stage).toBe('design-halt');

    // Resolve contradiction and re-run critic -> clears halt and unlocks judge
    process.env.MOCK_COUNCIL_SCENARIO = 'happy';
    const clearedCriticRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'halt-flow', '--role', 'critic', '--json']),
    );
    expect(clearedCriticRes.error).toBeUndefined();
    expect(JSON.parse(clearedCriticRes.stdout).halted).toBe(false);
    expect(JSON.parse(clearedCriticRes.stdout).stage).toBe('design-critic');

    const unlockedJudgeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'halt-flow', '--role', 'judge', '--json']),
    );
    expect(unlockedJudgeRes.error).toBeUndefined();
    expect(JSON.parse(unlockedJudgeRes.stdout).stage).toBe('design-final');
  });

  it('supports [架构联动] --role delta incremental re-review and --parallel design review', async () => {
    await captureCliStdout(() => runCli(['node', 'council', 'start', 'delta-flow', '--json']));

    // Run parallel design critic (runs agy-neon + agy-opus concurrently)
    const parallelCriticRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'review-design',
        'delta-flow',
        '--role',
        'critic',
        '--parallel',
        '--json',
      ]),
    );
    expect(parallelCriticRes.error).toBeUndefined();
    const parallelJson = JSON.parse(parallelCriticRes.stdout) as { models: string[]; stage: string };
    expect(parallelJson.models).toEqual(['agy-neon', 'agy-opus']);
    expect(parallelJson.stage).toBe('design-critic');

    // Run judge to produce 04-design-final.md with top-pinned [架构联动] assumption
    const judgeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'delta-flow', '--role', 'judge', '--json']),
    );
    expect(judgeRes.error).toBeUndefined();

    // User overrides [架构联动] assumption -> execute 30s incremental `--role delta`
    const deltaRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'review-design',
        'delta-flow',
        '--role',
        'delta',
        '--section',
        '用户推翻 A1 改为实时强一致扣减',
        '--json',
      ]),
    );
    expect(deltaRes.error).toBeUndefined();
    const deltaJson = JSON.parse(deltaRes.stdout) as {
      stage: string;
      outputPath: string;
      findings: Array<{ title: string }>;
    };
    expect(deltaJson.stage).toBe('design-delta');
    expect(path.basename(deltaJson.outputPath)).toBe('04-design-delta.md');
    expect(deltaJson.findings[0]!.title).toContain('SELECT ... FOR UPDATE');
    expect(fs.readFileSync(deltaJson.outputPath, 'utf8')).toContain('增量修订确认');

    // Confirm delta prompt passed both delta marker and user's `--section` note to Opus
    const logs = fs
      .readFileSync(invocationLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { isOpus: boolean; hasDeltaMarker: boolean; hasDeltaSectionNote: boolean });
    const lastLog = logs[logs.length - 1]!;
    expect(lastLog.isOpus).toBe(true);
    expect(lastLog.hasDeltaMarker).toBe(true);
    expect(lastLog.hasDeltaSectionNote).toBe(true);

    // Downstream Stage 6 `review-code` MUST load `04-design-delta.md` so reviewers align with overridden assumption!
    applyValidMultiRepoChanges();
    const codeAfterDeltaRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'delta-flow', '--only', 'agy-neon', '--json']),
    );
    expect(codeAfterDeltaRes.error).toBeUndefined();
    const logsAfterCode = fs
      .readFileSync(invocationLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { hasDeltaDocInSpec: boolean });
    expect(logsAfterCode[logsAfterCode.length - 1]!.hasDeltaDocInSpec).toBe(true);

    // Sensitive files passed to `--decisions-file` or `review-design --input` MUST be blocked
    const envPath = path.join(beRepo, '.env');
    const blockedStartSecret = await captureCliStdout(() =>
      runCli(['node', 'council', 'start', 'sec-block', '--decisions-file', envPath]),
    );
    expect(blockedStartSecret.error).toBeInstanceOf(Error);
    expect((blockedStartSecret.error as Error).message).toMatch(/sensitive file/);

    const blockedReviewSecret = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'delta-flow', '--input', envPath]),
    );
    expect(blockedReviewSecret.error).toBeInstanceOf(Error);
    expect((blockedReviewSecret.error as Error).message).toMatch(/sensitive file/);
  });

  it('blocks review-code on fast-gate failure by default, preserves healthy peer cache on single-model failure, auto-merges consensus on --only retry, and respects --no-merge-cache', async () => {
    await captureCliStdout(() => runCli(['node', 'council', 'start', 'cache-merge', '--json']));

    // 1. Introduce a broken Vue SFC -> fast-gates MUST block review-code before calling any model!
    fs.writeFileSync(
      path.join(feRepo, 'src/SeatQuota.vue'),
      '<template><div><span>Broken</template>\n',
      'utf8',
    );

    const blockedRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'cache-merge', '--json']),
    );
    expect(blockedRes.error).toBeInstanceOf(Error);
    expect((blockedRes.error as Error).message).toMatch(/Fast gates failed/);
    expect(JSON.parse(blockedRes.stdout).blockedByGates).toBe(true);
    expect(fs.existsSync(invocationLogFile)).toBe(false);

    // `--continue-on-gate-fail` bypasses gate blocking and invokes reviewers
    const continueRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'review-code',
        'cache-merge',
        '--continue-on-gate-fail',
        '--only',
        'agy-neon',
        '--no-merge-cache',
        '--json',
      ]),
    );
    expect(continueRes.error).toBeUndefined();
    expect(JSON.parse(continueRes.stdout).gates.passed).toBe(false);

    // 2. Apply valid 3-repo changes and simulate `agy-opus` failing while `agy-neon` succeeds
    applyValidMultiRepoChanges();
    process.env.MOCK_COUNCIL_SCENARIO = 'opus-fails';

    const partialRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'cache-merge', '--json']),
    );
    expect(partialRes.error).toBeUndefined();
    const partialJson = JSON.parse(partialRes.stdout) as {
      outputPath: string;
      cacheDir: string;
      modelsExecuted: string[];
      failedModels: Array<{ modelId: string; retryFlag: string }>;
      retryHints: string[];
      review: {
        models: string[];
        stats: { consensusUpgraded: number; crossRepoP0: number };
        findings: Array<{ severity: string; file?: string }>;
      };
    };

    expect(partialJson.modelsExecuted).toEqual(['agy-neon']);
    expect(partialJson.failedModels).toHaveLength(1);
    expect(partialJson.failedModels[0]!.modelId).toBe('agy-opus');
    expect(partialJson.failedModels[0]!.retryFlag).toBe('--only agy-opus');
    expect(partialJson.retryHints[0]).toContain('--only agy-opus');
    expect(partialJson.review.models).toEqual(['agy-neon']);
    expect(partialJson.review.stats.consensusUpgraded).toBe(0);
    // Healthy peer cached; failed model NOT cached
    expect(fs.existsSync(path.join(partialJson.cacheDir, 'agy-neon.json'))).toBe(true);
    expect(fs.existsSync(path.join(partialJson.cacheDir, 'agy-opus.json'))).toBe(false);

    // Plant an out-of-role stale cache file (`codex-gpt5.json`) -> `--only agy-opus` must NOT merge it!
    const neonCacheRaw = JSON.parse(
      fs.readFileSync(path.join(partialJson.cacheDir, 'agy-neon.json'), 'utf8'),
    ) as Record<string, unknown>;
    fs.writeFileSync(
      path.join(partialJson.cacheDir, 'codex-gpt5.json'),
      JSON.stringify({
        ...neonCacheRaw,
        modelId: 'codex-gpt5',
        parsed: {
          ...(neonCacheRaw.parsed as Record<string, unknown>),
          modelId: 'codex-gpt5',
        },
      }),
      'utf8',
    );

    // 3. `agy-opus` recovers -> run `--only agy-opus` -> executes ONLY Opus and merges ONLY configured peer `agy-neon`!
    process.env.MOCK_COUNCIL_SCENARIO = 'happy';
    const logsBeforeOnly = fs.readFileSync(invocationLogFile, 'utf8').trim().split('\n').length;

    const retryMergeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'cache-merge', '--only', 'agy-opus', '--json']),
    );
    expect(retryMergeRes.error).toBeUndefined();
    const retryMergeJson = JSON.parse(retryMergeRes.stdout) as {
      outputPath: string;
      modelsExecuted: string[];
      mergedFromCacheModels: string[];
      review: {
        models: string[];
        stats: { crossRepoP0: number; consensusUpgraded: number };
        findings: Array<{
          severity: string;
          originalSeverity?: string;
          isCrossRepoContract: boolean;
          consensusUpgraded: boolean;
          file?: string;
        }>;
      };
    };

    const logsAfterOnly = fs.readFileSync(invocationLogFile, 'utf8').trim().split('\n').length;
    expect(logsAfterOnly - logsBeforeOnly).toBe(1); // Only Opus was spawned!
    expect(retryMergeJson.modelsExecuted).toEqual(['agy-opus']);
    expect(retryMergeJson.mergedFromCacheModels).toEqual(['agy-neon']);
    expect(retryMergeJson.review.models).toEqual(['agy-neon', 'agy-opus']);
    expect(retryMergeJson.review.stats.crossRepoP0).toBe(1);
    expect(retryMergeJson.review.stats.consensusUpgraded).toBe(2);
    expect(retryMergeJson.review.findings[0]!.isCrossRepoContract).toBe(true);
    expect(retryMergeJson.review.findings[0]!.severity).toBe('P0');

    const billingFinding = retryMergeJson.review.findings.find((f) =>
      f.file?.includes('billing.py'),
    );
    expect(billingFinding!.severity).toBe('P0');
    expect(billingFinding!.originalSeverity).toBe('P1');
    expect(billingFinding!.consensusUpgraded).toBe(true);

    const mergedMd = fs.readFileSync(retryMergeJson.outputPath, 'utf8');
    expect(mergedMd).toContain('Peer Cache Merged');
    expect(mergedMd).toContain('`agy-neon`');
    expect(mergedMd).toContain('## 🚨 绝对置顶：[P0 跨仓契约冲突]');

    // 4. `--no-merge-cache` disables peer merging and outputs ONLY agy-opus findings
    const noMergeRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'review-code',
        'cache-merge',
        '--only',
        'agy-opus',
        '--no-merge-cache',
        '--json',
      ]),
    );
    expect(noMergeRes.error).toBeUndefined();
    const noMergeJson = JSON.parse(noMergeRes.stdout) as {
      mergedFromCacheModels: string[];
      review: { models: string[]; stats: { consensusUpgraded: number } };
    };
    expect(noMergeJson.mergedFromCacheModels).toEqual([]);
    expect(noMergeJson.review.models).toEqual(['agy-opus']);
    expect(noMergeJson.review.stats.consensusUpgraded).toBe(0);

    // 5. Full run prunes out-of-role stale cache files (`codex-gpt5.json`)
    await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'cache-merge', '--json']),
    );
    expect(fs.existsSync(path.join(partialJson.cacheDir, 'codex-gpt5.json'))).toBe(false);
    expect(fs.existsSync(path.join(partialJson.cacheDir, 'agy-neon.json'))).toBe(true);
    expect(fs.existsSync(path.join(partialJson.cacheDir, 'agy-opus.json'))).toBe(true);
  });

  it('persists .runs-telemetry.jsonl & enriched cache telemetry, auto-composes Judge baseline into 04-design-final.md, and surfaces stdout-only fast-gate diagnostics', async () => {
    const startRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'start', 'telemetry-check', '--title', 'Telemetry Check', '--json']),
    );
    const { taskDir, workspace } = JSON.parse(startRes.stdout) as {
      taskDir: string;
      workspace: { rootDir: string };
    };

    // Write a realistic 03-design-v2.md baseline larger than Judge's short summary
    const v2Baseline = [
      '# 03-design-v2 — Telemetry Baseline',
      '',
      '## 1. 表结构变更',
      'ALTER TABLE tenant_quotas ADD COLUMN active_limit INT NOT NULL DEFAULT 100;'.repeat(10),
      '',
      '## 2. 跨仓接口契约',
      '- POST /api/v1/quotas/check (active_limit)',
    ].join('\n');
    fs.writeFileSync(path.join(taskDir, '03-design-v2.md'), v2Baseline, 'utf8');

    // Run critic then judge -> judge auto-composes 03-design-v2.md verbatim + records telemetry
    await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'telemetry-check', '--role', 'critic', '--json']),
    );
    const judgeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-design', 'telemetry-check', '--role', 'judge', '--json']),
    );
    expect(judgeRes.error).toBeUndefined();
    const judgeJson = JSON.parse(judgeRes.stdout) as {
      outputPath: string;
      runMetrics: Array<{ modelId: string; durationMs: number; usage?: { totalTokens?: number } }>;
    };
    expect(judgeJson.runMetrics).toHaveLength(1);
    expect(judgeJson.runMetrics[0]?.modelId).toBe('agy-opus');
    expect(judgeJson.runMetrics[0]?.usage?.totalTokens).toBe(1000);

    const finalDesignContent = fs.readFileSync(judgeJson.outputPath, 'utf8');
    expect(finalDesignContent).toContain('## 定稿设计基线（来自 `03-design-v2.md`）');
    expect(finalDesignContent).toContain('ALTER TABLE tenant_quotas ADD COLUMN active_limit');

    // Apply valid changes and run review-code with opus failing -> both succeeded and failed runs recorded in telemetry
    applyValidMultiRepoChanges();
    process.env.MOCK_COUNCIL_SCENARIO = 'opus-fails';
    const partialCodeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'telemetry-check', '--json']),
    );
    expect(partialCodeRes.error).toBeUndefined();
    const partialCodeJson = JSON.parse(partialCodeRes.stdout) as { cacheDir: string };

    const cachedNeon = JSON.parse(
      fs.readFileSync(path.join(partialCodeJson.cacheDir, 'agy-neon.json'), 'utf8'),
    ) as { promptChars?: number; contextChars?: number; usage?: { totalTokens?: number } };
    expect(cachedNeon.promptChars).toBeGreaterThan(100);
    expect(cachedNeon.contextChars).toBeGreaterThan(50);
    expect(cachedNeon.usage?.totalTokens).toBe(1000);

    const telemetry = readTaskTelemetry(workspace.rootDir, 'telemetry-check');
    expect(telemetry.some((e) => e.command === 'review-design' && e.role === 'judge' && e.ok)).toBe(true);
    expect(
      telemetry.some(
        (e) =>
          e.command === 'review-code' &&
          e.modelId === 'agy-neon' &&
          e.ok &&
          e.usage?.totalTokens === 1000,
      ),
    ).toBe(true);
    expect(
      telemetry.some((e) => e.command === 'review-code' && e.modelId === 'agy-opus' && !e.ok),
    ).toBe(true);

    // Custom fast gate writing ONLY to stdout (like ruff check) must surface in human CLI output!
    fs.writeFileSync(
      path.join(beRepo, '.dev-council.yaml'),
      [
        'gates:',
        '  customGates:',
        '    - name: mock-stdout-lint',
        `      command: "${process.execPath.replaceAll('\\', '/')} -e \\"console.log('app/billing.py:18:1: F821 Undefined name stdout_only_err'); process.exit(1)\\""`,
      ].join('\n'),
      'utf8',
    );
    process.env.MOCK_COUNCIL_SCENARIO = 'happy';
    const stdoutGateRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'review-code', 'telemetry-check']),
    );
    expect(stdoutGateRes.error).toBeInstanceOf(Error);
    expect(stdoutGateRes.stdout).toContain('F821 Undefined name stdout_only_err');
  });

  it('P1: supports council project --exclude, design-aware cache fingerprinting, and clean delta fallback', async () => {
    // 1. Add a sibling historical copy repo with dirty changes and exclude it via `council project --exclude *-copy`
    const copyRepo = path.join(multiRoot, 'py-api-copy');
    createCleanGitRepo(copyRepo, {
      'pyproject.toml': '[project]\nname = "py-api-copy"\n',
      'app/old.py': 'x = 1\n',
    });
    fs.writeFileSync(path.join(copyRepo, 'app/old.py'), 'x = 2\n', 'utf8');

    const excludeRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'project', '--exclude', '*-copy', '--json']),
    );
    expect(excludeRes.error).toBeUndefined();
    const excludedProjectJson = JSON.parse(excludeRes.stdout) as {
      repos: Array<{ name: string }>;
      excludedRepos?: string[];
    };
    expect(excludedProjectJson.repos.map((r) => r.name)).not.toContain('py-api-copy');
    expect(excludedProjectJson.excludedRepos).toEqual(['py-api-copy']);

    // 2. Start a task and verify excluded `py-api-copy` is omitted from task repos and checklist output
    const p1Start = await captureCliStdout(() =>
      runCli(['node', 'council', 'start', 'scoped-task', '--json']),
    );
    expect(p1Start.error).toBeUndefined();
    const { taskDir: scopedTaskDir, task: p1Manifest } = JSON.parse(p1Start.stdout) as {
      taskDir: string;
      task: { repos: Array<{ name: string }> };
    };
    expect(p1Manifest.repos.map((r) => r.name)).not.toContain('py-api-copy');

    applyValidMultiRepoChanges();
    const checklistRes = await captureCliStdout(() =>
      runCli(['node', 'council', 'checklist', 'scoped-task', '--json']),
    );
    expect(checklistRes.error).toBeUndefined();
    const checklistJson = JSON.parse(checklistRes.stdout) as { outputPath: string };
    const checklistMd = fs.readFileSync(checklistJson.outputPath, 'utf8');
    expect(checklistMd).toContain('py-api');
    expect(checklistMd).not.toContain('py-api-copy');

    // 4. `computeContextFingerprint` changes when design spec, decisions, or budget change
    const { computeContextFingerprint } = await import('../src/commands/review-code.js');
    const dummyPack = {
      workspaceMode: 'single' as const,
      workspaceRoot: multiRoot,
      generatedAt: new Date().toISOString(),
      warnings: [],
      files: [],
      excluded: [],
      stats: {
        totalReposScanned: 1,
        includedFiles: 0,
        highRiskFiles: 0,
        generatedSummaries: 0,
        excludedFiles: 0,
        excludedSensitive: 0,
        excludedLockfiles: 0,
        excludedBuildCache: 0,
        redactedSecrets: 0,
        totalChars: 0,
        budgetChars: 120000,
        truncated: false,
      },
      markdown: '',
    };
    const fp1 = computeContextFingerprint(dummyPack, { designMarkdown: 'v1', decisionsMarkdown: 'd1', budgetChars: 120000 });
    const fp2 = computeContextFingerprint(dummyPack, { designMarkdown: 'v2', decisionsMarkdown: 'd1', budgetChars: 120000 });
    const fp3 = computeContextFingerprint(dummyPack, { designMarkdown: 'v1', decisionsMarkdown: 'd2', budgetChars: 120000 });
    const fp4 = computeContextFingerprint(dummyPack, { designMarkdown: 'v1', decisionsMarkdown: 'd1', budgetChars: 60000 });
    expect(new Set([fp1, fp2, fp3, fp4]).size).toBe(4);

    // 5. `--role delta` skips `[JSON_PARSE_FALLBACK]`-corrupted `04-design-final.md` in favor of clean `03-design-v2.md`
    // AND omits full `02-design-critic.md` from delta prompt
    fs.writeFileSync(
      path.join(scopedTaskDir, '02-design-critic.md'),
      '# Critic Report\nUNIQUE_CRITIC_BODY_SHOULD_NOT_ENTER_DELTA\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(scopedTaskDir, '03-design-v2.md'),
      '# Clean v2 Baseline\nCLEAN_V2_FOR_DELTA\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(scopedTaskDir, '04-design-final.md'),
      '# Final\n[JSON_PARSE_FALLBACK]\n## 原始模型输出（JSON 解析降级保留）\n{corrupted\n',
      'utf8',
    );

    const deltaRes = await captureCliStdout(() =>
      runCli([
        'node',
        'council',
        'review-design',
        'scoped-task',
        '--role',
        'delta',
        '--section',
        '改为实时强一致扣减',
        '--json',
      ]),
    );
    expect(deltaRes.error).toBeUndefined();
    const deltaJson = JSON.parse(deltaRes.stdout) as {
      inputFilename: string;
      warnings: string[];
    };
    expect(deltaJson.inputFilename).toBe('03-design-v2.md');
    expect(deltaJson.warnings.some((w) => w.includes('[SKIPPED_CORRUPTED_FINAL]'))).toBe(true);
    const deltaLogs = fs
      .readFileSync(invocationLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { hasUniqueCriticBody?: boolean });
    expect(deltaLogs[deltaLogs.length - 1]?.hasUniqueCriticBody).toBe(false);
  });
});


