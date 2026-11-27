import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  canonicalizePath,
  DEV_FLOW_DIR_NAME,
  getDevFlowDir,
  getWorkspacesRegistryPath,
} from './paths.js';
import type {
  LinkedRepoEntry,
  LinkedWorkspaceGroup,
  RepoRole,
  TechStack,
  WorkspaceInfo,
  WorkspaceRegistry,
  WorkspaceRepo,
} from './types.js';

const SKIPPED_SCAN_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'vendor',
  'venv',
  '.venv',
  '__pycache__',
  'target',
  DEV_FLOW_DIR_NAME,
]);

const EXCLUDE_MARKER_COMMENT = '# dev-council local workflow artifacts (auto-managed)';
const EXCLUDE_PATTERNS = [`/${DEV_FLOW_DIR_NAME}/`, `${DEV_FLOW_DIR_NAME}/`];

const ROLE_SORT_ORDER: Record<RepoRole, number> = {
  frontend: 0,
  backend: 1,
  'go-service': 2,
  repo: 3,
};

export interface GitDirs {
  gitDir: string;
  commonGitDir: string;
}

/**
 * Resolves `.git` directory paths for both standard Git checkouts and Git worktrees/submodules
 * where `.git` is a text file containing `gitdir: <path>`.
 */
export function resolveGitDirs(repoRoot: string): GitDirs | null {
  const dotGitPath = path.join(repoRoot, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGitPath);
  } catch {
    return null;
  }

  let gitDir: string;
  if (stat.isDirectory()) {
    gitDir = dotGitPath;
  } else if (stat.isFile()) {
    try {
      const raw = fs.readFileSync(dotGitPath, 'utf8');
      const match = raw.match(/^gitdir:\s*(.+)$/m);
      if (!match?.[1]) {
        return null;
      }
      gitDir = path.resolve(repoRoot, match[1].trim());
    } catch {
      return null;
    }
  } else {
    return null;
  }

  let commonGitDir = gitDir;
  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    try {
      const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (relCommon) {
        commonGitDir = path.resolve(gitDir, relCommon);
      }
    } catch {
      // Keep gitDir as commonGitDir
    }
  }

  return { gitDir, commonGitDir };
}

/**
 * Walks upward from `startDir` to locate an enclosing Git repository root.
 * Stops before `$HOME` (unless `startDir` itself is `$HOME`) so a user's `~/.git`
 * dotfiles repository never hijacks unrelated project folders.
 */
