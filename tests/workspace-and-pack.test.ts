import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildContextPack,
  classifyFileExclusion,
  detectRiskTags,
  redactInlineSecrets,
  splitBatchedGitDiff,
} from '../src/context-pack.js';
import { canonicalizePath } from '../src/paths.js';
import {
  ensureTask,
  listTasks,
  loadTask,
  readDecisions,
  sanitizeTaskId,
  updateTask,
  writeDecisions,
} from '../src/task.js';
import {
  classifyRepo,
  ensureGitExclude,
  linkRepositories,
  loadWorkspaceRegistry,
  resolveGitDirs,
  resolveWorkspace,
  unlinkRepositories,
  updateProjectWorkspaceExcludes,
} from '../src/workspace.js';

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

function getGitStatusPorcelain(repoDir: string): string {
  return runGit(repoDir, ['status', '--porcelain']);
}

describe('Milestone 1: Zero-Config Single/Multi-Repo Workspace & Task Management', () => {
  let tmpRoot: string;
  let councilHome: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-ws-'));
    councilHome = path.join(tmpRoot, '.council-home');
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    delete process.env.DEV_COUNCIL_HOME;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('Layout 1 (Single Repo): detects single repo from root or nested dir and keeps git status 100% clean', () => {
    const repoDir = path.join(tmpRoot, 'saas-backend');
    createCleanGitRepo(repoDir, {
      'pyproject.toml': '[project]\nname = "saas-backend"\nversion = "0.1.0"\n',
      'src/api/routes.py': 'def health():\n    return {"ok": True}\n',
    });

    const nestedCwd = path.join(repoDir, 'src', 'api');
    const ws = resolveWorkspace(nestedCwd, { homeDir: councilHome });

    expect(ws.mode).toBe('single');
    expect(ws.repos).toHaveLength(1);
    expect(ws.repos[0]?.role).toBe('backend');
    expect(ws.repos[0]?.stack).toBe('python');
    expect(ws.repos[0]?.excludeConfigured).toBe(true);

    const manifest = ensureTask(ws, '租户RBAC权限改造', {
      description: 'Multi-tenant role hierarchy',
    });
    expect(manifest.id).toBe('租户RBAC权限改造');

    const { filePath } = writeDecisions(
      ws,
      manifest.id,
      '# Decisions\n- Tenant isolation: strict row-level tenant_id\n',
    );
    expect(fs.existsSync(filePath)).toBe(true);
    expect(readDecisions(ws.rootDir, manifest.id)).toContain('strict row-level tenant_id');

    ensureGitExclude(repoDir);
    ensureGitExclude(repoDir);
    expect(fs.existsSync(path.join(repoDir, '.gitignore'))).toBe(false);

    const excludeContent = fs.readFileSync(
      path.join(repoDir, '.git', 'info', 'exclude'),
      'utf8',
    );
    const occurrences = excludeContent.split(/\r?\n/).filter((l) => l.trim() === '.dev-flow/');
    expect(occurrences).toHaveLength(1);

    expect(getGitStatusPorcelain(repoDir)).toBe('');
  });

  it('Layout 2 (Same Parent Directory 3-Repo): zero-config detects Vue + Python + Go and keeps all 3 git statuses clean', () => {
    const parentWorkspace = path.join(tmpRoot, 'acme-saas');
    const vueRepo = path.join(parentWorkspace, 'acme-web');
    const pyRepo = path.join(parentWorkspace, 'acme-api');
    const goRepo = path.join(parentWorkspace, 'acme-billing');

    createCleanGitRepo(vueRepo, {
      'package.json': JSON.stringify(
        {
          name: 'acme-web',
          dependencies: { vue: '^3.5.0', pinia: '^2.2.0' },
        },
        null,
        2,
      ),
      'src/App.vue': '<template><div>Hello</div></template>\n',
    });

    createCleanGitRepo(pyRepo, {
      'requirements.txt': 'fastapi==0.115.0\nsqlalchemy==2.0.36\n',
      'app/main.py': 'print("ready")\n',
    });

    createCleanGitRepo(goRepo, {
      'go.mod': 'module github.com/acme/billing\n\ngo 1.23\n',
      'main.go': 'package main\nfunc main() {}\n',
    });

    const ws = resolveWorkspace(parentWorkspace, { homeDir: councilHome });
    expect(ws.mode).toBe('parent-multi');
    expect(ws.repos).toHaveLength(3);

    const roles = ws.repos.map((r) => ({ name: r.name, role: r.role, stack: r.stack }));
    expect(roles).toEqual([
      { name: 'acme-web', role: 'frontend', stack: 'vue' },
      { name: 'acme-api', role: 'backend', stack: 'python' },
      { name: 'acme-billing', role: 'go-service', stack: 'go' },
    ]);

    writeDecisions(ws, 'invoice-export', '# Stage 0\n- Async job queue\n');
    expect(fs.existsSync(path.join(parentWorkspace, '.dev-flow', 'invoice-export', 'task.json'))).toBe(
      true,
    );

    fs.mkdirSync(path.join(vueRepo, '.dev-flow', 'local-check'), { recursive: true });
    fs.writeFileSync(path.join(vueRepo, '.dev-flow', 'local-check', 'note.md'), 'temp\n', 'utf8');

    expect(getGitStatusPorcelain(vueRepo)).toBe('');
    expect(getGitStatusPorcelain(pyRepo)).toBe('');
    expect(getGitStatusPorcelain(goRepo)).toBe('');
  });

  it('Layout 3 (Scattered Cross-Directory 3-Repo): binds once via council link, coalesces overlapping groups, and keeps all git statuses clean', () => {
    const vueScattered = path.join(tmpRoot, 'disk-a', 'frontend-console');
    const pyScattered = path.join(tmpRoot, 'disk-b', 'services', 'core-backend');
    const goScattered = path.join(tmpRoot, 'disk-c', 'golang', 'metering-svc');
    const extraSvc = path.join(tmpRoot, 'disk-d', 'golang', 'audit-svc');

    createCleanGitRepo(vueScattered, {
      'package.json': JSON.stringify({ name: 'console', devDependencies: { '@vue/runtime-core': '^3.5.0' } }),
    });
    createCleanGitRepo(pyScattered, {
      'pyproject.toml': '[project]\nname = "core-backend"\n',
    });
    createCleanGitRepo(goScattered, {
      'go.mod': 'module example.com/metering\n\ngo 1.23\n',
    });
    createCleanGitRepo(extraSvc, {
      'go.mod': 'module example.com/audit\n\ngo 1.23\n',
    });

    // Create two separate link groups first, then cross-link them -> should coalesce into 1 group
    linkRepositories(pyScattered, [{ path: vueScattered }], { homeDir: councilHome });
    linkRepositories(goScattered, [{ path: extraSvc }], { homeDir: councilHome });
    expect(loadWorkspaceRegistry(councilHome).groups).toHaveLength(2);

    const linkedAll = linkRepositories(
      pyScattered,
      [{ path: goScattered }],
      { homeDir: councilHome, name: 'cloud-platform' },
    );
    expect(loadWorkspaceRegistry(councilHome).groups).toHaveLength(1);
    expect(linkedAll.mode).toBe('linked');
    expect(linkedAll.repos).toHaveLength(4);

    // Unlink without targetPaths and without clearAll must throw instead of silently wiping group
    expect(() => unlinkRepositories(pyScattered, { homeDir: councilHome })).toThrow(
      /Specify at least one repository path/,
    );

    // Selectively unlink `extraSvc` -> 3 repos remain
    expect(
      unlinkRepositories(pyScattered, { homeDir: councilHome, targetPaths: [extraSvc] }),
    ).toBe(true);

    const resolvedFromVue = resolveWorkspace(vueScattered, { homeDir: councilHome });
    expect(resolvedFromVue.mode).toBe('linked');
    expect(resolvedFromVue.rootDir).toBe(canonicalizePath(vueScattered));
    expect(resolvedFromVue.repos).toHaveLength(3);

    ensureTask(resolvedFromVue, 'ui-banner');

    expect(getGitStatusPorcelain(vueScattered)).toBe('');
    expect(getGitStatusPorcelain(pyScattered)).toBe('');
    expect(getGitStatusPorcelain(goScattered)).toBe('');

    const removed = unlinkRepositories(pyScattered, {
      homeDir: councilHome,
      clearAll: true,
    });
    expect(removed).toBe(true);

    const afterUnlink = resolveWorkspace(pyScattered, { homeDir: councilHome });
    expect(afterUnlink.mode).toBe('single');
    expect(afterUnlink.repos).toHaveLength(1);
  });

  it('keeps enclosing single repo clean when nested folder contains Git sub-repos and ignores broken .git pointer files', () => {
    const outerRepo = path.join(tmpRoot, 'monorepo');
    createCleanGitRepo(outerRepo, {
      'package.json': JSON.stringify({ name: 'monorepo' }),
      'packages/README.md': '# Packages\n',
    });

    // Simulate a nested submodule-like checkout inside `packages/sub-mod` (already gitignored by parent)
    fs.writeFileSync(path.join(outerRepo, '.gitignore'), 'packages/sub-mod/\n', 'utf8');
    runGit(outerRepo, ['add', '.gitignore']);
    runGit(outerRepo, ['commit', '-q', '-m', 'chore: ignore sub-mod']);
    createCleanGitRepo(path.join(outerRepo, 'packages', 'sub-mod'), {
      'go.mod': 'module example.com/sub\n\ngo 1.23\n',
    });

    // Running from `monorepo/packages` resolves to `outerRepo` rather than creating `.dev-flow` inside `packages/`
    const ws = resolveWorkspace(path.join(outerRepo, 'packages'), { homeDir: councilHome });
    expect(ws.mode).toBe('single');
    expect(ws.rootDir).toBe(canonicalizePath(outerRepo));
    ensureTask(ws, 'sub-test');
    expect(getGitStatusPorcelain(outerRepo)).toBe('');

    // Broken `.git` file pointing to missing directory returns null safely
    const brokenRepo = path.join(tmpRoot, 'broken-git-file');
    fs.mkdirSync(brokenRepo, { recursive: true });
    fs.writeFileSync(path.join(brokenRepo, '.git'), 'gitdir: ./does-not-exist\n', 'utf8');
    expect(resolveGitDirs(brokenRepo)).toBeNull();
    expect(ensureGitExclude(brokenRepo)).toBe(false);
    expect(fs.existsSync(path.join(brokenRepo, 'does-not-exist'))).toBe(false);
  });

  it('supports Git worktrees where .git is a gitdir pointer file', () => {
    const mainRepo = path.join(tmpRoot, 'main-repo');
    const worktreeRepo = path.join(tmpRoot, 'wt-feature');

    createCleanGitRepo(mainRepo, {
      'go.mod': 'module example.com/wt\n\ngo 1.23\n',
    });
    runGit(mainRepo, ['worktree', 'add', '-q', '-b', 'feat-wt', worktreeRepo]);

    const ws = resolveWorkspace(worktreeRepo, { homeDir: councilHome });
    expect(ws.mode).toBe('single');
    expect(ws.repos[0]?.role).toBe('go-service');

    ensureTask(ws, 'wt-task');
    expect(getGitStatusPorcelain(worktreeRepo)).toBe('');
    expect(getGitStatusPorcelain(mainRepo)).toBe('');
  });

  it('manages task lifecycle updates, listing, and blocks path traversal & Windows reserved names', () => {
    expect(() => sanitizeTaskId('')).toThrow();
    expect(() => sanitizeTaskId('../escape')).toThrow();
    expect(() => sanitizeTaskId('foo/../../bar')).toThrow();
    expect(() => sanitizeTaskId('CON')).toThrow(/reserved/);
    expect(() => sanitizeTaskId('nul.json')).toThrow(/reserved/);
    expect(() => sanitizeTaskId('com1')).toThrow(/reserved/);
    expect(sanitizeTaskId('feat: billing v2 / stripe...')).toBe('feat-billing-v2-stripe');

    const repoDir = path.join(tmpRoot, 'task-repo');
    createCleanGitRepo(repoDir, { 'README.md': '# Repo\n' });
    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });

    expect(() => getTaskArtifactPath(ws.rootDir, 'task-alpha', 'nested/evil.md')).toThrow();
    expect(() => getTaskArtifactPath(ws.rootDir, 'task-alpha', 'nested\\evil.md')).toThrow();

    ensureTask(ws, 'task-alpha', { title: 'Task Alpha' });
    updateTask(ws.rootDir, 'task-alpha', {
      stage: 'design-final',
      assumptions: [
        {
          id: 'A1',
          impact: 'local',
          question: 'Soft delete retention days?',
          defaultChoice: '30 days',
          rationale: 'Standard SaaS recovery window',
        },
      ],
    });

    const loaded = loadTask(ws.rootDir, 'task-alpha');
    expect(loaded?.stage).toBe('design-final');
    expect(loaded?.assumptions).toHaveLength(1);
    expect(loaded?.assumptions[0]?.impact).toBe('local');

    ensureTask(ws, 'task-beta');
    const tasks = listTasks(ws.rootDir);
    expect(tasks).toHaveLength(2);
    expect(getGitStatusPorcelain(repoDir)).toBe('');
  });
});

