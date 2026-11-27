import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  ensureGitExclude,
  linkRepositories,
  resolveWorkspace,
  unlinkRepositories,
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

    // Resolve from nested subdirectory
    const nestedCwd = path.join(repoDir, 'src', 'api');
    const ws = resolveWorkspace(nestedCwd, { homeDir: councilHome });

    expect(ws.mode).toBe('single');
    expect(ws.repos).toHaveLength(1);
    expect(ws.repos[0]?.role).toBe('backend');
    expect(ws.repos[0]?.stack).toBe('python');
    expect(ws.repos[0]?.excludeConfigured).toBe(true);

    // Create task and Stage 0 decisions inside `.dev-flow/<task>/`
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

    // Calling ensureGitExclude repeatedly is idempotent and never touches .gitignore
    ensureGitExclude(repoDir);
    ensureGitExclude(repoDir);
    expect(fs.existsSync(path.join(repoDir, '.gitignore'))).toBe(false);

    const excludeContent = fs.readFileSync(
      path.join(repoDir, '.git', 'info', 'exclude'),
      'utf8',
    );
    const occurrences = excludeContent.split(/\r?\n/).filter((l) => l.trim() === '.dev-flow/');
    expect(occurrences).toHaveLength(1);

    // Acceptance criterion: git status must remain completely clean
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

    // Write workflow task artifacts in parent workspace root
    writeDecisions(ws, 'invoice-export', '# Stage 0\n- Async job queue\n');
    expect(fs.existsSync(path.join(parentWorkspace, '.dev-flow', 'invoice-export', 'task.json'))).toBe(
      true,
    );

    // Even if a user later opens an individual child repo and `.dev-flow/` appears inside it,
    // `.git/info/exclude` was already provisioned for all 3 repos.
    fs.mkdirSync(path.join(vueRepo, '.dev-flow', 'local-check'), { recursive: true });
    fs.writeFileSync(path.join(vueRepo, '.dev-flow', 'local-check', 'note.md'), 'temp\n', 'utf8');

    expect(getGitStatusPorcelain(vueRepo)).toBe('');
    expect(getGitStatusPorcelain(pyRepo)).toBe('');
    expect(getGitStatusPorcelain(goRepo)).toBe('');
  });

  it('Layout 3 (Scattered Cross-Directory 3-Repo): binds once via council link, recognizes from any member repo, and keeps all git statuses clean', () => {
    const vueScattered = path.join(tmpRoot, 'disk-a', 'frontend-console');
    const pyScattered = path.join(tmpRoot, 'disk-b', 'services', 'core-backend');
    const goScattered = path.join(tmpRoot, 'disk-c', 'golang', 'metering-svc');

    createCleanGitRepo(vueScattered, {
      'package.json': JSON.stringify({ name: 'console', devDependencies: { '@vue/runtime-core': '^3.5.0' } }),
    });
    createCleanGitRepo(pyScattered, {
      'pyproject.toml': '[project]\nname = "core-backend"\n',
    });
    createCleanGitRepo(goScattered, {
      'go.mod': 'module example.com/metering\n\ngo 1.23\n',
    });

    // Bind once while standing in Python repo
    const linkedFromPy = linkRepositories(
      pyScattered,
      [{ path: vueScattered }, { path: goScattered }],
      { homeDir: councilHome, name: 'cloud-platform' },
    );

    expect(linkedFromPy.mode).toBe('linked');
    expect(linkedFromPy.repos).toHaveLength(3);
    expect(linkedFromPy.repos.map((r) => r.role)).toEqual(['frontend', 'backend', 'go-service']);

    // Create task in Python primary workspace
    ensureTask(linkedFromPy, 'quota-enforcement');
    writeDecisions(linkedFromPy, 'quota-enforcement', '# Decisions\n- Hard cap per tenant\n');

    // Open Vue repo in another session -> zero-config recognizes the exact same 3-repo link group
    // while keeping `.dev-flow` anchored to the currently opened Vue workspace root!
    const resolvedFromVue = resolveWorkspace(vueScattered, { homeDir: councilHome });
    expect(resolvedFromVue.mode).toBe('linked');
    expect(resolvedFromVue.rootDir).toBe(fs.realpathSync(vueScattered));
    expect(resolvedFromVue.repos).toHaveLength(3);

    ensureTask(resolvedFromVue, 'ui-banner');

    // All 3 scattered repositories have completely clean `git status`
    expect(getGitStatusPorcelain(vueScattered)).toBe('');
    expect(getGitStatusPorcelain(pyScattered)).toBe('');
    expect(getGitStatusPorcelain(goScattered)).toBe('');

    // Unlink everything cleanly
    const removed = unlinkRepositories(pyScattered, {
      homeDir: councilHome,
      clearAll: true,
    });
    expect(removed).toBe(true);

    const afterUnlink = resolveWorkspace(pyScattered, { homeDir: councilHome });
    expect(afterUnlink.mode).toBe('single');
    expect(afterUnlink.repos).toHaveLength(1);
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

  it('manages task lifecycle updates, listing, and blocks path traversal slugs', () => {
    expect(() => sanitizeTaskId('')).toThrow();
    expect(() => sanitizeTaskId('../escape')).toThrow();
    expect(() => sanitizeTaskId('foo/../../bar')).toThrow();
    expect(sanitizeTaskId('feat: billing v2 / stripe')).toBe('feat-billing-v2-stripe');

    const repoDir = path.join(tmpRoot, 'task-repo');
    createCleanGitRepo(repoDir, { 'README.md': '# Repo\n' });
    const ws = resolveWorkspace(repoDir, { homeDir: councilHome });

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
