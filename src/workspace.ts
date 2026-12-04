import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  atomicWriteFileSync,
  canonicalizePath,
  DEV_FLOW_DIR_NAME,
  getDevFlowDir,
  getWorkspacesRegistryPath,
} from './paths.js';
import type {
  LinkedRepoEntry,
  LinkedWorkspaceGroup,
  ProjectWorkspaceConfig,
  RepoRole,
  TechStack,
  WorkspaceInfo,
  WorkspaceRegistry,
  WorkspaceRepo,
  WorkspaceRepoOverride,
} from './types.js';

const PROJECT_CONFIG_FILENAMES = ['.dev-council.yaml', '.dev-council.yml'];

const VALID_REPO_ROLES: ReadonlySet<RepoRole> = new Set([
  'frontend',
  'backend',
  'go-service',
  'repo',
]);

const VALID_TECH_STACKS: ReadonlySet<TechStack> = new Set([
  'vue',
  'python',
  'go',
  'php',
  'node',
  'other',
]);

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Matches a repository directory name against an exact name or simple glob pattern (`*`, `?`).
 */
export function matchesRepoExcludePattern(repoName: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (!trimmed.includes('*') && !trimmed.includes('?')) {
    return process.platform === 'win32'
      ? repoName.toLowerCase() === trimmed.toLowerCase()
      : repoName === trimmed;
  }
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexStr = `^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`;
  return new RegExp(regexStr, process.platform === 'win32' ? 'i' : '').test(repoName);
}

/**
 * Loads optional workspace topology settings (`workspace.excludeRepos` and `workspace.repoOverrides`)
 * from `.dev-council.yaml` or `.dev-council.yml` in `dirPath`.
 */