export function findEnclosingGitRoot(startDir: string): string | null {
  const startCanonical = canonicalizePath(startDir);
  const homeCanonical = canonicalizePath(os.homedir());

  let current = startCanonical;
  while (true) {
    if (resolveGitDirs(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    if (startCanonical !== homeCanonical && parent === homeCanonical) {
      return null;
    }
    current = parent;
  }
}

interface PackageJsonShape {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function readPackageJsonSafe(repoRoot: string): PackageJsonShape | null {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    return JSON.parse(raw) as PackageJsonShape;
  } catch {
    return null;
  }
}

function hasVueDependency(pkg: PackageJsonShape | null): boolean {
  if (!pkg) return false;
  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
    ...(pkg.peerDependencies ?? {}),
  };
  return Object.keys(allDeps).some(
    (dep) => dep === 'vue' || dep === 'nuxt' || dep.startsWith('@vue/'),
  );
}

export function isDevFlowExcluded(repoRoot: string): boolean {
  const dirs = resolveGitDirs(repoRoot);
  if (!dirs) return false;
  const excludePath = path.join(dirs.commonGitDir, 'info', 'exclude');
  return hasExcludeEntryInFile(excludePath);
}

function hasExcludeEntryInFile(excludeFilePath: string): boolean {
  if (!fs.existsSync(excludeFilePath)) {
    return false;
  }
  try {
    const lines = fs.readFileSync(excludeFilePath, 'utf8').split(/\r?\n/);
    return lines.some((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return false;
      return (
        trimmed === DEV_FLOW_DIR_NAME ||
        trimmed === `${DEV_FLOW_DIR_NAME}/` ||
        trimmed === `/${DEV_FLOW_DIR_NAME}` ||
        trimmed === `/${DEV_FLOW_DIR_NAME}/`
      );
    });
  } catch {
    return false;
  }
}

function ensureExcludeInGitDir(gitInfoRoot: string): boolean {
  const excludeFilePath = path.join(gitInfoRoot, 'info', 'exclude');
  if (hasExcludeEntryInFile(excludeFilePath)) {
    return false;
  }

  fs.mkdirSync(path.dirname(excludeFilePath), { recursive: true });
  let existing = '';
  if (fs.existsSync(excludeFilePath)) {
    existing = fs.readFileSync(excludeFilePath, 'utf8');
  }

  const prefix =
    existing.length === 0
      ? ''
      : existing.endsWith('\n')
        ? '\n'
        : '\n\n';
  const block = `${prefix}${EXCLUDE_MARKER_COMMENT}\n${EXCLUDE_PATTERNS.join('\n')}\n`;
  fs.writeFileSync(excludeFilePath, existing + block, 'utf8');
  return true;
}

/**
 * Ensures `.dev-flow/` is listed in `<repo>/.git/info/exclude` (never touching `.gitignore`).
 * Returns `true` if `repoRoot` is a valid Git repository with `.dev-flow/` excluded.
 */
export function ensureGitExclude(repoRoot: string): boolean {
  const dirs = resolveGitDirs(repoRoot);
  if (!dirs) {
    return false;
  }
  ensureExcludeInGitDir(dirs.commonGitDir);
  if (dirs.gitDir !== dirs.commonGitDir) {
    ensureExcludeInGitDir(dirs.gitDir);
  }
  return true;
}

/**
 * Classifies a Git repository's SaaS role and primary tech stack based on project manifests:
 * - `go.mod` -> `go-service` (`go`)
 * - `pyproject.toml` / `requirements.txt` -> `backend` (`python`)
 * - `package.json` containing `vue` / `@vue/*` / `nuxt` -> `frontend` (`vue`)
 */
export function classifyRepo(repoRoot: string, roleOverride?: RepoRole): WorkspaceRepo {
  const canonicalRoot = canonicalizePath(repoRoot);
  const dirs = resolveGitDirs(canonicalRoot);
  if (!dirs) {
    throw new Error(`Not a Git repository: ${repoRoot}`);
  }

  const hasGo = fs.existsSync(path.join(canonicalRoot, 'go.mod'));
  const hasPython =
    fs.existsSync(path.join(canonicalRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(canonicalRoot, 'requirements.txt')) ||
    fs.existsSync(path.join(canonicalRoot, 'Pipfile')) ||
    fs.existsSync(path.join(canonicalRoot, 'setup.py'));
  const pkg = readPackageJsonSafe(canonicalRoot);
  const hasVue = hasVueDependency(pkg);
  const hasNode = pkg !== null;

  const detectedStacks: TechStack[] = [];
  if (hasVue) detectedStacks.push('vue');
  if (hasPython) detectedStacks.push('python');
  if (hasGo) detectedStacks.push('go');
  if (hasNode && !hasVue) detectedStacks.push('node');
  if (detectedStacks.length === 0) detectedStacks.push('other');

  let role: RepoRole;
  let stack: TechStack;

  if (roleOverride) {
    role = roleOverride;
    if (roleOverride === 'frontend' && hasVue) stack = 'vue';
    else if (roleOverride === 'backend' && hasPython) stack = 'python';
    else if (roleOverride === 'go-service' && hasGo) stack = 'go';
    else stack = detectedStacks[0]!;
  } else if (hasGo && !hasPython && !hasVue) {
    role = 'go-service';
    stack = 'go';
  } else if (hasPython && !hasVue) {
    role = 'backend';
    stack = 'python';
  } else if (hasVue) {
    role = 'frontend';
    stack = 'vue';
  } else if (hasGo) {
    role = 'go-service';
    stack = 'go';
  } else if (hasPython) {
    role = 'backend';
    stack = 'python';
  } else {
    role = 'repo';
    stack = hasNode ? 'node' : 'other';
  }

  const baseName = path.basename(canonicalRoot);

  return {
    id: baseName,
    name: baseName,
    role,
    stack,
    detectedStacks,
    path: canonicalRoot,
    gitDir: dirs.gitDir,
    commonGitDir: dirs.commonGitDir,
    excludeConfigured: isDevFlowExcluded(canonicalRoot),
  };
}

function sortAndUniqueRepos(repos: WorkspaceRepo[]): WorkspaceRepo[] {
  const sorted = [...repos].sort((a, b) => {
    const orderDiff = ROLE_SORT_ORDER[a.role] - ROLE_SORT_ORDER[b.role];
    if (orderDiff !== 0) return orderDiff;
    return a.name.localeCompare(b.name);
  });

  const usedIds = new Set<string>();
  return sorted.map((repo) => {
    let candidateId = repo.id;
    let suffix = 2;
    while (usedIds.has(candidateId)) {
      candidateId = `${repo.id}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidateId);
    return { ...repo, id: candidateId };
  });
}

/**
 * Scans 1st-level child directories of `parentDir` for Git repositories.
 */
export function scanChildGitRepos(parentDir: string): WorkspaceRepo[] {
  const canonicalParent = canonicalizePath(parentDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(canonicalParent, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: WorkspaceRepo[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIPPED_SCAN_DIRS.has(entry.name)) {
      continue;
    }
    const childPath = path.join(canonicalParent, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(childPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    if (resolveGitDirs(childPath)) {
      found.push(classifyRepo(childPath));
    }
  }

  return sortAndUniqueRepos(found);
}

export function loadWorkspaceRegistry(overrideHomeDir?: string): WorkspaceRegistry {
  const registryPath = getWorkspacesRegistryPath(overrideHomeDir);
  if (!fs.existsSync(registryPath)) {
    return { version: 1, groups: [] };
  }
  try {
    const parsed = YAML.parse(fs.readFileSync(registryPath, 'utf8')) as Partial<WorkspaceRegistry> | null;
    if (!parsed || !Array.isArray(parsed.groups)) {
      return { version: 1, groups: [] };
    }
    return {
      version: 1,
      groups: parsed.groups.map((g) => ({
        id: String(g.id),
        name: String(g.name),
        primaryRoot: canonicalizePath(g.primaryRoot),
        repos: Array.isArray(g.repos)
          ? g.repos.map((r) => ({
              path: canonicalizePath(r.path),
              ...(r.roleOverride ? { roleOverride: r.roleOverride } : {}),
            }))
          : [],
        updatedAt: String(g.updatedAt ?? new Date().toISOString()),
      })),
    };
  } catch {
    return { version: 1, groups: [] };
  }
}

export function saveWorkspaceRegistry(
  registry: WorkspaceRegistry,
  overrideHomeDir?: string,
): string {
  const registryPath = getWorkspacesRegistryPath(overrideHomeDir);
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const doc = new YAML.Document(registry);
  doc.commentBefore = ' dev-council Linked Multi-Repo Workspace Registry (managed via `council link`)';
  fs.writeFileSync(registryPath, doc.toString(), 'utf8');
  return registryPath;
}

function findMatchingLinkedGroup(
  registry: WorkspaceRegistry,
  candidatePaths: string[],
): LinkedWorkspaceGroup | undefined {
  const candidateSet = new Set(candidatePaths.map((p) => canonicalizePath(p)));
  return registry.groups.find(
    (group) =>
      candidateSet.has(group.primaryRoot) ||
      group.repos.some((entry) => candidateSet.has(entry.path)),
  );
}

export interface LinkRepoInput {
  path: string;
  roleOverride?: RepoRole;
}

export interface LinkRepositoriesOptions {
  homeDir?: string;
  name?: string;
}

export function ensureWorkspaceGitExcludes(workspace: WorkspaceInfo): void {
  if (resolveGitDirs(workspace.rootDir)) {
    ensureGitExclude(workspace.rootDir);
  }
  for (const repo of workspace.repos) {
    ensureGitExclude(repo.path);
    repo.excludeConfigured = isDevFlowExcluded(repo.path);
  }
}

/**
 * Binds scattered multi-repo paths (`council link`) into a persistent workspace group
 * and immediately configures `.git/info/exclude` across all participating repositories.
 */
export function linkRepositories(
  cwd: string,
  targets: LinkRepoInput[],
  options?: LinkRepositoriesOptions,
): WorkspaceInfo {
  if (targets.length === 0) {
    throw new Error('At least one target repository path must be provided to `council link`.');
  }

  const canonicalCwd = canonicalizePath(cwd);
  const enclosingCurrentRepo = findEnclosingGitRoot(canonicalCwd);
  const anchorRoot = enclosingCurrentRepo ?? canonicalCwd;

  const repoEntriesMap = new Map<string, LinkedRepoEntry>();

  // Automatically include the current workspace repo if `cwd` is inside a Git repo
  if (enclosingCurrentRepo) {
    repoEntriesMap.set(enclosingCurrentRepo, { path: enclosingCurrentRepo });
  }

  for (const target of targets) {
    const resolvedInput = path.resolve(cwd, target.path);
    if (!fs.existsSync(resolvedInput)) {
      throw new Error(`Target repository path does not exist: ${resolvedInput}`);
    }
    const gitRoot = findEnclosingGitRoot(resolvedInput);
    if (!gitRoot) {
      throw new Error(`Target path is not a Git repository: ${resolvedInput}`);
    }
    const existing = repoEntriesMap.get(gitRoot);
    repoEntriesMap.set(gitRoot, {
      path: gitRoot,
      ...(target.roleOverride
        ? { roleOverride: target.roleOverride }
        : existing?.roleOverride
          ? { roleOverride: existing.roleOverride }
          : {}),
    });
  }

  const registry = loadWorkspaceRegistry(options?.homeDir);
  const allCandidatePaths = [anchorRoot, ...Array.from(repoEntriesMap.keys())];
  const existingGroup = findMatchingLinkedGroup(registry, allCandidatePaths);

  if (existingGroup) {
    for (const prevEntry of existingGroup.repos) {
      if (!repoEntriesMap.has(prevEntry.path) && fs.existsSync(prevEntry.path) && resolveGitDirs(prevEntry.path)) {
        repoEntriesMap.set(prevEntry.path, prevEntry);
      }
    }
    existingGroup.primaryRoot = anchorRoot;
    if (options?.name) {
      existingGroup.name = options.name;
    }
    existingGroup.repos = Array.from(repoEntriesMap.values());
    existingGroup.updatedAt = new Date().toISOString();
  } else {
    const groupId = crypto
      .createHash('sha1')
      .update(anchorRoot)
      .digest('hex')
      .slice(0, 10);
    registry.groups.push({
      id: groupId,
      name: options?.name ?? path.basename(anchorRoot),
      primaryRoot: anchorRoot,
      repos: Array.from(repoEntriesMap.values()),
      updatedAt: new Date().toISOString(),
    });
  }

  saveWorkspaceRegistry(registry, options?.homeDir);
  return resolveWorkspace(cwd, { homeDir: options?.homeDir, ensureExclude: true });
}

export function unlinkRepositories(
  cwd: string,
  options?: { homeDir?: string; targetPaths?: string[]; clearAll?: boolean },
): boolean {
  const canonicalCwd = canonicalizePath(cwd);
  const enclosingCurrentRepo = findEnclosingGitRoot(canonicalCwd);
  const candidates = enclosingCurrentRepo ? [canonicalCwd, enclosingCurrentRepo] : [canonicalCwd];

  const registry = loadWorkspaceRegistry(options?.homeDir);
  const groupIndex = registry.groups.findIndex(
    (g) =>
      candidates.includes(g.primaryRoot) ||
      g.repos.some((r) => candidates.includes(r.path)),
  );

  if (groupIndex === -1) {
    return false;
  }

  if (options?.clearAll || !options?.targetPaths || options.targetPaths.length === 0) {
    registry.groups.splice(groupIndex, 1);
    saveWorkspaceRegistry(registry, options?.homeDir);
    return true;
  }

  const group = registry.groups[groupIndex]!;
  const toRemove = new Set(
    options.targetPaths.map((p) => {
      const resolved = path.resolve(cwd, p);
      return findEnclosingGitRoot(resolved) ?? canonicalizePath(resolved);
    }),
  );

  group.repos = group.repos.filter((entry) => !toRemove.has(entry.path));
  if (group.repos.length <= 1) {
    registry.groups.splice(groupIndex, 1);
  } else {
    group.updatedAt = new Date().toISOString();
  }

  saveWorkspaceRegistry(registry, options?.homeDir);
  return true;
}

export interface ResolveWorkspaceOptions {
  homeDir?: string;
  /** Automatically add `.dev-flow/` to `.git/info/exclude` across discovered repos (default: true). */
  ensureExclude?: boolean;
}

/**
 * Zero-config workspace discovery supporting all 3 layouts:
 * 1. `linked`: Scattered multi-repo bound via `council link` (`~/.dev-council/workspaces.yaml`)
 * 2. `single`: Current directory (or enclosing parent) is a single Git repository
 * 3. `parent-multi`: Current directory is a workspace folder containing 1st-level Git sub-repos (Vue + Python + Go)
 */
export function resolveWorkspace(
  cwd: string = process.cwd(),
  options?: ResolveWorkspaceOptions,
): WorkspaceInfo {
  const ensureExclude = options?.ensureExclude ?? true;
  const canonicalCwd = canonicalizePath(cwd);
  const enclosingRepo = findEnclosingGitRoot(canonicalCwd);

  // 1. Check persistent scattered multi-repo registry (`council link`)
  const registry = loadWorkspaceRegistry(options?.homeDir);
  const candidates = enclosingRepo ? [canonicalCwd, enclosingRepo] : [canonicalCwd];
  const linkedGroup = findMatchingLinkedGroup(registry, candidates);

  if (linkedGroup) {
    const validRepos: WorkspaceRepo[] = [];
    for (const entry of linkedGroup.repos) {
      if (fs.existsSync(entry.path) && resolveGitDirs(entry.path)) {
        validRepos.push(classifyRepo(entry.path, entry.roleOverride));
      }
    }
    if (validRepos.length > 0) {
      // `.dev-flow/` always lands in the currently opened primary workspace root
      const activeRoot = enclosingRepo ?? canonicalCwd;
      const workspace: WorkspaceInfo = {
        mode: 'linked',
        rootDir: activeRoot,
        devFlowDir: getDevFlowDir(activeRoot),
        repos: sortAndUniqueRepos(validRepos),
        linkedGroupId: linkedGroup.id,
      };
      if (ensureExclude) {
        ensureWorkspaceGitExcludes(workspace);
      }
      return workspace;
    }
  }

  // 2. Direct single-repo root at `cwd`
  if (resolveGitDirs(canonicalCwd)) {
    const workspace: WorkspaceInfo = {
      mode: 'single',
      rootDir: canonicalCwd,
      devFlowDir: getDevFlowDir(canonicalCwd),
      repos: [classifyRepo(canonicalCwd)],
    };
    if (ensureExclude) {
      ensureWorkspaceGitExcludes(workspace);
    }
    return workspace;
  }

  // 3. Parent workspace directory containing 1st-level Git sub-repositories (e.g. frontend + backend + go-service)
  const childRepos = scanChildGitRepos(canonicalCwd);
  if (childRepos.length > 0) {
    const workspace: WorkspaceInfo = {
      mode: 'parent-multi',
      rootDir: canonicalCwd,
      devFlowDir: getDevFlowDir(canonicalCwd),
      repos: childRepos,
    };
    if (ensureExclude) {
      ensureWorkspaceGitExcludes(workspace);
    }
    return workspace;
  }

  // 4. Subdirectory inside a single Git repository
  if (enclosingRepo) {
    const workspace: WorkspaceInfo = {
      mode: 'single',
      rootDir: enclosingRepo,
      devFlowDir: getDevFlowDir(enclosingRepo),
      repos: [classifyRepo(enclosingRepo)],
    };
    if (ensureExclude) {
      ensureWorkspaceGitExcludes(workspace);
    }
    return workspace;
  }

  // 5. Non-Git folder fallback
  return {
    mode: 'none',
    rootDir: canonicalCwd,
    devFlowDir: getDevFlowDir(canonicalCwd),
    repos: [],
  };
}
