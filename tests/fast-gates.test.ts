import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkTypeScriptSyntax,
  runFastGates,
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
      'app/legacy_broken.py': 'import unused_legacy_pkg\ndef broken_legacy(:\n    return 1\n',
      'app/clean_module.py': 'def add(a: int, b: int) -> int:\n    return a + b\n',
    });

    fs.writeFileSync(
      path.join(pyRepo, 'app/clean_module.py'),
      'def add(a: int, b: int) -> int:\n    return a + b + 0\n',
    );

    const ws = resolveWorkspace(pyRepo, { homeDir: councilHome });

    const pyCompileReport = await runFastGates(ws, { pythonTool: 'py_compile' });
    const hasPython = hasBinary('python3') || hasBinary('python');
    if (hasPython) {
      expect(pyCompileReport.passed).toBe(true);
      expect(pyCompileReport.results).toHaveLength(1);
      expect(pyCompileReport.results[0]?.status).toBe('passed');
      expect(pyCompileReport.results[0]?.files).toEqual(['app/clean_module.py']);
      expect(fs.existsSync(path.join(pyRepo, 'app', '__pycache__'))).toBe(false);
    }

    const autoReport = await runFastGates(ws, { pythonTool: 'auto' });
    expect(autoReport.passed).toBe(true);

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

    const skipped = await runFastGates(ws, { skipGates: true });
    expect(skipped.skipped).toBe(true);
    expect(skipped.passed).toBe(true);
    expect(skipped.results).toHaveLength(0);
  });

  it('Go fast gate supports both root go.mod and nested monorepo go.mod without blocking on untouched legacy packages', async () => {
    if (!hasBinary('go', ['version'])) {
      return;
    }

    // Nested Go module inside a monorepo (`services/billing/go.mod`) with sibling file symbol reference
    const monoRepo = path.join(tmpRoot, 'go-monorepo');
    createCleanGitRepo(monoRepo, {
      'services/billing/go.mod': 'module example.com/gobilling\n\ngo 1.23\n',
      'services/billing/pkg/legacy/broken.go': 'package legacy\nfunc Broken() { undefinedCall( }\n',
      'services/billing/pkg/calc/currency.go': 'package calc\n\nconst DefaultCurrency = "USD"\n',
      'services/billing/pkg/calc/total.go':
        'package calc\n\nimport "fmt"\n\nfunc FormatTotal(v int) string {\n\treturn fmt.Sprintf("%s %d", DefaultCurrency, v)\n}\n',
    });

    // Touch ONLY `total.go` (which references `DefaultCurrency` in untouched `currency.go`!)
    fs.writeFileSync(
      path.join(monoRepo, 'services/billing/pkg/calc/total.go'),
      'package calc\n\nimport "fmt"\n\nfunc FormatTotal(v int) string {\n\treturn fmt.Sprintf("%s: %d", DefaultCurrency, v)\n}\n',
    );

    const ws = resolveWorkspace(monoRepo, { homeDir: councilHome });
    const passReport = await runFastGates(ws, { timeoutSec: 40 });
    expect(passReport.passed).toBe(true);
    expect(passReport.results).toHaveLength(1);
    expect(passReport.results[0]?.tool).toBe('go vet');
    expect(passReport.results[0]?.command).toBe('go vet ./pkg/calc');

    // Introduce real `go vet` printf mismatch in `total.go` -> must FAIL
    fs.writeFileSync(
      path.join(monoRepo, 'services/billing/pkg/calc/total.go'),
      'package calc\n\nimport "fmt"\n\nfunc FormatTotal(v string) string {\n\treturn fmt.Sprintf("%d", v)\n}\n',
    );
    const failReport = await runFastGates(ws, { timeoutSec: 40 });
    expect(failReport.passed).toBe(false);
    expect(failReport.results[0]?.status).toBe('failed');
    expect(failReport.results[0]?.stderr).toContain('total.go');
  });

  it('Vue fast gate handles tricky valid TS/SFC constructs (`val! / 2 // don\'t`, `"</script>"` string) with zero false positives and catches real errors', async () => {
    const vueRepo = path.join(tmpRoot, 'vue-console');
    createCleanGitRepo(vueRepo, {
      'package.json': JSON.stringify({ name: 'vue-console', dependencies: { vue: '^3.5.0' } }),
      'src/legacy/OldBroken.vue': '<template><div><span>unclosed</template>\n',
      'src/views/TenantCard.vue': '<template><div>v1</div></template>\n',
    });

    // Include BOTH previously-reproduced edge cases (`obj.val! / 2; // don't fail` and `"</script>"` inside string literal)
    fs.writeFileSync(
      path.join(vueRepo, 'src/views/TenantCard.vue'),
      [
        '<template>',
        '  <!-- <template> commented-out snippet must not confuse parser -->',
        '  <div class="card" :data-x="a > b ? 1 : 2">',
        '    <input type="text" />',
        '    <template v-if="count > 0">',
        '      <span>{{ tenantName }}</span>',
        '    </template>',
        '  </div>',
        '</template>',
        '<script setup lang="ts">',
        'import { NonExistentExternalType } from "./missing-file-should-not-fail-syntax-gate";',
        'const props = defineProps<{ tenantName: string; count?: number }>();',
        'const obj: { val?: number } = { val: 10 };',
        "const half = obj.val! / 2; // don't fail on postfix ! + division + apostrophe",
        'const literalCloseTag = "</script>";',
        'void props; void half; void literalCloseTag;',
        '</script>',
      ].join('\n'),
    );

    const ws = resolveWorkspace(vueRepo, { homeDir: councilHome });
    const passReport = await runFastGates(ws);
    expect(passReport.passed).toBe(true);
    expect(passReport.results).toHaveLength(1);
    expect(passReport.results[0]?.language).toBe('vue');

    // 1. Break Vue `<template>` tag nesting -> fails Vue gate
    fs.writeFileSync(
      path.join(vueRepo, 'src/views/TenantCard.vue'),
      '<template><div><span>mismatch</div></template>\n<script setup lang="ts">const x = 1;</script>\n',
    );
    const badTemplateReport = await runFastGates(ws);
    expect(badTemplateReport.passed).toBe(false);
    expect(badTemplateReport.results[0]?.stderr).toContain('Mismatched closing tag');

    // 2. Break TypeScript syntax inside `<script setup lang="ts">` -> caught via official TypeScript AST parser
    const badTsVuePath = path.join(vueRepo, 'src/views/TenantCard.vue');
    fs.writeFileSync(
      badTsVuePath,
      '<template><div>ok</div></template>\n<script setup lang="ts">\nfunction broken( {\n  return 1;\n}\n</script>\n',
    );
    const tsScriptErrors = await validateVueSfcFile(
      badTsVuePath,
      'src/views/TenantCard.vue',
      5000,
      vueRepo,
    );
    expect(tsScriptErrors.length).toBeGreaterThan(0);

    // 3. Break plain JS `<script>` inside Vue SFC (verified via `node --check`) -> fails Vue gate
    fs.writeFileSync(
      badTsVuePath,
      '<template><div>ok</div></template>\n<script>\nexport default { data( { return {}; } }\n</script>\n',
    );
    const jsScriptErrors = await validateVueSfcFile(
      badTsVuePath,
      'src/views/TenantCard.vue',
      5000,
      vueRepo,
    );
    expect(jsScriptErrors.length).toBeGreaterThan(0);

    // 4. Direct checkTypeScriptSyntax assertions
    expect(
      checkTypeScriptSyntax("const y = obj.val! / 2; // don't fail\n", 'ok.ts', vueRepo),
    ).toEqual([]);
    expect(
      checkTypeScriptSyntax('function f( { return 1; }\n', 'bad.ts', vueRepo).length,
    ).toBeGreaterThan(0);
  });

  it('supports optional project-level custom gates via .dev-council.yaml with {files} and DEV_COUNCIL_CHANGED_FILES env var', async () => {
    const repoDir = path.join(tmpRoot, 'custom-gate-repo');
    createCleanGitRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'custom-gate-repo' }),
      'scripts/check_token.cjs': [
        'const fs = require("node:fs");',
        'const envFiles = (process.env.DEV_COUNCIL_CHANGED_FILES || "").split("\\n").filter(Boolean);',
        'const argFiles = process.argv.slice(2);',
        'if (argFiles.length === 0 || envFiles.length === 0) process.exit(2);',
        'for (const f of argFiles) {',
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

    fs.writeFileSync(path.join(repoDir, 'src/app.js'), 'export const ok = 2;\n');
    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });

    const passReport = await runFastGates(ws);
    expect(passReport.passed).toBe(true);
    expect(passReport.results.find((r) => r.tool === 'check-changed-js')?.status).toBe('passed');
    expect(passReport.results.find((r) => r.tool === 'only-for-py')?.status).toBe('skipped');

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