export function loadProjectWorkspaceConfig(dirPath: string): ProjectWorkspaceConfig {
  for (const filename of PROJECT_CONFIG_FILENAMES) {
    const fullPath = path.join(dirPath, filename);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const parsed = YAML.parse(fs.readFileSync(fullPath, 'utf8')) as unknown;
      if (!isPlainObject(parsed) || !isPlainObject(parsed.workspace)) {
        return {};
      }
      const ws = parsed.workspace;
      const excludeRepos = Array.isArray(ws.excludeRepos)
        ? Array.from(
            new Set(
              ws.excludeRepos
                .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
                .map((item) => item.trim()),
            ),
          )
        : undefined;

      let repoOverrides: Record<string, WorkspaceRepoOverride> | undefined;
      if (isPlainObject(ws.repoOverrides)) {
        const cleaned: Record<string, WorkspaceRepoOverride> = {};
        for (const [repoKey, rawOverride] of Object.entries(ws.repoOverrides)) {
          const name = repoKey.trim();
          if (!name || !isPlainObject(rawOverride)) continue;
          const entry: WorkspaceRepoOverride = {};
          if (typeof rawOverride.role === 'string' && VALID_REPO_ROLES.has(rawOverride.role as RepoRole)) {
            entry.role = rawOverride.role as RepoRole;
          }
          if (typeof rawOverride.stack === 'string' && VALID_TECH_STACKS.has(rawOverride.stack as TechStack)) {
            entry.stack = rawOverride.stack as TechStack;
          }
          if (entry.role || entry.stack) {
            cleaned[name] = entry;
          }
        }
        if (Object.keys(cleaned).length > 0) {
          repoOverrides = cleaned;
        }
      }

      return {
        ...(excludeRepos && excludeRepos.length > 0 ? { excludeRepos } : {}),
        ...(repoOverrides ? { repoOverrides } : {}),
      };
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Updates `workspace.excludeRepos` inside `<rootDir>/.dev-council.yaml` (or existing `.dev-council.yml`)
 * while preserving any unrelated sections such as `gates`.
 */
export function updateProjectWorkspaceExcludes(
  rootDir: string,
  options: { add?: string[]; remove?: string[] },
): { configPath: string; excludeRepos: string[] } {
  const existingPath = PROJECT_CONFIG_FILENAMES.map((name) => path.join(rootDir, name)).find((p) =>
    fs.existsSync(p),
  );
  const configPath = existingPath ?? path.join(rootDir, PROJECT_CONFIG_FILENAMES[0]!);

  let rootObj: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    const rawText = fs.readFileSync(configPath, 'utf8');
    const parsed = YAML.parse(rawText) as unknown;
    if (isPlainObject(parsed)) {
      rootObj = parsed;
    }
  }

  const wsObj: Record<string, unknown> = isPlainObject(rootObj.workspace)
    ? { ...rootObj.workspace }
    : {};
  const current = Array.isArray(wsObj.excludeRepos)
    ? wsObj.excludeRepos
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : [];

  const nextSet = new Set<string>(current);
  for (const pat of options.add ?? []) {
    const trimmed = pat.trim();
    if (trimmed) nextSet.add(trimmed);
  }
  for (const pat of options.remove ?? []) {
    const trimmed = pat.trim();
    if (trimmed) nextSet.delete(trimmed);
  }

  const nextList = Array.from(nextSet);
  wsObj.excludeRepos = nextList;
  rootObj.workspace = wsObj;

  const doc = new YAML.Document(rootObj);
  atomicWriteFileSync(configPath, doc.toString());
  return { configPath, excludeRepos: nextList };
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
      const resolvedGitDir = path.resolve(repoRoot, match[1].trim());
      if (!isExistingDirectory(resolvedGitDir)) {
        return null;
      }
      gitDir = resolvedGitDir;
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
        const candidateCommon = path.resolve(gitDir, relCommon);
        if (isExistingDirectory(candidateCommon)) {
          commonGitDir = candidateCommon;
        }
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
  atomicWriteFileSync(excludeFilePath, existing + block);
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

function hasPhpApplicationDir(repoRoot: string): boolean {
  const appDir = path.join(repoRoot, 'application');
  if (!isExistingDirectory(appDir)) return false;
  if (
    isExistingDirectory(path.join(appDir, 'controllers')) ||
    isExistingDirectory(path.join(appDir, 'models')) ||
    isExistingDirectory(path.join(appDir, 'views'))
  ) {
    return true;
  }
  try {
    return fs.readdirSync(appDir).some((name) => name.toLowerCase().endsWith('.php'));
  } catch {
    return false;
  }
}

function hasNestedPythonManifest(repoRoot: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIPPED_SCAN_DIRS.has(entry.name)) continue;
    if (!entry.isDirectory()) continue;
    const childDir = path.join(repoRoot, entry.name);
    // Do not inspect nested Git sub-repositories when classifying the enclosing repo
    if (resolveGitDirs(childDir)) continue;
    if (
      fs.existsSync(path.join(childDir, 'pyproject.toml')) ||
      fs.existsSync(path.join(childDir, 'requirements.txt'))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies a Git repository's SaaS role and primary tech stack based on project manifests:
 * - `go.mod` -> `go-service` (`go`)
 * - `pyproject.toml` / `requirements.txt` / `Pipfile` / `setup.py` -> `backend` (`python`)
 * - `package.json` containing `vue` / `@vue/*` / `nuxt` -> `frontend` (`vue`)
 * - `composer.json` / `index.php` / CodeIgniter `application/` -> `backend` (`php`)
 * - 1st-level nested Python manifests (e.g. `scripts/requirements.txt`) -> `python` in `detectedStacks`
 */
export function classifyRepo(
  repoRoot: string,
  roleOverride?: RepoRole,
  stackOverride?: TechStack,
): WorkspaceRepo {
  const canonicalRoot = canonicalizePath(repoRoot);
  const dirs = resolveGitDirs(canonicalRoot);
  if (!dirs) {
    throw new Error(`Not a Git repository: ${repoRoot}`);
  }

  const hasGo = fs.existsSync(path.join(canonicalRoot, 'go.mod'));
  const hasRootPython =
    fs.existsSync(path.join(canonicalRoot, 'pyproject.toml')) ||
    fs.existsSync(path.join(canonicalRoot, 'requirements.txt')) ||
    fs.existsSync(path.join(canonicalRoot, 'Pipfile')) ||
    fs.existsSync(path.join(canonicalRoot, 'setup.py'));
  const hasPhp =
    fs.existsSync(path.join(canonicalRoot, 'composer.json')) ||
    fs.existsSync(path.join(canonicalRoot, 'index.php')) ||
    hasPhpApplicationDir(canonicalRoot);
  const hasNestedPython = !hasRootPython && hasNestedPythonManifest(canonicalRoot);
  const hasPython = hasRootPython || hasNestedPython;
  const pkg = readPackageJsonSafe(canonicalRoot);
  const hasVue = hasVueDependency(pkg);
  const hasNode = pkg !== null;

  const detectedStacks: TechStack[] = [];
  if (hasVue) detectedStacks.push('vue');
  if (hasRootPython) detectedStacks.push('python');
  if (hasGo) detectedStacks.push('go');
  if (hasPhp) detectedStacks.push('php');
  if (hasNestedPython) detectedStacks.push('python');
  if (hasNode && !hasVue) detectedStacks.push('node');
  if (detectedStacks.length === 0) detectedStacks.push('other');

  let role: RepoRole;
  let stack: TechStack;

  if (roleOverride) {
    role = roleOverride;
    if (roleOverride === 'frontend' && hasVue) stack = 'vue';
    else if (roleOverride === 'backend' && hasRootPython) stack = 'python';
    else if (roleOverride === 'backend' && hasPhp) stack = 'php';
    else if (roleOverride === 'backend' && hasPython) stack = 'python';
    else if (roleOverride === 'go-service' && hasGo) stack = 'go';
    else stack = detectedStacks[0]!;
  } else if (hasGo && !hasRootPython && !hasVue && !hasPhp) {
    role = 'go-service';
    stack = 'go';
  } else if (hasRootPython && !hasVue) {
    role = 'backend';
    stack = 'python';
  } else if (hasVue) {
    role = 'frontend';
    stack = 'vue';
  } else if (hasPhp) {
    role = 'backend';
    stack = 'php';
  } else if (hasNestedPython) {
    role = 'backend';
    stack = 'python';
  } else {
    role = 'repo';
    stack = hasNode ? 'node' : 'other';
  }

  if (stackOverride) {
    stack = stackOverride;
    if (!detectedStacks.includes(stackOverride)) {
      detectedStacks.unshift(stackOverride);
    }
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

export interface ScanChildGitReposOptions {
  excludeRepos?: string[];
  repoOverrides?: Record<string, WorkspaceRepoOverride>;
  onExcluded?: (repoName: string) => void;
}

/**
 * Scans 1st-level child directories of `parentDir` for Git repositories,
 * respecting optional `.dev-council.yaml` `workspace.excludeRepos` & `workspace.repoOverrides`.
 */
export function scanChildGitRepos(
  parentDir: string,
  options?: ScanChildGitReposOptions,
): WorkspaceRepo[] {
  const canonicalParent = canonicalizePath(parentDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(canonicalParent, { withFileTypes: true });
  } catch {
    return [];
  }

  const excludePatterns = options?.excludeRepos ?? [];
  const repoOverrides = options?.repoOverrides ?? {};

  const found: WorkspaceRepo[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIPPED_SCAN_DIRS.has(entry.name)) {
      continue;
    }
    const childPath = path.join(canonicalParent, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      isDir = isExistingDirectory(childPath);
    }
    if (!isDir) continue;

    if (!resolveGitDirs(childPath)) {
      continue;
    }

    if (excludePatterns.some((pat) => matchesRepoExcludePattern(entry.name, pat))) {
      options?.onExcluded?.(entry.name);
      continue;
    }

    const override = repoOverrides[entry.name];
    found.push(classifyRepo(childPath, override?.role, override?.stack));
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
      groups: parsed.groups
        .filter((g): g is LinkedWorkspaceGroup => Boolean(g && typeof g === 'object' && typeof g.primaryRoot === 'string'))
        .map((g) => ({
          id: String(g.id),
          name: String(g.name),
          primaryRoot: canonicalizePath(g.primaryRoot),
          repos: Array.isArray(g.repos)
            ? g.repos
                .filter((r): r is LinkedRepoEntry => Boolean(r && typeof r === 'object' && typeof r.path === 'string'))
                .map((r) => ({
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
  const doc = new YAML.Document(registry);
  doc.commentBefore = ' dev-council Linked Multi-Repo Workspace Registry (managed via `council link`)';
  atomicWriteFileSync(registryPath, doc.toString());
  return registryPath;
}

function findMatchingLinkedGroups(
  registry: WorkspaceRegistry,
  candidatePaths: string[],
): LinkedWorkspaceGroup[] {
  const candidateSet = new Set(candidatePaths.map((p) => canonicalizePath(p)));
  return registry.groups.filter(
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
 * Binds scattered multi-repo paths (`council link`) into a persistent workspace group,
 * coalescing any overlapping groups so a repository never belongs to two groups at once,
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
  const matchingGroups = findMatchingLinkedGroups(registry, allCandidatePaths);

  if (matchingGroups.length > 0) {
    const primaryGroup = matchingGroups[0]!;
    // Merge valid repos from all overlapping groups into primaryGroup, preserving explicit overrides
    for (const group of matchingGroups) {
      for (const prevEntry of group.repos) {
        if (!repoEntriesMap.has(prevEntry.path) && resolveGitDirs(prevEntry.path)) {
          repoEntriesMap.set(prevEntry.path, prevEntry);
        }
      }
    }

    primaryGroup.primaryRoot = anchorRoot;
    if (options?.name) {
      primaryGroup.name = options.name;
    }
    primaryGroup.repos = Array.from(repoEntriesMap.values());
    primaryGroup.updatedAt = new Date().toISOString();

    // Remove secondary overlapping groups so no repository has ambiguous membership
    if (matchingGroups.length > 1) {
      const secondaryIds = new Set(matchingGroups.slice(1).map((g) => g.id));
      registry.groups = registry.groups.filter((g) => !secondaryIds.has(g.id));
    }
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
  const clearAll = Boolean(options?.clearAll);
  const targetPaths = options?.targetPaths ?? [];

  if (!clearAll && targetPaths.length === 0) {
    throw new Error(
      'Specify at least one repository path to unlink, or pass `clearAll: true` (`council link --clear`) to remove the entire workspace group.',
    );
  }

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

  if (clearAll) {
    registry.groups.splice(groupIndex, 1);
    saveWorkspaceRegistry(registry, options?.homeDir);
    return true;
  }

  const group = registry.groups[groupIndex]!;
  const toRemove = new Set(
    targetPaths.map((p) => {
      const resolved = path.resolve(cwd, p);
      return findEnclosingGitRoot(resolved) ?? canonicalizePath(resolved);
    }),
  );

  const beforeLen = group.repos.length;
  group.repos = group.repos.filter((entry) => !toRemove.has(entry.path));
  if (group.repos.length === beforeLen) {
    return false;
  }

  if (group.repos.length <= 1) {
    registry.groups.splice(groupIndex, 1);
  } else {
    if (toRemove.has(group.primaryRoot) && group.repos[0]) {
      group.primaryRoot = group.repos[0].path;
    }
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
 * 2. `single`: Current directory or enclosing parent is a single Git repository (prevents submodules inside a repo from dirtying parent status)
 * 3. `parent-multi`: Non-repo parent directory containing 1st-level Git sub-repos (Vue + Python + Go)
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
  const linkedGroup = findMatchingLinkedGroups(registry, candidates)[0];

  if (linkedGroup) {
    const activeRoot = enclosingRepo ?? canonicalCwd;
    const projectWsCfg = loadProjectWorkspaceConfig(activeRoot);
    const repoOverrides = projectWsCfg.repoOverrides ?? {};
    const validRepos: WorkspaceRepo[] = [];
    for (const entry of linkedGroup.repos) {
      if (resolveGitDirs(entry.path)) {
        const repoName = path.basename(canonicalizePath(entry.path));
        const override = repoOverrides[repoName];
        validRepos.push(classifyRepo(entry.path, entry.roleOverride ?? override?.role, override?.stack));
      }
    }
    if (validRepos.length > 0) {
      // `.dev-flow/` always lands in the currently opened primary workspace root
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

  // 2. Single Git repository (at `cwd` or enclosing parent directory, keeping submodules inside a repo clean)
  if (enclosingRepo) {
    const projectWsCfg = loadProjectWorkspaceConfig(enclosingRepo);
    const repoName = path.basename(enclosingRepo);
    const override = projectWsCfg.repoOverrides?.[repoName];
    const workspace: WorkspaceInfo = {
      mode: 'single',
      rootDir: enclosingRepo,
      devFlowDir: getDevFlowDir(enclosingRepo),
      repos: [classifyRepo(enclosingRepo, override?.role, override?.stack)],
    };
    if (ensureExclude) {
      ensureWorkspaceGitExcludes(workspace);
    }
    return workspace;
  }

  // 3. Parent workspace directory containing 1st-level Git sub-repositories (e.g. frontend + backend + go-service)
  const projectWsCfg = loadProjectWorkspaceConfig(canonicalCwd);
  const excludedRepos: string[] = [];
  const childRepos = scanChildGitRepos(canonicalCwd, {
    excludeRepos: projectWsCfg.excludeRepos,
    repoOverrides: projectWsCfg.repoOverrides,
    onExcluded: (name) => excludedRepos.push(name),
  });
  if (childRepos.length > 0 || excludedRepos.length > 0) {
    const workspace: WorkspaceInfo = {
      mode: childRepos.length > 0 ? 'parent-multi' : 'none',
      rootDir: canonicalCwd,
      devFlowDir: getDevFlowDir(canonicalCwd),
      repos: childRepos,
      ...(excludedRepos.length > 0 ? { excludedRepos: excludedRepos.sort() } : {}),
    };
    if (ensureExclude && childRepos.length > 0) {
      ensureWorkspaceGitExcludes(workspace);
    }
    return workspace;
  }

  // 4. Non-Git folder fallback
  return {
    mode: 'none',
    rootDir: canonicalCwd,
    devFlowDir: getDevFlowDir(canonicalCwd),
    repos: [],
  };
}

/**
 * Applies optional task-level `scopedRepos` (from `council start --repos`) to a resolved workspace,
 * returning a scoped `WorkspaceInfo` without altering global workspace topology.
 */
export function applyTaskRepoScope(
  workspace: WorkspaceInfo,
  scopedRepos?: string[],
): { workspace: WorkspaceInfo; warnings: string[] } {
  if (!scopedRepos || scopedRepos.length === 0) {
    return { workspace, warnings: [] };
  }

  const normalizedTargets = Array.from(
    new Set(scopedRepos.map((r) => r.trim()).filter(Boolean)),
  );
  if (normalizedTargets.length === 0) {
    return { workspace, warnings: [] };
  }

  const matchesRepo = (repo: WorkspaceRepo, target: string): boolean => {
    if (process.platform === 'win32') {
      const lower = target.toLowerCase();
      return repo.name.toLowerCase() === lower || repo.id.toLowerCase() === lower;
    }
    return repo.name === target || repo.id === target;
  };

  const matched: WorkspaceRepo[] = [];
  const missing: string[] = [];

  for (const target of normalizedTargets) {
    const hit = workspace.repos.find((r) => matchesRepo(r, target));
    if (hit) {
      if (!matched.some((m) => m.id === hit.id)) {
        matched.push(hit);
      }
    } else {
      missing.push(target);
    }
  }

  const warnings: string[] = [];
  if (missing.length > 0) {
    warnings.push(
      `[TASK_SCOPE_MISSING_REPO] Task scopedRepos references repo(s) not currently in workspace: ${missing.join(', ')}.`,
    );
  }

  if (matched.length === 0) {
    warnings.push(
      '[TASK_SCOPE_EMPTY] None of the task scopedRepos matched workspace repositories; falling back to full workspace scope.',
    );
    return { workspace, warnings };
  }

  return {
    workspace: {
      ...workspace,
      repos: sortAndUniqueRepos(matched),
    },
    warnings,
  };
}