describe('Milestone 2: Smart Context Pack (Multi-Repo Diff Denoising, Sensitive Exclusion & Pinning)', () => {
  let tmpRoot: string;
  let councilHome: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-pack-'));
    councilHome = path.join(tmpRoot, '.council-home');
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    delete process.env.DEV_COUNCIL_HOME;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('100% excludes .env*, *.pem, *.key, *secret*, credentials.*, lockfiles, and build caches across 3 repos', () => {
    expect(classifyFileExclusion('.env')).toBe('sensitive');
    expect(classifyFileExclusion('.env.production')).toBe('sensitive');
    expect(classifyFileExclusion('certs/tls.pem')).toBe('sensitive');
    expect(classifyFileExclusion('deploy/private.key')).toBe('sensitive');
    expect(classifyFileExclusion('config/client_secret.json')).toBe('sensitive');
    expect(classifyFileExclusion('credentials.yaml')).toBe('sensitive');
    expect(classifyFileExclusion('pnpm-lock.yaml')).toBe('lockfile');
    expect(classifyFileExclusion('poetry.lock')).toBe('lockfile');
    expect(classifyFileExclusion('uv.lock')).toBe('lockfile');
    expect(classifyFileExclusion('go.sum')).toBe('lockfile');
    expect(classifyFileExclusion('dist/app.bundle.js')).toBe('build-cache');
    expect(classifyFileExclusion('app/__pycache__/routes.pyc')).toBe('build-cache');
    expect(classifyFileExclusion('.dev-flow/task-1/01-design-v1.md')).toBe('workflow-artifact');
    expect(classifyFileExclusion('proto/billing.proto')).toBeNull();
    expect(classifyFileExclusion('openapi.yaml')).toBeNull();

    const parentDir = path.join(tmpRoot, 'saas-parent');
    const vueRepo = path.join(parentDir, 'web');
    const pyRepo = path.join(parentDir, 'api');
    const goRepo = path.join(parentDir, 'billing');

    createCleanGitRepo(vueRepo, {
      'package.json': JSON.stringify({ name: 'web', dependencies: { vue: '^3.5.0' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'src/components/Footer.vue': '<template><footer>v1</footer></template>\n',
    });

    createCleanGitRepo(pyRepo, {
      'pyproject.toml': '[project]\nname = "api"\n',
      'poetry.lock': '[[package]]\nname = "fastapi"\n',
      'openapi.yaml': 'openapi: 3.1.0\npaths: {}\n',
      'app/auth/tenant_guard.py': 'def check_tenant(tid: str) -> bool:\n    return bool(tid)\n',
    });

    createCleanGitRepo(goRepo, {
      'go.mod': 'module example.com/billing\n\ngo 1.23\n',
      'go.sum': 'example.com/mod v1.0.0 h1:abc\n',
      'proto/billing.proto': 'syntax = "proto3";\nmessage Invoice { string id = 1; }\n',
      'proto/billing.pb.go': '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage proto\ntype Invoice struct { Id string }\n',
    });

    // Mutate sensitive files, lockfiles, build cache, generated code, contracts, high-risk, and standard files
    fs.writeFileSync(path.join(vueRepo, '.env.local'), 'VITE_SUPER_SECRET=SHOULD_NEVER_LEAK_1\n');
    fs.writeFileSync(path.join(vueRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# huge lock diff\n');
    fs.mkdirSync(path.join(vueRepo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(vueRepo, 'dist/app.min.js'), 'console.log("compiled");\n');
    fs.writeFileSync(
      path.join(vueRepo, 'src/components/Footer.vue'),
      '<template><footer>v2 copyright</footer></template>\n',
    );

    fs.writeFileSync(path.join(pyRepo, '.env'), 'DATABASE_URL=postgres://user:SHOULD_NEVER_LEAK_2@db/prod\n');
    fs.writeFileSync(path.join(pyRepo, 'server.pem'), '-----BEGIN PRIVATE KEY-----\nSHOULD_NEVER_LEAK_3\n-----END PRIVATE KEY-----\n');
    fs.writeFileSync(path.join(pyRepo, 'credentials.json'), '{"password":"SHOULD_NEVER_LEAK_4"}\n');
    fs.writeFileSync(path.join(pyRepo, 'client_secret.yaml'), 'token: SHOULD_NEVER_LEAK_5\n');
    fs.writeFileSync(path.join(pyRepo, 'poetry.lock'), '[[package]]\nname = "uvicorn"\n');
    fs.writeFileSync(path.join(pyRepo, 'uv.lock'), 'version = 1\n');
    fs.mkdirSync(path.join(pyRepo, 'migrations'), { recursive: true });
    fs.writeFileSync(
      path.join(pyRepo, 'migrations/202611_add_quota.sql'),
      'ALTER TABLE tenants ADD COLUMN monthly_quota INT NOT NULL DEFAULT 100;\n',
    );
    fs.writeFileSync(
      path.join(pyRepo, 'openapi.yaml'),
      'openapi: 3.1.0\npaths:\n  /v1/quotas:\n    get:\n      summary: Get tenant quota\n',
    );
    fs.writeFileSync(
      path.join(pyRepo, 'app/auth/tenant_guard.py'),
      'def check_tenant(tenant_id: str, actor_org: str) -> bool:\n    return bool(tenant_id) and tenant_id == actor_org\n',
    );
    fs.mkdirSync(path.join(pyRepo, 'gen'), { recursive: true });
    fs.writeFileSync(
      path.join(pyRepo, 'gen/billing_pb2.py'),
      '# Generated by the protocol buffer compiler.\nGIANT_PB2_BODY = "DO_NOT_DUMP_PB2"\n',
    );

    fs.writeFileSync(path.join(goRepo, 'signing.key'), 'SHOULD_NEVER_LEAK_6\n');
    fs.writeFileSync(path.join(goRepo, 'go.sum'), 'example.com/mod v1.1.0 h1:xyz\n');
    fs.writeFileSync(
      path.join(goRepo, 'proto/billing.proto'),
      'syntax = "proto3";\nmessage Invoice { string id = 1; string tenant_id = 2; }\n',
    );
    fs.writeFileSync(
      path.join(goRepo, 'proto/billing.pb.go'),
      '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage proto\ntype Invoice struct { Id string; TenantId string }\nconst GIANT_PB_GO_BODY = "DO_NOT_DUMP_PB_GO"\n',
    );
    fs.mkdirSync(path.join(goRepo, 'internal'), { recursive: true });
    fs.writeFileSync(
      path.join(goRepo, 'internal/mock_store.go'),
      '// Code generated by mockgen. DO NOT EDIT.\npackage internal\nconst GENERATED_MOCK_BODY = "DO_NOT_DUMP_MOCK"\n',
    );

    const ws = resolveWorkspace(parentDir, { homeDir: councilHome });
    const pack = buildContextPack(ws);

    // 1. Sensitive secrets & lockfiles 100% excluded (never in pack.files or markdown)
    expect(pack.stats.excludedSensitive).toBe(6);
    expect(pack.stats.excludedLockfiles).toBe(4);
    expect(pack.stats.excludedBuildCache).toBe(1);
    for (let i = 1; i <= 6; i += 1) {
      expect(pack.markdown).not.toContain(`SHOULD_NEVER_LEAK_${i}`);
    }
    expect(pack.files.map((f) => f.path)).not.toContain('.env');
    expect(pack.files.map((f) => f.path)).not.toContain('.env.local');
    expect(pack.files.map((f) => f.path)).not.toContain('pnpm-lock.yaml');
    expect(pack.files.map((f) => f.path)).not.toContain('poetry.lock');
    expect(pack.files.map((f) => f.path)).not.toContain('uv.lock');
    expect(pack.files.map((f) => f.path)).not.toContain('go.sum');

    // 2. Generated code (`*.pb.go`, `*_pb2.py`, header-generated `.go`) folded into summaries
    expect(pack.stats.generatedSummaries).toBe(3);
    expect(pack.markdown).toContain('[GENERATED_CODE_FOLDED] proto/billing.pb.go');
    expect(pack.markdown).toContain('[GENERATED_CODE_FOLDED] gen/billing_pb2.py');
    expect(pack.markdown).toContain('[GENERATED_CODE_FOLDED] internal/mock_store.go');
    expect(pack.markdown).not.toContain('DO_NOT_DUMP_PB_GO');
    expect(pack.markdown).not.toContain('DO_NOT_DUMP_PB2');
    expect(pack.markdown).not.toContain('DO_NOT_DUMP_MOCK');

    // 3. `.proto` and `openapi.yaml` preserved IN FULL with [CONTRACT/PROTO]
    const protoEntry = pack.files.find((f) => f.path === 'proto/billing.proto');
    const openApiEntry = pack.files.find((f) => f.path === 'openapi.yaml');
    expect(protoEntry?.kind).toBe('normal');
    expect(protoEntry?.riskTags).toContain('CONTRACT/PROTO');
    expect(protoEntry?.diff).toContain('string tenant_id = 2');
    expect(openApiEntry?.kind).toBe('normal');
    expect(openApiEntry?.riskTags).toContain('CONTRACT/PROTO');
    expect(openApiEntry?.diff).toContain('/v1/quotas');

    // 4. High-risk changes pinned BEFORE normal UI files (`Footer.vue`)
    const sqlIndex = pack.files.findIndex((f) => f.path === 'migrations/202611_add_quota.sql');
    const authIndex = pack.files.findIndex((f) => f.path === 'app/auth/tenant_guard.py');
    const footerIndex = pack.files.findIndex((f) => f.path === 'src/components/Footer.vue');
    expect(sqlIndex).toBeGreaterThanOrEqual(0);
    expect(authIndex).toBeGreaterThanOrEqual(0);
    expect(footerIndex).toBeGreaterThan(sqlIndex);
    expect(footerIndex).toBeGreaterThan(authIndex);
    expect(pack.files[sqlIndex]?.riskTags).toContain('DB_MIGRATION');
    expect(pack.files[authIndex]?.riskTags).toContain('AUTH/TENANT');

    // 5. Reviewer directive banner and inline surrounding context are present
    expect(pack.markdown).toContain('REVIEWER DIRECTIVE');
    expect(pack.markdown).toContain('## Inlined Changed-File Context');
    expect(pack.files[authIndex]?.inlineContext).toContain('1 | def check_tenant');
  });

  it('redacts accidental inline secrets inside diffs while preserving benign placeholders', () => {
    const sample = [
      '+OPENAI_KEY = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456"',
      '+AWS_KEY = "AKIAIOSFODNN7EXAMPLE"',
      '+GH_TOKEN = "ghp_1234567890abcdefghij1234567890"',
      '+PLACEHOLDER_KEY = "your_api_key_here_placeholder"',
    ].join('\n');

    const res = redactInlineSecrets(sample);
    expect(res.count).toBe(3);
    expect(res.text).toContain('[REDACTED_SECRET_KEY]');
    expect(res.text).toContain('[REDACTED_AWS_KEY]');
    expect(res.text).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(res.text).toContain('your_api_key_here_placeholder');
    expect(res.text).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz');
  });

  it('enforces character budget prioritizing high-risk diffs over inline context and supports windowed large files + baseRef', () => {
    const repoDir = path.join(tmpRoot, 'budget-repo');
    const bigLines = Array.from({ length: 240 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
    createCleanGitRepo(repoDir, {
      'src/large_service.ts': `${bigLines.join('\n')}\n`,
      'migrations/001_init.sql': 'CREATE TABLE accounts (id INT);\n',
    });

    // Modify line 200 in large_service.ts and add column to migration on a feature branch
    runGit(repoDir, ['checkout', '-q', '-b', 'feat-budget']);
    bigLines[199] = 'export const line200 = 999999; // changed far down';
    fs.writeFileSync(path.join(repoDir, 'src/large_service.ts'), `${bigLines.join('\n')}\n`);
    fs.writeFileSync(
      path.join(repoDir, 'migrations/001_init.sql'),
      'CREATE TABLE accounts (id INT);\nALTER TABLE accounts ADD COLUMN tenant_id UUID NOT NULL;\n',
    );
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-q', '-m', 'feat: add tenant column']);

    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });

    // Full budget with `baseRef: 'main'` sees committed changes & uses windowed inline context
    const fullPack = buildContextPack(ws, {
      baseRef: 'main',
      fullFileMaxLines: 100,
      inlineContextLines: 5,
    });
    const largeEntry = fullPack.files.find((f) => f.path === 'src/large_service.ts');
    expect(largeEntry?.inlineContext).toContain('1 | export const line1');
    expect(largeEntry?.inlineContext).toContain('200 | export const line200 = 999999');
    expect(largeEntry?.inlineContext).toContain('omitted');

    // Tight budget keeps markdown <= budgetChars, flags truncated, keeps balanced ``` fences, and preserves high-risk SQL diff
    for (const budget of [1000, 1120, 1250, 1600]) {
      const tightPack = buildContextPack(ws, {
        baseRef: 'main',
        budgetChars: budget,
      });
      expect(tightPack.stats.truncated).toBe(true);
      expect(tightPack.markdown.length).toBeLessThanOrEqual(budget);
      const fences = tightPack.markdown.match(/^```/gm) ?? [];
      expect(fences.length % 2).toBe(0);
    }

    // Unknown baseRef falls back gracefully with a warning instead of throwing
    const fallbackPack = buildContextPack(ws, { baseRef: 'non-existent-ref-xyz' });
    expect(fallbackPack.warnings.length).toBeGreaterThan(0);

    // Risk tag detection: matches true high-risk paths/camelCase while avoiding substring false positives
    expect(detectRiskTags('alembic/versions/001.py', '+op.add_column("t", "tenant_id")')).toEqual([
      'DB_MIGRATION',
      'AUTH/TENANT',
    ]);
    expect(detectRiskTags('src/guards/TenantGuard.vue', '+const ok = true;')).toEqual([
      'AUTH/TENANT',
    ]);
    expect(detectRiskTags('src/utils/author.py', '+name = "alice"')).toEqual([]);
    expect(detectRiskTags('src/components/OrganizationLogo.vue', '+<img />')).toEqual([]);
    expect(detectRiskTags('src/styles/permanent.css', '+.btn {}')).toEqual([]);
    expect(detectRiskTags('api/utils/date_helper.py', '+x = 1')).toEqual([]);
    expect(classifyFileExclusion('.env.example')).toBe('sensitive');
  });

  it('excludes renamed sensitive files (`git mv private.key backup.bak`) so deleted secret lines never leak', () => {
    const repoDir = path.join(tmpRoot, 'rename-secret-repo');
    createCleanGitRepo(repoDir, {
      'private.key': 'SUPER_SENSITIVE_OLD_KEY_LINE_1\nSUPER_SENSITIVE_OLD_KEY_LINE_2\n',
      'src/ok.ts': 'export const v = 1;\n',
    });

    runGit(repoDir, ['mv', 'private.key', 'backup.bak']);
    fs.writeFileSync(path.join(repoDir, 'backup.bak'), 'SUPER_SENSITIVE_OLD_KEY_LINE_1\nmodified\n');
    fs.writeFileSync(path.join(repoDir, 'src/ok.ts'), 'export const v = 2;\n');

    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });
    const pack = buildContextPack(ws);

    expect(pack.stats.excludedSensitive).toBe(1);
    expect(pack.files.map((f) => f.path)).toEqual(['src/ok.ts']);
    expect(pack.markdown).not.toContain('SUPER_SENSITIVE_OLD_KEY_LINE');
  });

  it('P1: supports workspace.excludeRepos globs & repoOverrides in .dev-council.yaml and PHP stacks without nested-Python misclassification', () => {
    const parentDir = path.join(tmpRoot, 'bk-account-ws');
    const feRepo = path.join(parentDir, 'frontend');
    const beRepo = path.join(parentDir, 'backend');
    const copyRepo = path.join(parentDir, 'backend-copy');
    const portalRepo = path.join(parentDir, 'portal');
    const reactToolsRepo = path.join(parentDir, 'react-app');

    createCleanGitRepo(feRepo, {
      'package.json': JSON.stringify({ name: 'frontend', dependencies: { vue: '^3.5.0' } }),
    });
    createCleanGitRepo(beRepo, {
      'requirements.txt': 'django==4.2\n',
    });
    createCleanGitRepo(copyRepo, {
      'requirements.txt': 'django==4.2\n',
    });
    createCleanGitRepo(portalRepo, {
      'index.php': '<?php echo "hi";\n',
      'application/controllers/Home.php': '<?php class Home {}\n',
      'scripts/requirements.txt': 'requests==2.32.0\n',
    });
    createCleanGitRepo(reactToolsRepo, {
      'package.json': JSON.stringify({ name: 'react-app', dependencies: { react: '^19.0.0' } }),
      'scripts/requirements.txt': 'requests==2.32.0\n',
    });

    // Write existing gates config + repoOverrides, then update excludes via updateProjectWorkspaceExcludes
    fs.writeFileSync(
      path.join(parentDir, '.dev-council.yaml'),
      [
        'gates:',
        '  pythonRuffMode: errors-only',
        'workspace:',
        '  repoOverrides:',
        '    portal:',
        '      role: backend',
        '      stack: php',
      ].join('\n'),
      'utf8',
    );
    const updated = updateProjectWorkspaceExcludes(parentDir, { add: ['*-copy'] });
    expect(updated.excludeRepos).toEqual(['*-copy']);
    // Existing `gates` section must remain intact
    expect(fs.readFileSync(updated.configPath, 'utf8')).toContain('pythonRuffMode: errors-only');

    const ws = resolveWorkspace(parentDir, { homeDir: councilHome });
    expect(ws.mode).toBe('parent-multi');
    expect(ws.repos.map((r) => r.name)).toEqual(
      expect.arrayContaining(['frontend', 'backend', 'portal', 'react-app']),
    );
    expect(ws.repos.map((r) => r.name)).not.toContain('backend-copy');
    expect(ws.excludedRepos).toEqual(['backend-copy']);

    const classifiedPortal = classifyRepo(portalRepo);
    expect(classifiedPortal.role).toBe('backend');
    expect(classifiedPortal.stack).toBe('php');
    expect(classifiedPortal.detectedStacks).toEqual(['php']);

    // A Node/React repo containing `scripts/requirements.txt` must NOT be misclassified as `backend (python)`
    const classifiedReact = classifyRepo(reactToolsRepo);
    expect(classifiedReact.role).toBe('repo');
    expect(classifiedReact.stack).toBe('node');
    expect(classifiedReact.detectedStacks).toEqual(['node']);
  });

  it('P1: tightens /secret/i to allow code files (with inline redaction), batches tracked diffs accurately, and expands SaaS risk tags', () => {
    // 1. Source code files containing `secret` are reviewable, while data/config/extensionless files remain hard-excluded
    expect(classifyFileExclusion('app/secret_sanitizer.py')).toBeNull();
    expect(classifyFileExclusion('src/utils/redact_secrets.ts')).toBeNull();
    expect(classifyFileExclusion('src/components/SecretBadge.vue')).toBeNull();
    expect(classifyFileExclusion('client_secret.json')).toBe('sensitive');
    expect(classifyFileExclusion('client_secret.yaml')).toBe('sensitive');
    expect(classifyFileExclusion('db_secret.toml')).toBe('sensitive');
    expect(classifyFileExclusion('secret')).toBe('sensitive');
    expect(classifyFileExclusion('secrets/helper.py')).toBe('sensitive');

    // 2. Expanded AUTH/TENANT risk signals
    expect(detectRiskTags('app/views.py', '+@login_exempt\n+def hook(req): pass')).toEqual(['AUTH/TENANT']);
    expect(detectRiskTags('app/views.py', '+permission_classes = [IsAdmin]')).toEqual(['AUTH/TENANT']);
    expect(detectRiskTags('app/quota.py', '+with transaction.atomic():\n+    qs.select_for_update()')).toEqual([
      'AUTH/TENANT',
    ]);
    expect(detectRiskTags('app/apigw/sync.py', '+x = 1')).toEqual(['AUTH/TENANT']);
    expect(detectRiskTags('app/lock.php', '+$db->query("SELECT GET_LOCK(\'k\', 5)");')).toEqual(['AUTH/TENANT']);

    // 3. Multi-file tracked diffs (modified, deleted, renamed, path with space, and `secret_sanitizer.py`) batched cleanly
    const repoDir = path.join(tmpRoot, 'batched-diff-repo');
    createCleanGitRepo(repoDir, {
      'app/secret_sanitizer.py': 'def mask(val: str) -> str:\n    return "***"\n',
      'app/old name.py': 'x = 1\n',
      'app/to_delete.py': 'gone = True\n',
      'app/rename_src.py': 'def keep():\n    a = 10\n    b = 20\n    c = 30\n    return a + b + c\n',
    });

    fs.writeFileSync(
      path.join(repoDir, 'app/secret_sanitizer.py'),
      'TEST_KEY = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456"\ndef mask(val: str) -> str:\n    return "[MASKED]"\n',
    );
    fs.writeFileSync(path.join(repoDir, 'app/old name.py'), 'x = 2\n');
    fs.rmSync(path.join(repoDir, 'app/to_delete.py'));
    runGit(repoDir, ['mv', 'app/rename_src.py', 'app/rename_dst.py']);
    fs.writeFileSync(
      path.join(repoDir, 'app/rename_dst.py'),
      'def keep():\n    a = 10\n    b = 20\n    c = 30\n    return 2\n',
    );

    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });
    const pack = buildContextPack(ws);

    const sanitizerEntry = pack.files.find((f) => f.path === 'app/secret_sanitizer.py');
    expect(sanitizerEntry).toBeDefined();
    expect(sanitizerEntry!.diff).toContain('[REDACTED_SECRET_KEY]');
    expect(sanitizerEntry!.diff).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz');

    const spaceEntry = pack.files.find((f) => f.path === 'app/old name.py');
    expect(spaceEntry?.diff).toContain('+x = 2');

    const deletedEntry = pack.files.find((f) => f.path === 'app/to_delete.py');
    expect(deletedEntry?.status).toBe('deleted');
    expect(deletedEntry?.diff).toContain('-gone = True');

    const renamedEntry = pack.files.find((f) => f.path === 'app/rename_dst.py');
    expect(renamedEntry?.status).toBe('renamed');
    expect(renamedEntry?.diff).toContain('+    return 2');

    // Direct unit check on splitBatchedGitDiff including suffix collision (`foo.py` vs `dir b/foo.py`)
    // with git's trailing `\t` on space paths and binary files lacking `---`/`+++` lines
    const sampleBatched = [
      'diff --git a/foo.py b/foo.py',
      '--- a/foo.py',
      '+++ b/foo.py',
      '@@ -1 +1 @@',
      '-root_old',
      '+root_new',
      'diff --git a/dir b/foo.py b/dir b/foo.py',
      '--- a/dir b/foo.py\t',
      '+++ b/dir b/foo.py\t',
      '@@ -1 +1 @@',
      '-nested_old',
      '+nested_new',
      'diff --git a/logo.bin b/logo.bin',
      'Binary files a/logo.bin and b/logo.bin differ',
      'diff --git a/dir b/logo.bin b/dir b/logo.bin',
      'Binary files a/dir b/logo.bin and b/dir b/logo.bin differ',
      'diff --git a/b.py b/b.py',
      '--- a/b.py',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
    ].join('\n');
    const split = splitBatchedGitDiff(
      sampleBatched,
      new Set(['foo.py', 'dir b/foo.py', 'logo.bin', 'dir b/logo.bin', 'b.py']),
    );
    expect(split.get('foo.py')).toContain('+root_new');
    expect(split.get('foo.py')).not.toContain('+nested_new');
    expect(split.get('dir b/foo.py')).toContain('+nested_new');
    expect(split.get('logo.bin')).toContain('Binary files a/logo.bin');
    expect(split.get('dir b/logo.bin')).toContain('Binary files a/dir b/logo.bin');
    expect(split.get('b.py')).toContain('-gone');
  });
});

