import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  initConfig,
  listModelsView,
  loadConfig,
  switchRoleModel,
} from '../src/config.js';
import { runCli } from '../src/index.js';
import { getConfigFilePath } from '../src/paths.js';

function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;

  return fn()
    .finally(() => {
      process.stdout.write = origWrite;
    })
    .then(() => chunks.join(''));
}

describe('Milestone 1: Global Config Presets & Hot Model Switching', () => {
  let tmpRoot: string;
  let councilHome: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-cfg-'));
    councilHome = path.join(tmpRoot, '.dev-council');
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.DEV_COUNCIL_HOME;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('initializes ~/.dev-council/config.yaml with agy, cursor, codex, claude, and api presets', () => {
    const res = initConfig({ homeDir: councilHome });
    expect(res.created).toBe(true);
    expect(fs.existsSync(res.configPath)).toBe(true);
    expect(fs.existsSync(res.promptsDir)).toBe(true);

    const adapters = new Set(Object.values(res.config.models).map((m) => m.adapter));
    expect(adapters.has('agy')).toBe(true);
    expect(adapters.has('cursor')).toBe(true);
    expect(adapters.has('codex')).toBe(true);
    expect(adapters.has('claude')).toBe(true);
    expect(adapters.has('api')).toBe(true);

    const entries = listModelsView(res.config);
    const activeEntries = entries.filter((e) => e.activeRoles.length > 0);
    expect(activeEntries.every((e) => e.billingMode === 'subscription-cli')).toBe(true);
  });

  it('gracefully ignores malformed or null entries in manually edited config.yaml', () => {
    fs.mkdirSync(councilHome, { recursive: true });
    fs.writeFileSync(
      getConfigFilePath(councilHome),
      [
        'roles: ["unexpected-array"]',
        'models:',
        '  agy-neon: null',
        '  broken-adapter:',
        '    adapter: unknown-cli',
        '    model: foo',
        '  my-custom:',
        '    adapter: custom-cli',
        '    command: my-llm',
        '    model: v1',
        'defaults:',
        '  maxRetries: -5',
      ].join('\n'),
      'utf8',
    );

    const loaded = loadConfig(councilHome);
    expect(loaded.roles.critic).toBe('agy-neon');
    expect(loaded.models['agy-neon']?.adapter).toBe('agy');
    expect(loaded.models['broken-adapter']).toBeUndefined();
    expect(loaded.models['my-custom']?.adapter).toBe('custom-cli');
    expect(loaded.defaults.maxRetries).toBe(2);
    expect(() => listModelsView(loaded)).not.toThrow();
  });

  it('hot-switches critic, judge, delta, and multi-model code_reviewers cleanly', () => {
    initConfig({ homeDir: councilHome });

    const criticSwitch = switchRoleModel('critic', 'cursor-sonnet', councilHome);
    expect(criticSwitch.previous).toBe('agy-neon');
    expect(criticSwitch.current).toBe('cursor-sonnet');

    const judgeSwitch = switchRoleModel('judge', 'claude-opus', councilHome);
    expect(judgeSwitch.current).toBe('claude-opus');
    expect(judgeSwitch.alsoUpdatedDelta).toBe(true);
    expect(loadConfig(councilHome).roles.delta).toBe('claude-opus');

    switchRoleModel('delta', 'cursor-opus', councilHome);
    const secondJudgeSwitch = switchRoleModel('judge', 'agy-opus', councilHome);
    expect(secondJudgeSwitch.alsoUpdatedDelta).toBe(false);
    expect(loadConfig(councilHome).roles.delta).toBe('cursor-opus');

    const codeSwitch = switchRoleModel('code', 'codex-gpt5, claude-sonnet, codex-gpt5', councilHome);
    expect(codeSwitch.role).toBe('code_reviewers');
    expect(codeSwitch.current).toEqual(['codex-gpt5', 'claude-sonnet']);

    const reInit = initConfig({ homeDir: councilHome, force: false });
    expect(reInit.created).toBe(false);
    expect(reInit.config.roles.critic).toBe('cursor-sonnet');

    expect(() => switchRoleModel('invalid-role', 'agy-neon', councilHome)).toThrow(/Unknown role/);
    expect(() => switchRoleModel('critic', 'non-existent-model', councilHome)).toThrow(
      /Unknown model/,
    );
    expect(() => switchRoleModel('critic', 'agy-neon,agy-opus', councilHome)).toThrow(
      /only accepts a single model/,
    );
  });

  it('executes CLI commands `init`, `model list`, `use`, `link`, `--unlink`, and `project` end-to-end', async () => {
    const webDir = path.join(tmpRoot, 'web');
    const apiDir = path.join(tmpRoot, 'api');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: webDir });
    fs.writeFileSync(
      path.join(webDir, 'package.json'),
      JSON.stringify({ name: 'web', dependencies: { vue: '^3.5.0' } }),
    );
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: apiDir });
    fs.writeFileSync(path.join(apiDir, 'pyproject.toml'), '[project]\nname = "api"\n');

    process.chdir(apiDir);

    const initOut = await captureStdout(() =>
      runCli(['node', 'council', 'init', '--json']),
    );
    const parsedInit = JSON.parse(initOut) as { created: boolean; workspace: { mode: string } };
    expect(parsedInit.created).toBe(true);
    expect(parsedInit.workspace.mode).toBe('single');

    const useOut = await captureStdout(() =>
      runCli(['node', 'council', 'use', 'critic', 'codex-gpt5', '--json']),
    );
    expect(JSON.parse(useOut).current).toBe('codex-gpt5');

    const modelListOut = await captureStdout(() =>
      runCli(['node', 'council', 'model', 'list', '--json']),
    );
    expect(JSON.parse(modelListOut).roles.critic).toBe('codex-gpt5');

    const linkOut = await captureStdout(() =>
      runCli(['node', 'council', 'link', webDir, '--json']),
    );
    const parsedLink = JSON.parse(linkOut) as { mode: string; repos: Array<{ role: string }> };
    expect(parsedLink.mode).toBe('linked');
    expect(parsedLink.repos.map((r) => r.role)).toEqual(['frontend', 'backend']);

    // Bare `--unlink` without path is rejected instead of clearing the whole group
    await expect(runCli(['node', 'council', 'link', '--unlink'])).rejects.toThrow(
      /--unlink.*requires at least one repository path/,
    );

    const projectOut = await captureStdout(() =>
      runCli(['node', 'council', 'project', '--json']),
    );
    expect(JSON.parse(projectOut).repos).toHaveLength(2);
  });
});
