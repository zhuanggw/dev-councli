import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  runFastGates,
  validateJsTsLexicalSyntax,
  validateVueSfcFile,
} from '../src/fast-gates.js';
import { resolveWorkspace } from '../src/workspace.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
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

function hasBinary(cmd: string, args: string[] = ['--version']): boolean {
  const res = spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true });
  return !res.error && res.status === 0;
}

describe('Milestone 2: Incremental Fast Gates (Changed-Files-Only, Legacy Debt Isolated)', () => {
  let tmpRoot: string;
  let councilHome: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-gates-'));
    councilHome = path.join(tmpRoot, '.council-home');
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    delete process.env.DEV_COUNCIL_HOME;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('Python fast gate ignores untouched legacy broken files, leaves zero __pycache__ pollution, and catches errors in changed files', async () => {
    const pyRepo = path.join(tmpRoot, 'py-service');
    createCleanGitRepo(pyRepo, {
      'pyproject.toml': '[project]\nname = "py-service"\n',
      // Untouched legacy file with severe syntax & lint errors!
      'app/legacy_broken.py': 'import unused_legacy_pkg\ndef broken_legacy(:\n    return 1\n',
      'app/clean_module.py': 'def add(a: int, b: int) -> int:\n    return a + b\n',
    });

    // Only modify clean_module.py (valid)
    fs.writeFileSync(
      path.join(pyRepo, 'app/clean_module.py'),
      'def add(a: int, b: int) -> int:\n    return a + b + 0\n',
    );

    const ws = resolveWorkspace(pyRepo, { homeDir: councilHome });

    // 1. Test `py_compile` explicitly: must PASS despite `legacy_broken.py` and NOT leave `__pycache__`
    const pyCompileReport = await runFastGates(ws, { pythonTool: 'py_compile' });
    const hasPython = hasBinary('python3') || hasBinary('python');
    if (hasPython) {
      expect(pyCompileReport.passed).toBe(true);
      expect(pyCompileReport.results).toHaveLength(1);
      expect(pyCompileReport.results[0]?.status).toBe('passed');
      expect(pyCompileReport.results[0]?.files).toEqual(['app/clean_module.py']);
      expect(fs.existsSync(path.join(pyRepo, 'app', '__pycache__'))).toBe(false);
    }

    // 2. Test `auto` (ruff if installed, else py_compile): must also PASS despite `legacy_broken.py`
    const autoReport = await runFastGates(ws, { pythonTool: 'auto' });
    expect(autoReport.passed).toBe(true);

    // 3. Introduce syntax error into the CHANGED file -> must FAIL
    fs.writeFileSync(
      path.join(pyRepo, 'app/clean_module.py'),
      'def broken_new_func(:\n    return 42\n',
    );
    const failReport = await runFastGates(ws, { pythonTool: 'py_compile' });
    if (hasPython) {
      expect(failReport.passed).toBe(false);
      expect(failReport.results[0]?.status).toBe('failed');
      expect(failReport.results[0]?.stderr).toContain('clean_module.py');
      expect(failReport.results[0]?.stderr).not.toContain('legacy_broken.py');
    }

    // 4. `--skip-gates` bypasses everything cleanly
    const skipped = await runFastGates(ws, { skipGates: true });
    expect(skipped.skipped).toBe(true);
    expect(skipped.passed).toBe(true);
    expect(skipped.results).toHaveLength(0);
  });

  it('Go fast gate runs `go vet` only on changed packages so broken untouched legacy packages never block', async () => {
    if (!hasBinary('go', ['version'])) {
      return;
    }

    const goRepo = path.join(tmpRoot, 'go-billing');
    createCleanGitRepo(goRepo, {
      'go.mod': 'module example.com/gobilling\n\ngo 1.23\n',
      // Untouched legacy package with compile & vet errors
      'pkg/legacy/broken.go': 'package legacy\nfunc Broken() { undefinedCall( }\n',
      'pkg/billing/calc.go': 'package billing\n\nimport "fmt"\n\nfunc FormatTotal(v int) string {\n\treturn fmt.Sprintf("%d", v)\n}\n',
    });

    // Modify ONLY `pkg/billing/calc.go` with valid Go code
    fs.writeFileSync(
      path.join(goRepo, 'pkg/billing/calc.go'),
      'package billing\n\nimport "fmt"\n\nfunc FormatTotal(v int) string {\n\treturn fmt.Sprintf("USD %d", v)\n}\n',
    );

    const ws = resolveWorkspace(goRepo, { homeDir: councilHome });
    const passReport = await runFastGates(ws, { timeoutSec: 40 });
    expect(passReport.passed).toBe(true);
    expect(passReport.results).toHaveLength(1);
    expect(passReport.results[0]?.tool).toBe('go vet');
    expect(passReport.results[0]?.command).toBe('go vet ./pkg/billing');

    // Introduce a real `go vet` printf format mismatch in `pkg/billing/calc.go` -> must FAIL
    fs.writeFileSync(
      path.join(goRepo, 'pkg/billing/calc.go'),
      'package billing\n\nimport "fmt"\n\nfunc FormatTotal(v string) string {\n\treturn fmt.Sprintf("%d", v)\n}\n',
    );
    const failReport = await runFastGates(ws, { timeoutSec: 40 });
    expect(failReport.passed).toBe(false);
    expect(failReport.results[0]?.status).toBe('failed');
    expect(failReport.results[0]?.stderr).toContain('calc.go');
  });

  it('Vue & JS/TS fast gates check only changed files, tolerate valid TS syntax (generics/regex/division), and catch real syntax errors', async () => {
    const vueRepo = path.join(tmpRoot, 'vue-console');
    createCleanGitRepo(vueRepo, {
      'package.json': JSON.stringify({ name: 'vue-console', dependencies: { vue: '^3.5.0' } }),
      // Untouched legacy broken Vue & TS files
      'src/legacy/OldBroken.vue': '<template><div><span>unclosed</template>\n',
      'src/legacy/old_broken.ts': 'export function broken( { return "unterminated;\n',
      'src/views/TenantCard.vue': '<template><div>v1</div></template>\n',
      'src/utils/math.ts': 'export const ratio = (a: number, b: number) => a / b;\n',
      'src/utils/helper.mjs': 'export const ok = true;\n',
    });

    // Modify ONLY TenantCard.vue, math.ts, helper.mjs with valid complex syntax
    fs.writeFileSync(
      path.join(vueRepo, 'src/views/TenantCard.vue'),
      [
        '<template>',
        '  <!-- <template> commented-out snippet must not confuse parser -->',
        '  <div class="card" :data-x="a > b ? 1 : 2">',
        '    <input type="text" />',
        '    <template v-if="ready">',
        '      <span>{{ tenantName }}</span>',
        '    </template>',
        '  </div>',
        '</template>',
        '<script setup lang="ts">',
        'const props = defineProps<{ tenantName: string; ready: boolean }>();',
        'const pattern = /^tenant-[a-z0-9]+$/i;',
        'const msg = `Tenant ${props.tenantName.trim()} (${10 / 2 / 5})`;',
        'void pattern;',
        'void msg;',
        '</script>',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(vueRepo, 'src/utils/math.ts'),
      [
        'export function compute<T extends number>(a: T, b: T): number {',
        '  const re = /foo\\/bar/gi;',
        '  const text = `nested ${re.test("foo/bar") ? (a / b / 2) : 0}`;',
        '  return text.length;',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(vueRepo, 'src/utils/helper.mjs'),
      'export const sum = (a, b) => a + b;\n',
    );

    const ws = resolveWorkspace(vueRepo, { homeDir: councilHome });
    const passReport = await runFastGates(ws);
    expect(passReport.passed).toBe(true);
    expect(passReport.results.map((r) => r.language).sort()).toEqual(['js-ts', 'vue']);

    // 1. Break Vue `<template>` tag nesting -> fails Vue gate
    fs.writeFileSync(
      path.join(vueRepo, 'src/views/TenantCard.vue'),
      '<template><div><span>mismatch</div></template>\n<script setup lang="ts">const x = 1;</script>\n',
    );
    const badTemplateReport = await runFastGates(ws);
    expect(badTemplateReport.passed).toBe(false);
    expect(badTemplateReport.results.find((r) => r.language === 'vue')?.stderr).toContain(
      'Mismatched closing tag',
    );

    // 2. Break plain JS `<script>` inside Vue SFC (verified via `node --check`) -> fails Vue gate
    const badJsVuePath = path.join(vueRepo, 'src/views/TenantCard.vue');
    fs.writeFileSync(
      badJsVuePath,
      '<template><div>ok</div></template>\n<script>\nexport default { data( { return {}; } }\n</script>\n',
    );
    const jsScriptErrors = await validateVueSfcFile(badJsVuePath, 'src/views/TenantCard.vue', 5000);
    expect(jsScriptErrors.length).toBeGreaterThan(0);

    // 3. Direct lexical checker assertions on TS syntax errors
    expect(validateJsTsLexicalSyntax('const s = "unterminated;\n', 'a.ts').length).toBe(1);
    expect(validateJsTsLexicalSyntax('function f() { return (1 + 2]; }\n', 'b.ts').length).toBe(1);
    expect(validateJsTsLexicalSyntax('const x = { a: 1;\n', 'c.ts').length).toBe(1);
  });

  it('supports optional project-level custom gates via .dev-council.yaml with {files} interpolation and extension filters', async () => {
    const repoDir = path.join(tmpRoot, 'custom-gate-repo');
    createCleanGitRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'custom-gate-repo' }),
      'scripts/check_token.cjs': [
        'const fs = require("node:fs");',
        'const files = process.argv.slice(2);',
        'if (files.length === 0) process.exit(2);',
        'for (const f of files) {',
        '  if (fs.readFileSync(f, "utf8").includes("FORBIDDEN_TOKEN")) process.exit(1);',
        '}',
      ].join('\n'),
      '.dev-council.yaml': [
        'gates:',
        '  customGates:',
        '    - name: check-changed-js',
        '      command: node scripts/check_token.cjs {files}',
        '      extensions: [".js"]',
        '      timeoutSec: 10',
        '    - name: only-for-py',
        '      command: node -e "process.exit(1)"',
        '      extensions: [".py"]',
      ].join('\n'),
      'src/app.js': 'export const ok = 1;\n',
    });

    // Clean JS change: `check-changed-js` passes, `only-for-py` skips cleanly!
    fs.writeFileSync(path.join(repoDir, 'src/app.js'), 'export const ok = 2;\n');
    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });

    const passReport = await runFastGates(ws);
    expect(passReport.passed).toBe(true);
    const jsCustom = passReport.results.find((r) => r.tool === 'check-changed-js');
    const pyCustom = passReport.results.find((r) => r.tool === 'only-for-py');
    expect(jsCustom?.status).toBe('passed');
    expect(pyCustom?.status).toBe('skipped');

    // Inject forbidden token -> custom gate fails!
    fs.writeFileSync(path.join(repoDir, 'src/app.js'), 'export const bad = "FORBIDDEN_TOKEN";\n');
    const failReport = await runFastGates(ws);
    expect(failReport.passed).toBe(false);
    expect(failReport.results.find((r) => r.tool === 'check-changed-js')?.status).toBe('failed');
  });

  it('runs incremental fast gates across a combined 3-repo (Vue + Python + Go) workspace with legacy debt in every repo', async () => {
    const parentDir = path.join(tmpRoot, 'saas-tri-repo');
    const vueRepo = path.join(parentDir, 'frontend');
    const pyRepo = path.join(parentDir, 'backend');
    const goRepo = path.join(parentDir, 'go-worker');

    createCleanGitRepo(vueRepo, {
      'package.json': JSON.stringify({ name: 'frontend', dependencies: { vue: '^3.5.0' } }),
      'src/LegacyBroken.vue': '<template><div></template>\n',
      'src/App.vue': '<template><div>ok</div></template>\n',
    });
    createCleanGitRepo(pyRepo, {
      'pyproject.toml': '[project]\nname = "backend"\n',
      'legacy.py': 'def bad(:\n    pass\n',
      'service.py': 'def ok() -> int:\n    return 1\n',
    });
    createCleanGitRepo(goRepo, {
      'go.mod': 'module example.com/worker\n\ngo 1.23\n',
      'legacy/broken.go': 'package legacy\nfunc Bad() { missing( }\n',
      'worker/job.go': 'package worker\nfunc Run() int { return 1 }\n',
    });

    // Touch one clean file in each of the 3 repos
    fs.writeFileSync(path.join(vueRepo, 'src/App.vue'), '<template><main>v2</main></template>\n');
    fs.writeFileSync(path.join(pyRepo, 'service.py'), 'def ok() -> int:\n    return 2\n');
    fs.writeFileSync(path.join(goRepo, 'worker/job.go'), 'package worker\nfunc Run() int { return 2 }\n');

    const ws = resolveWorkspace(parentDir, { homeDir: councilHome });
    const report = await runFastGates(ws, { pythonTool: 'py_compile' });

    expect(report.passed).toBe(true);
    expect(report.results.length).toBeGreaterThanOrEqual(2);
    expect(report.results.every((r) => r.status === 'passed' || r.status === 'skipped')).toBe(true);
  });
});
