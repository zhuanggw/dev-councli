import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { resolveExecutableOnPath, runDoctor } from '../src/commands/doctor.js';
import {
  buildCursorRuleMdc,
  MANAGED_BY_MARKER,
  runInstall,
} from '../src/commands/install.js';
import {
  initConfig,
  listModelsView,
  loadConfig,
  switchRoleModel,
} from '../src/config.js';
import { linkRepositories } from '../src/workspace.js';
import { runCli } from '../src/index.js';
import { getConfigFilePath } from '../src/paths.js';
import {
  loadBuiltinSkill,
  loadBuiltinTemplate,
  resolveBuiltinSkillsDir,
  resolveBuiltinTemplatesDir,
  SKILL_NAMES,
  TEMPLATE_NAMES,
} from '../src/prompts.js';
import { CliExitError, type DoctorReport, type InstallReport } from '../src/types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function parseMarkdownFrontmatter(markdown: string): Record<string, unknown> {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) {
    throw new Error('Missing YAML frontmatter block.');
  }
  return YAML.parse(match[1]) as Record<string, unknown>;
}

function installMockExecutable(binDir: string, name: string, bodyJs = ''): string {
  fs.mkdirSync(binDir, { recursive: true });
  const mjsPath = path.join(binDir, `${name}-impl.mjs`);
  fs.writeFileSync(
    mjsPath,
    bodyJs || 'process.stdout.write("mock-cli 1.0.0\\n");\n',
    'utf8',
  );

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${mjsPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }

  const shPath = path.join(binDir, name);
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${mjsPath}" "$@"\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

describe('Milestone 1: Global Config Presets & Hot Model Switching', () => {
  let tmpRoot: string;
  let councilHome: string;
  let originalCwd: string;
  let prevCouncilHome: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    prevCouncilHome = process.env.DEV_COUNCIL_HOME;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-cfg-'));
    councilHome = path.join(tmpRoot, '.dev-council');
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (prevCouncilHome === undefined) {
      delete process.env.DEV_COUNCIL_HOME;
    } else {
      process.env.DEV_COUNCIL_HOME = prevCouncilHome;
    }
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

describe('Milestone 5: Cross-Tool Skill Installer, dist/ Asset Resolution & Read-Only Doctor', () => {
  let tmpRoot: string;
  let fakeUserHome: string;
  let councilHome: string;
  let originalCwd: string;
  let prevCouncilHome: string | undefined;
  let prevCodexHome: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    prevCouncilHome = process.env.DEV_COUNCIL_HOME;
    prevCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-m5-'));
    fakeUserHome = path.join(tmpRoot, 'fake-user-home');
    councilHome = path.join(tmpRoot, 'isolated-council-home');
    fs.mkdirSync(fakeUserHome, { recursive: true });
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (prevCouncilHome === undefined) {
      delete process.env.DEV_COUNCIL_HOME;
    } else {
      process.env.DEV_COUNCIL_HOME = prevCouncilHome;
    }
    if (prevCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = prevCodexHome;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('validates built-in SKILL.md & council-reviewer.md frontmatter/contracts and resolves assets from both src/ and compiled dist/ independent of process.cwd()', () => {
    const emptyOutsideCwd = path.join(tmpRoot, 'unrelated-cwd');
    fs.mkdirSync(emptyOutsideCwd, { recursive: true });
    process.chdir(emptyOutsideCwd);

    // 1. Source (`src/prompts.ts`) resolution independent of `process.cwd()`
    const skillsDir = resolveBuiltinSkillsDir();
    const templatesDir = resolveBuiltinTemplatesDir();
    expect(path.basename(skillsDir)).toBe('skills');
    expect(path.basename(templatesDir)).toBe('templates');

    const skill = loadBuiltinSkill(SKILL_NAMES.saasFlow);
    const skillFm = parseMarkdownFrontmatter(skill.content);
    expect(skillFm.name).toBe('saas-flow');
    expect(typeof skillFm.description).toBe('string');
    expect((skillFm.description as string).length).toBeGreaterThan(10);
    expect(skill.content).toContain('/saas-flow impl <task>');
    expect(skill.content).toContain('decisions.md');
    expect(skill.content).toContain('fatal_contradiction');
    expect(skill.content).toContain('[架构联动]');
    expect(skill.content).toContain('[局部改动]');
    expect(skill.content).toContain('--role delta');
    expect(skill.content).toContain('council review-code');
    expect(skill.content).toContain('--only');
    expect(skill.content).toContain('council checklist');
    expect(skill.content).toContain('DEV_COUNCIL_CHILD=1');

    const reviewer = loadBuiltinTemplate(TEMPLATE_NAMES.councilReviewerAgent);
    const reviewerFm = parseMarkdownFrontmatter(reviewer.content);
    expect(reviewerFm.inheritMcp).toBe(false);
    expect(reviewer.content).toContain('DEV_COUNCIL_CHILD=1');
    expect(reviewer.content).toContain('JSON');

    // Reject path traversal attempts in loadBuiltinSkill
    expect(() => loadBuiltinSkill('../package.json')).toThrow(/traversal/);

    // 2. Compiled `dist/` resolution from unrelated `cwd` (compiles only when `dist/` is missing or stale, e.g. on fresh CI checkout)
    const distPromptsPath = path.join(REPO_ROOT, 'dist', 'prompts.js');
    const distCliPath = path.join(REPO_ROOT, 'dist', 'index.js');
    const srcNewestMtime = Math.max(
      fs.statSync(path.join(REPO_ROOT, 'src', 'prompts.ts')).mtimeMs,
      fs.statSync(path.join(REPO_ROOT, 'src', 'commands', 'install.ts')).mtimeMs,
      fs.statSync(path.join(REPO_ROOT, 'src', 'commands', 'doctor.ts')).mtimeMs,
    );
    const needsDistBuild =
      !fs.existsSync(distPromptsPath) ||
      !fs.existsSync(distCliPath) ||
      fs.statSync(distPromptsPath).mtimeMs < srcNewestMtime ||
      fs.statSync(distCliPath).mtimeMs < srcNewestMtime;

    if (needsDistBuild) {
      const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
      const tsconfigPath = path.join(REPO_ROOT, 'tsconfig.json');
      execFileSync(process.execPath, [tscBin, '-p', tsconfigPath], {
        cwd: REPO_ROOT,
        windowsHide: true,
      });
    }

    const distPromptsUrl = pathToFileURL(distPromptsPath).href;

    const probeJson = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(distPromptsUrl)});
         const s = m.loadBuiltinSkill();
         const r = m.loadBuiltinTemplate('agents/council-reviewer.md');
         process.stdout.write(JSON.stringify({
           skillsDir: m.resolveBuiltinSkillsDir(),
           templatesDir: m.resolveBuiltinTemplatesDir(),
           hasSkill: s.content.includes('name: saas-flow'),
           hasAgent: r.content.includes('inheritMcp: false'),
         }));`,
      ],
      {
        cwd: emptyOutsideCwd,
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    const parsedProbe = JSON.parse(probeJson) as {
      skillsDir: string;
      templatesDir: string;
      hasSkill: boolean;
      hasAgent: boolean;
    };
    expect(parsedProbe.skillsDir).toBe(skillsDir);
    expect(parsedProbe.templatesDir).toBe(templatesDir);
    expect(parsedProbe.hasSkill).toBe(true);
    expect(parsedProbe.hasAgent).toBe(true);

    // Also run compiled `dist/index.js install --dry-run --json` from `emptyOutsideCwd`
    const distDryHome = path.join(tmpRoot, 'dist-dry-home');
    const distInstallOut = execFileSync(
      process.execPath,
      [distCliPath, 'install', '--user-home', distDryHome, '--dry-run', '--json'],
      {
        cwd: emptyOutsideCwd,
        encoding: 'utf8',
        env: { ...process.env, DEV_COUNCIL_HOME: councilHome },
        windowsHide: true,
      },
    );
    const parsedDistInstall = JSON.parse(distInstallOut) as InstallReport;
    expect(parsedDistInstall.summary.total).toBe(7);
    expect(fs.existsSync(distDryHome)).toBe(false);
  });

  it('installs all 5 tools in global & workspace scopes (including CODEX_HOME & Cursor .mdc alwaysApply: false), enforces idempotency, and never pollutes os.homedir()', async () => {
    // Verify `--dry-run` creates ZERO files or directories (including not creating config.yaml)
    const dryOut = await captureStdout(() =>
      runCli([
        'node',
        'council',
        'install',
        '--scope',
        'global',
        '--user-home',
        fakeUserHome,
        '--dry-run',
        '--json',
      ]),
    );
    const dryReport = JSON.parse(dryOut) as InstallReport;
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.configInitialized).toBe(false);
    expect(dryReport.summary).toEqual({
      total: 7,
      created: 7,
      updated: 0,
      unchanged: 0,
      skipped: 0,
    });
    expect(fs.existsSync(path.join(fakeUserHome, '.gemini'))).toBe(false);
    expect(fs.existsSync(getConfigFilePath(councilHome))).toBe(false);

    // Run global install across all 5 tools with `DEV_COUNCIL_HOME` unset to prove `--user-home` alone isolates config.yaml away from real `os.homedir()`
    delete process.env.DEV_COUNCIL_HOME;
    const globalOut = await captureStdout(() =>
      runCli([
        'node',
        'council',
        'install',
        '--target',
        'all',
        '--scope',
        'global',
        '--user-home',
        fakeUserHome,
        '--json',
      ]),
    );
    const globalReport = JSON.parse(globalOut) as InstallReport;
    expect(globalReport.summary).toEqual({
      total: 7,
      created: 7,
      updated: 0,
      unchanged: 0,
      skipped: 0,
    });
    expect(globalReport.configInitialized).toBe(true);
    expect(globalReport.configCreated).toBe(true);
    expect(globalReport.configPath).toBe(path.join(fakeUserHome, '.dev-council', 'config.yaml'));
    expect(fs.existsSync(globalReport.configPath)).toBe(true);

    const expectedGlobalPaths = [
      path.join(fakeUserHome, '.gemini', 'antigravity', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(fakeUserHome, '.gemini', 'config', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(fakeUserHome, '.gemini', 'config', 'agents', 'council-reviewer.md'),
      path.join(fakeUserHome, '.dsh', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(fakeUserHome, '.cursor', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(fakeUserHome, '.codex', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(fakeUserHome, '.claude', 'skills', 'saas-flow', 'SKILL.md'),
    ];
    for (const p of expectedGlobalPaths) {
      expect(fs.existsSync(p)).toBe(true);
    }
    expect(
      fs.existsSync(path.join(fakeUserHome, '.gemini', 'antigravity', 'agents', 'council-reviewer.md')),
    ).toBe(false);

    // Re-running is strictly idempotent (`unchanged: 7`, `configCreated: false`)
    const secondGlobal = runInstall({
      targets: 'all',
      scope: 'global',
      userHome: fakeUserHome,
      env: {},
    });
    expect(secondGlobal.summary).toEqual({
      total: 7,
      created: 0,
      updated: 0,
      unchanged: 7,
      skipped: 0,
    });
    expect(secondGlobal.configCreated).toBe(false);

    // `CODEX_HOME` environment variable overrides `~/.codex` for global codex target
    const customCodexHome = path.join(tmpRoot, 'custom-codex-home');
    const codexCustomReport = runInstall({
      targets: 'codex',
      scope: 'global',
      userHome: fakeUserHome,
      councilHomeDir: councilHome,
      env: { CODEX_HOME: customCodexHome },
    });
    expect(codexCustomReport.items).toHaveLength(1);
    expect(codexCustomReport.items[0]?.path).toBe(
      path.join(customCodexHome, 'skills', 'saas-flow', 'SKILL.md'),
    );
    expect(fs.existsSync(path.join(customCodexHome, 'skills', 'saas-flow', 'SKILL.md'))).toBe(
      true,
    );

    // Workspace scope install across all 5 tools
    process.env.DEV_COUNCIL_HOME = councilHome;
    const wsRoot = path.join(tmpRoot, 'saas-workspace');
    fs.mkdirSync(wsRoot, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: wsRoot });

    const wsOut = await captureStdout(() =>
      runCli([
        'node',
        'council',
        'install',
        '--scope',
        'workspace',
        '--cwd',
        wsRoot,
        '--user-home',
        fakeUserHome,
        '--json',
      ]),
    );
    const wsReport = JSON.parse(wsOut) as InstallReport;
    expect(wsReport.summary.created).toBe(7);

    const realWsRoot = wsReport.workspaceRoot!;
    const expectedWorkspacePaths = [
      path.join(realWsRoot, '.agents', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(realWsRoot, '.agents', 'agents', 'council-reviewer.md'),
      path.join(realWsRoot, '.dsh', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(realWsRoot, '.cursor', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(realWsRoot, '.cursor', 'rules', 'saas-flow.mdc'),
      path.join(realWsRoot, '.codex', 'skills', 'saas-flow', 'SKILL.md'),
      path.join(realWsRoot, '.claude', 'skills', 'saas-flow', 'SKILL.md'),
    ];
    for (const p of expectedWorkspacePaths) {
      expect(fs.existsSync(p)).toBe(true);
    }

    const mdcContent = fs.readFileSync(
      path.join(realWsRoot, '.cursor', 'rules', 'saas-flow.mdc'),
      'utf8',
    );
    const mdcFm = parseMarkdownFrontmatter(mdcContent);
    expect(mdcFm.alwaysApply).toBe(false);
    expect(mdcContent).toContain('/saas-flow impl <task>');
  });

  it('protects unmanaged files, CLAUDE.md/AGENTS.md/settings.json, symlinks, and customized config.yaml roles while upgrading managed files cleanly', () => {
    initConfig({ homeDir: councilHome });
    switchRoleModel('critic', 'cursor-sonnet', councilHome);

    const wsRoot = path.join(tmpRoot, 'non-destructive-ws');
    fs.mkdirSync(wsRoot, { recursive: true });

    // Pre-existing user files that MUST NEVER be touched
    const claudeMdPath = path.join(wsRoot, 'CLAUDE.md');
    const agentsMdPath = path.join(wsRoot, 'AGENTS.md');
    const settingsJsonPath = path.join(wsRoot, '.claude', 'settings.json');
    const siblingSkillPath = path.join(wsRoot, '.claude', 'skills', 'my-own-skill', 'SKILL.md');
    fs.mkdirSync(path.dirname(siblingSkillPath), { recursive: true });
    fs.writeFileSync(claudeMdPath, '# Custom User CLAUDE.md\n', 'utf8');
    fs.writeFileSync(agentsMdPath, '# Custom User AGENTS.md\n', 'utf8');
    fs.writeFileSync(settingsJsonPath, '{"theme":"dark"}\n', 'utf8');
    fs.writeFileSync(siblingSkillPath, '---\nname: my-own-skill\n---\nKeep me!\n', 'utf8');

    // 1) Pre-existing UNMANAGED `saas-flow/SKILL.md` under `.claude` (no managed marker)
    const unmanagedClaudeSkill = path.join(wsRoot, '.claude', 'skills', 'saas-flow', 'SKILL.md');
    fs.mkdirSync(path.dirname(unmanagedClaudeSkill), { recursive: true });
    const handWrittenSkill = '---\nname: saas-flow\n---\nHand-written by user, do not clobber!\n';
    fs.writeFileSync(unmanagedClaudeSkill, handWrittenSkill, 'utf8');

    // 2) Pre-existing outdated MANAGE-BY-DEV-COUNCIL file under `.dsh` (should auto-upgrade without `--force`)
    const outdatedDshSkill = path.join(wsRoot, '.dsh', 'skills', 'saas-flow', 'SKILL.md');
    fs.mkdirSync(path.dirname(outdatedDshSkill), { recursive: true });
    fs.writeFileSync(
      outdatedDshSkill,
      `---\nname: saas-flow\n---\n\n${MANAGED_BY_MARKER}\n\nOld v0.0.1 skill content\n`,
      'utf8',
    );

    // 3) Pre-existing symlink at `.codex/skills/saas-flow/SKILL.md` pointing to `CLAUDE.md`
    const codexSkillSymlink = path.join(wsRoot, '.codex', 'skills', 'saas-flow', 'SKILL.md');
    fs.mkdirSync(path.dirname(codexSkillSymlink), { recursive: true });
    let createdSymlink = false;
    try {
      fs.symlinkSync(claudeMdPath, codexSkillSymlink);
      createdSymlink = true;
    } catch {
      // Windows environments without symlink privileges may disallow `symlinkSync`
      createdSymlink = false;
    }

    const firstRun = runInstall({
      targets: 'claude,dsh,codex',
      scope: 'workspace',
      cwd: wsRoot,
      userHome: fakeUserHome,
      councilHomeDir: councilHome,
      force: false,
    });

    const claudeItem = firstRun.items.find((i) => i.target === 'claude');
    const dshItem = firstRun.items.find((i) => i.target === 'dsh');
    expect(claudeItem?.action).toBe('skipped');
    expect(fs.readFileSync(unmanagedClaudeSkill, 'utf8')).toBe(handWrittenSkill);
    expect(dshItem?.action).toBe('updated');
    expect(fs.readFileSync(outdatedDshSkill, 'utf8')).toContain('/saas-flow impl <task>');

    if (createdSymlink) {
      const codexItem = firstRun.items.find((i) => i.target === 'codex');
      expect(codexItem?.action).toBe('skipped');
      expect(fs.readFileSync(claudeMdPath, 'utf8')).toBe('# Custom User CLAUDE.md\n');
    }

    // Re-run with `--force`: overwrites unmanaged file & replaces symlink WITHOUT modifying `CLAUDE.md` or wiping `config.yaml` role customization!
    const forcedRun = runInstall({
      targets: 'claude,dsh,codex',
      scope: 'workspace',
      cwd: wsRoot,
      userHome: fakeUserHome,
      councilHomeDir: councilHome,
      force: true,
    });
    expect(forcedRun.items.find((i) => i.target === 'claude')?.action).toBe('updated');
    expect(fs.readFileSync(unmanagedClaudeSkill, 'utf8')).toContain(MANAGED_BY_MARKER);

    // User's unrelated files and custom role bindings remain 100% intact
    expect(fs.readFileSync(claudeMdPath, 'utf8')).toBe('# Custom User CLAUDE.md\n');
    expect(fs.readFileSync(agentsMdPath, 'utf8')).toBe('# Custom User AGENTS.md\n');
    expect(fs.readFileSync(settingsJsonPath, 'utf8')).toBe('{"theme":"dark"}\n');
    expect(fs.readFileSync(siblingSkillPath, 'utf8')).toContain('Keep me!');
    expect(loadConfig(councilHome).roles.critic).toBe('cursor-sonnet');
  });

  it('resolves subscription CLI executables across Windows (.cmd/.exe/PATHEXT/Path) and POSIX (+x) without relying on `which`', () => {
    const winBinA = path.join(tmpRoot, 'win-bin-a');
    const winBinB = path.join(tmpRoot, 'win-bin-b');
    const unsafeCwd = path.join(tmpRoot, 'untrusted-repo-cwd');
    fs.mkdirSync(winBinA, { recursive: true });
    fs.mkdirSync(winBinB, { recursive: true });
    fs.mkdirSync(unsafeCwd, { recursive: true });

    const agyCmd = path.join(winBinA, 'agy.cmd');
    const agentExe = path.join(winBinB, 'agent.exe');
    const hijackerExe = path.join(unsafeCwd, 'codex.exe');
    fs.writeFileSync(agyCmd, '@echo off\r\n', 'utf8');
    fs.writeFileSync(agentExe, 'MZ', 'utf8');
    fs.writeFileSync(hijackerExe, 'MZ', 'utf8');

    const winEnv: NodeJS.ProcessEnv = {
      Path: `"${winBinA}";${winBinB}`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    };

    const agyRes = resolveExecutableOnPath('agy', {
      cwd: unsafeCwd,
      env: winEnv,
      platform: 'win32',
    });
    expect(agyRes.found).toBe(true);
    expect(agyRes.resolvedPath).toBe(path.join(winBinA, 'agy.cmd'));

    const agentRes = resolveExecutableOnPath('agent', {
      cwd: unsafeCwd,
      env: winEnv,
      platform: 'win32',
    });
    expect(agentRes.found).toBe(true);
    expect(agentRes.resolvedPath).toBe(path.join(winBinB, 'agent.exe'));

    // Bare command must NEVER resolve from `cwd` even on Windows
    const codexRes = resolveExecutableOnPath('codex', {
      cwd: unsafeCwd,
      env: winEnv,
      platform: 'win32',
    });
    expect(codexRes.found).toBe(false);

    if (process.platform !== 'win32') {
      const posixBin = path.join(tmpRoot, 'posix-bin');
      fs.mkdirSync(posixBin, { recursive: true });
      const noExecFile = path.join(posixBin, 'claude');
      fs.writeFileSync(noExecFile, '#!/bin/sh\necho hi\n', { mode: 0o644 });
      fs.chmodSync(noExecFile, 0o644);

      const nonExecProbe = resolveExecutableOnPath('claude', {
        cwd: unsafeCwd,
        env: { PATH: posixBin },
        platform: 'linux',
      });
      expect(nonExecProbe.found).toBe(false);
      expect(nonExecProbe.reason).toContain('missing executable (+x) permission');

      fs.chmodSync(noExecFile, 0o755);
      const execProbe = resolveExecutableOnPath('claude', {
        cwd: unsafeCwd,
        env: { PATH: posixBin },
        platform: 'linux',
      });
      expect(execProbe.found).toBe(true);
      expect(execProbe.resolvedPath).toBe(noExecFile);
    }
  });

  it('runs `council doctor` purely read-only across all 5 checks, never leaks API keys, warns on optional tools & agy Use AI Credits, and honors --strict', async () => {
    // Set up a 3-repo workspace (Vue + Python + Go) WITHOUT `.git/info/exclude` configured yet
    const multiRoot = path.join(tmpRoot, 'saas-3repo');
    const webDir = path.join(multiRoot, 'web-app');
    const pyDir = path.join(multiRoot, 'py-backend');
    const goDir = path.join(multiRoot, 'go-engine');
    for (const dir of [webDir, pyDir, goDir]) {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    }
    fs.writeFileSync(
      path.join(webDir, 'package.json'),
      JSON.stringify({ name: 'web-app', dependencies: { vue: '^3.5.0' } }),
    );
    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "py-backend"\n');
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/goengine\n\ngo 1.23\n');

    // 1. Pure read-only verification before `initConfig`:
    //    `agy` mock shim writes a sentinel file if ever spawned -> proves `doctor` never invokes subscription CLIs!
    const mockBinDir = path.join(tmpRoot, 'mock-bin');
    const spawnedSentinel = path.join(tmpRoot, 'agy-was-spawned.txt');
    installMockExecutable(
      mockBinDir,
      'agy',
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(spawnedSentinel)}, 'spawned');`,
    );

    const existingPath = process.env.PATH ?? process.env.Path ?? '';
    const envWithMockAgy: NodeJS.ProcessEnv = {
      ...process.env,
      DEV_COUNCIL_HOME: councilHome,
      PATH: `${mockBinDir}${path.delimiter}${existingPath}`,
    };

    const initialReport = runDoctor({
      cwd: multiRoot,
      homeDir: councilHome,
      env: envWithMockAgy,
    });

    expect(fs.existsSync(spawnedSentinel)).toBe(false);
    expect(fs.existsSync(getConfigFilePath(councilHome))).toBe(false);
    expect(fs.existsSync(path.join(multiRoot, '.dev-flow'))).toBe(false);
    for (const dir of [webDir, pyDir, goDir]) {
      const excludeText = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
      expect(excludeText).not.toContain('.dev-flow');
    }

    expect(initialReport.ok).toBe(true);
    expect(initialReport.summary.fail).toBe(0);
    // Check 4 (`agy-credits-guard`) warns about turning OFF `Use AI Credits` when `agy` is active & `protectAiCredits: true`
    const agyGuard = initialReport.checks.find((c) => c.id === 'agy-credits-guard');
    expect(agyGuard?.status).toBe('warn');
    expect(agyGuard?.summary).toContain('Use AI Credits');
    // Check 5 (`workspace`) detects all 3 repos and warns that `.git/info/exclude` isn't configured yet without mutating it
    const wsCheck = initialReport.checks.find((c) => c.id === 'workspace');
    expect(wsCheck?.status).toBe('warn');
    expect(wsCheck?.summary).toContain('parent-multi');
    expect(wsCheck?.summary).toContain('3 repo(s)');

    // 2. Check 1: Missing optional Python/Ruff/Go ONLY warns (never fails), whereas Node < 20 or missing Git fails
    const gitOnlyBin = path.join(tmpRoot, 'git-only-bin');
    const realGit = resolveExecutableOnPath('git');
    expect(realGit.found).toBe(true);
    installMockExecutable(
      gitOnlyBin,
      'git',
      'process.stdout.write("git version 2.45.0\\n");\n',
    );
    installMockExecutable(gitOnlyBin, 'agy');

    initConfig({ homeDir: councilHome });
    const warnOnlyToolsReport = runDoctor({
      cwd: multiRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: gitOnlyBin },
      nodeVersion: '20.11.0',
    });
    const toolchainWarn = warnOnlyToolsReport.checks.find((c) => c.id === 'toolchain');
    expect(toolchainWarn?.status).toBe('warn');
    expect(warnOnlyToolsReport.ok).toBe(true);
    expect(warnOnlyToolsReport.summary.fail).toBe(0);

    const oldNodeReport = runDoctor({
      cwd: multiRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: gitOnlyBin },
      nodeVersion: '18.19.1',
    });
    expect(oldNodeReport.checks.find((c) => c.id === 'toolchain')?.status).toBe('fail');
    expect(oldNodeReport.ok).toBe(false);
    expect(oldNodeReport.summary.fail).toBeGreaterThan(0);

    const noGitReport = runDoctor({
      cwd: multiRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: path.join(tmpRoot, 'empty-bin') },
      nodeVersion: '22.0.0',
    });
    expect(noGitReport.checks.find((c) => c.id === 'toolchain')?.status).toBe('fail');
    expect(noGitReport.checks.find((c) => c.id === 'subscription-cli')?.status).toBe('fail');
    expect(noGitReport.ok).toBe(false);

    // 3. Check 2: `api` mode env boolean check & ZERO plaintext secret leakage in both stdout and `--json`
    switchRoleModel('critic', 'api-openai', councilHome);
    switchRoleModel('judge', 'api-openai', councilHome);
    switchRoleModel('code', 'api-openai', councilHome);

    const missingApiEnvReport = runDoctor({
      cwd: multiRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: gitOnlyBin },
    });
    expect(missingApiEnvReport.checks.find((c) => c.id === 'config')?.status).toBe('fail');
    expect(missingApiEnvReport.ok).toBe(false);

    const secretApiKey = 'sk-proj-TOP_SECRET_NEVER_EXPOSE_9876543210abcdef';
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = secretApiKey;
    process.chdir(multiRoot);
    try {
      const doctorJsonOut = await captureStdout(() =>
        runCli(['node', 'council', 'doctor', '--json']),
      );
      const doctorHumanOut = await captureStdout(() =>
        runCli(['node', 'council', 'doctor']),
      );
      expect(doctorJsonOut).not.toContain(secretApiKey);
      expect(doctorHumanOut).not.toContain(secretApiKey);

      const parsedApiReport = JSON.parse(doctorJsonOut) as DoctorReport;
      expect(parsedApiReport.ok).toBe(true);
      expect(parsedApiReport.checks.find((c) => c.id === 'config')?.status).toBe('pass');
      expect(parsedApiReport.checks.find((c) => c.id === 'agy-credits-guard')?.status).toBe('pass');

      // `--strict` exits 0 when `fail === 0` even if `warn > 0`
      const strictPassOut = await captureStdout(() =>
        runCli(['node', 'council', 'doctor', '--strict', '--json']),
      );
      expect((JSON.parse(strictPassOut) as DoctorReport).ok).toBe(true);
    } finally {
      if (prevOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = prevOpenAiKey;
      }
    }

    // Even if a user accidentally pastes a raw token into `apiKeyEnv` or malformed YAML, doctor redacts it and fails on `--strict`
    const leakedToken = 'ghp_1234567890abcdefghijklmnopqrstuvwx';
    fs.writeFileSync(
      getConfigFilePath(councilHome),
      [
        'version: 1',
        'roles:',
        '  critic: bad-api',
        '  judge: bad-api',
        '  delta: bad-api',
        '  code_reviewers: [bad-api]',
        'models:',
        '  bad-api:',
        '    adapter: api',
        '    provider: openai-compatible',
        '    model: gpt-4.1',
        `    apiKeyEnv: ${leakedToken}`,
      ].join('\n'),
      'utf8',
    );

    // Default exit code is 0 (`runCli` resolves without throwing) even when `fail > 0`
    const defaultFailOut = await captureStdout(() =>
      runCli(['node', 'council', 'doctor', '--json']),
    );
    expect(defaultFailOut).not.toContain(leakedToken);
    const defaultFailReport = JSON.parse(defaultFailOut) as DoctorReport;
    expect(defaultFailReport.ok).toBe(false);
    expect(defaultFailReport.summary.fail).toBeGreaterThan(0);

    // `--strict` throws `CliExitError` with non-zero `exitCode` when `fail > 0`
    let caughtErr: unknown;
    const strictFailOut = await captureStdout(async () => {
      try {
        await runCli(['node', 'council', 'doctor', '--strict', '--json']);
      } catch (err) {
        caughtErr = err;
      }
    });
    expect(strictFailOut).not.toContain(leakedToken);
    expect(caughtErr).toBeInstanceOf(CliExitError);
    expect((caughtErr as CliExitError).exitCode).toBe(1);
  });

  it('covers adversarial install/doctor edge cases: CRLF/BOM .mdc, CODEX_HOME tilde, .ps1 exclusion, python3 stub fallback, broken YAML isolation, baseUrlEnv URL guard, and broken links', async () => {
    // 1. `buildCursorRuleMdc` strips BOM, normalizes CRLF -> LF, and inherits SKILL.md description
    const crlfSkill =
      '\uFEFF---\r\nname: saas-flow\r\ndescription: "Custom SaaS description"\r\n---\r\n\r\n# Body\r\nLine 2\r\n';
    const mdc = buildCursorRuleMdc(crlfSkill);
    expect(mdc.includes('\r\n')).toBe(false);
    const mdcFm = parseMarkdownFrontmatter(mdc);
    expect(mdcFm.description).toBe('Custom SaaS description');
    expect(mdcFm.alwaysApply).toBe(false);

    // 2. `CODEX_HOME=~/custom-codex` expands against `userHome`, and invalid `--target`/`--scope` throw
    const tildeCodexRes = runInstall({
      targets: 'codex',
      scope: 'global',
      userHome: fakeUserHome,
      councilHomeDir: councilHome,
      env: { CODEX_HOME: '~/my-codex' },
    });
    expect(tildeCodexRes.items[0]?.path).toBe(
      path.join(fakeUserHome, 'my-codex', 'skills', 'saas-flow', 'SKILL.md'),
    );
    expect(() => runInstall({ targets: 'vscode', userHome: fakeUserHome })).toThrow(
      /Unknown install target/,
    );
    expect(() => runInstall({ scope: 'project', userHome: fakeUserHome })).toThrow(
      /Invalid --scope/,
    );

    // Human-readable `council install --dry-run` output
    const humanInstallOut = await captureStdout(() =>
      runCli([
        'node',
        'council',
        'install',
        '--target',
        'dsh',
        '--user-home',
        fakeUserHome,
        '--dry-run',
      ]),
    );
    expect(humanInstallOut).toContain('[DRY-RUN]');
    expect(humanInstallOut).toContain('[WOULD-ADD]');

    // 3. Windows `.ps1` in `PATHEXT` is NOT falsely treated as runnable (matches adapter spawn rules)
    const ps1Dir = path.join(tmpRoot, 'ps1-bin');
    fs.mkdirSync(ps1Dir, { recursive: true });
    fs.writeFileSync(path.join(ps1Dir, 'agy.ps1'), 'Write-Output "hi"\r\n', 'utf8');
    expect(
      resolveExecutableOnPath('agy', {
        cwd: tmpRoot,
        env: { Path: ps1Dir, PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' },
        platform: 'win32',
      }).found,
    ).toBe(false);

    // 4. Broken `python3` stub (simulating WindowsApps stub) falls back to working `python`
    const pyFallbackBin = path.join(tmpRoot, 'py-fallback-bin');
    installMockExecutable(
      pyFallbackBin,
      'git',
      'process.stdout.write("git version 2.45.0\\n");\n',
    );
    installMockExecutable(
      pyFallbackBin,
      'python3',
      'process.stderr.write("Microsoft Store stub\\n"); process.exit(9009);\n',
    );
    installMockExecutable(
      pyFallbackBin,
      'python',
      'process.stdout.write("Python 3.12.4\\n");\n',
    );
    installMockExecutable(pyFallbackBin, 'agy');

    initConfig({ homeDir: councilHome });
    const pyFallbackReport = runDoctor({
      cwd: tmpRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: pyFallbackBin },
    });
    const pyDetails = pyFallbackReport.checks.find((c) => c.id === 'toolchain')?.details as {
      python: { ok: boolean; version?: string };
    };
    expect(pyDetails.python.ok).toBe(true);
    expect(pyDetails.python.version).toContain('Python 3.12.4');

    // 5. Broken YAML in `config.yaml` fails `config` check WITHOUT cascading into bogus `agy` errors
    fs.writeFileSync(getConfigFilePath(councilHome), 'roles: [unterminated\n', 'utf8');
    const brokenYamlReport = runDoctor({
      cwd: tmpRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: path.join(tmpRoot, 'empty-bin') },
    });
    expect(brokenYamlReport.checks.find((c) => c.id === 'config')?.status).toBe('fail');
    expect(brokenYamlReport.checks.find((c) => c.id === 'subscription-cli')?.status).toBe('warn');
    expect(brokenYamlReport.checks.find((c) => c.id === 'agy-credits-guard')?.status).toBe('pass');

    // 6. Literal URL with embedded token in `baseUrlEnv` is rejected and never leaked
    const embeddedUrlSecret = 'https://user:superSecretToken999@api.example.com/v1';
    fs.writeFileSync(
      getConfigFilePath(councilHome),
      [
        'version: 1',
        'roles:',
        '  critic: agy-neon',
        '  judge: agy-opus',
        '  delta: agy-opus',
        '  code_reviewers: [agy-neon]',
        'models:',
        '  api-openai:',
        '    adapter: api',
        '    model: gpt-4.1',
        `    baseUrlEnv: "${embeddedUrlSecret}"`,
        'defaults:',
        '  protectAiCredits: false',
      ].join('\n'),
      'utf8',
    );
    const badBaseUrlReport = runDoctor({
      cwd: tmpRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: pyFallbackBin },
    });
    const serializedBadUrl = JSON.stringify(badBaseUrlReport);
    expect(serializedBadUrl).not.toContain('superSecretToken999');
    expect(badBaseUrlReport.checks.find((c) => c.id === 'config')?.status).toBe('fail');
    expect(badBaseUrlReport.checks.find((c) => c.id === 'agy-credits-guard')?.status).toBe('pass');

    // 7. Workspace Check 5: `pass` when `.git/info/exclude` is configured; warns with path when all linked repos are deleted
    initConfig({ homeDir: councilHome, force: true });
    const anchorDir = path.join(tmpRoot, 'linked-anchor');
    const vanishRepo = path.join(tmpRoot, 'vanish-repo');
    fs.mkdirSync(anchorDir, { recursive: true });
    fs.mkdirSync(vanishRepo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: vanishRepo });

    linkRepositories(anchorDir, [{ path: vanishRepo }], { homeDir: councilHome });
    const healthyWsReport = runDoctor({
      cwd: anchorDir,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: pyFallbackBin },
    });
    expect(healthyWsReport.checks.find((c) => c.id === 'workspace')?.status).toBe('pass');

    fs.rmSync(vanishRepo, { recursive: true, force: true });
    const vanishedWsReport = runDoctor({
      cwd: anchorDir,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: pyFallbackBin },
    });
    const vanishedWsCheck = vanishedWsReport.checks.find((c) => c.id === 'workspace');
    expect(vanishedWsCheck?.status).toBe('warn');
    expect(vanishedWsCheck?.summary).toContain('missing repository path');

    // 8. Doctor validates new optional agy runtime ModelDefinition fields (`agent`, `effort`, `disableSlashCommands`, `outputFormat`, `useJsonSchema`)
    fs.writeFileSync(
      getConfigFilePath(councilHome),
      [
        'version: 1',
        'roles:',
        '  critic: agy-neon',
        '  judge: agy-opus',
        '  delta: agy-opus',
        '  code_reviewers: [agy-neon]',
        'models:',
        '  agy-neon:',
        '    adapter: agy',
        '    model: neon',
        '    agent: council-reviewer',
        '    effort: high',
        '    disableSlashCommands: true',
        '    outputFormat: stream-json',
        '    useJsonSchema: true',
        '  agy-opus:',
        '    adapter: agy',
        '    model: claude-opus-4-6',
        '    agent: false',
        '    effort: xhigh',
        '    outputFormat: json',
        'defaults:',
        '  protectAiCredits: true',
      ].join('\n'),
      'utf8',
    );
    const validAgyFieldsReport = runDoctor({
      cwd: tmpRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: pyFallbackBin },
    });
    expect(validAgyFieldsReport.checks.find((c) => c.id === 'config')?.status).toBe('pass');

    fs.writeFileSync(
      getConfigFilePath(councilHome),
      [
        'version: 1',
        'roles:',
        '  critic: agy-neon',
        '  judge: agy-neon',
        '  delta: agy-neon',
        '  code_reviewers: [agy-neon]',
        'models:',
        '  agy-neon:',
        '    adapter: agy',
        '    model: neon',
        '    effort: turbo',
        '    outputFormat: xml',
        '    agent: 123',
        '    disableSlashCommands: "yes"',
        '    useJsonSchema: "no"',
        'defaults:',
        '  protectAiCredits: true',
      ].join('\n'),
      'utf8',
    );
    const invalidAgyFieldsReport = runDoctor({
      cwd: tmpRoot,
      homeDir: councilHome,
      env: { DEV_COUNCIL_HOME: councilHome, PATH: pyFallbackBin },
    });
    const invalidCfgCheck = invalidAgyFieldsReport.checks.find((c) => c.id === 'config');
    expect(invalidCfgCheck?.status).toBe('fail');
    const serializedErrors = JSON.stringify(invalidCfgCheck?.details);
    expect(serializedErrors).toContain('field \\"effort\\"');
    expect(serializedErrors).toContain('field \\"outputFormat\\"');
    expect(serializedErrors).toContain('field \\"agent\\"');
    expect(serializedErrors).toContain('field \\"disableSlashCommands\\"');
    expect(serializedErrors).toContain('field \\"useJsonSchema\\"');
  });
});

