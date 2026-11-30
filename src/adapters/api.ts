import fs from 'node:fs';
import path from 'node:path';
import {
  classifyFileExclusion,
  normalizePosixPath,
  redactInlineSecrets,
} from '../context-pack.js';
import { canonicalizePath, DEV_FLOW_DIR_NAME, normalizeComparablePath } from '../paths.js';
import type {
  AdapterParsedOutput,
  AdapterTokenUsage,
  ApiProvider,
  ModelDefinition,
  WorkspaceInfo,
} from '../types.js';

export const READ_ONLY_TOOL_NAMES = ['read_file', 'grep_text', 'glob_files'] as const;
export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

const DEFAULT_MAX_TOOL_TURNS = 6;
const MAX_READABLE_FILE_BYTES = 512 * 1024;
const MAX_READ_LINES_PER_CALL = 200;
const MAX_READ_CHARS_PER_CALL = 32 * 1024;
const MAX_GLOB_RESULTS = 200;
const MAX_GREP_MATCHES = 50;
const MAX_GREP_LINE_CHARS = 2000;
const MAX_GREP_SNIPPET_CHARS = 240;
const MAX_WALKED_FILES = 5000;

const READ_ONLY_SYSTEM_GUARDRAIL = [
  'You are a strict read-only architecture and code reviewer invoked by dev-council.',
  'Prefer relying on the inlined Smart Context Pack and design artifacts already provided in the prompt.',
  'Only call `read_file`, `grep_text`, or `glob_files` when a cross-file type, contract, or symbol definition is genuinely missing.',
  'Never request or attempt file modifications or shell execution.',
].join(' ');

export class AdapterHttpError extends Error {
  readonly statusCode: number;
  readonly provider: ApiProvider;
  readonly retryAfterMs?: number;
  readonly bodySnippet: string;

  constructor(options: {
    provider: ApiProvider;
    statusCode: number;
    message: string;
    bodySnippet: string;
    retryAfterMs?: number;
  }) {
    super(options.message);
    this.name = 'AdapterHttpError';
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.bodySnippet = options.bodySnippet;
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
  }
}

interface AllowedRoot {
  label: string;
  rootPath: string;
  multiRepoPrefixed: boolean;
}

interface NormalizedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSubpath(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeComparablePath(path.resolve(candidatePath));
  const normRoot = normalizeComparablePath(path.resolve(rootPath));

  if (process.platform === 'win32') {
    const rel = path.win32.relative(normRoot.toLowerCase(), normCandidate.toLowerCase());
    return rel === '' || (!rel.startsWith('..') && !path.win32.isAbsolute(rel));
  }

  const rel = path.posix.relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel));
}

function hasForbiddenInternalSegment(relPosix: string): boolean {
  const segments = relPosix.split('/').filter(Boolean);
  return segments.some((seg) => {
    const lower = seg.toLowerCase();
    return lower === '.git' || seg === DEV_FLOW_DIR_NAME;
  });
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function buildAllowedRoots(cwd: string, workspace?: WorkspaceInfo): AllowedRoot[] {
  const primaryRoot = canonicalizePath(cwd);
  const roots: AllowedRoot[] = [];
  const seenPaths = new Set<string>();

  const addRoot = (label: string, targetPath: string, multiRepoPrefixed: boolean): void => {
    const canonical = canonicalizePath(targetPath);
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    roots.push({ label, rootPath: canonical, multiRepoPrefixed });
  };

  if (workspace && workspace.repos.length > 1) {
    if (workspace.mode === 'parent-multi') {
      addRoot('workspace', workspace.rootDir, false);
      for (const repo of workspace.repos) {
        addRoot(repo.name, repo.path, true);
      }
      addRoot('cwd', primaryRoot, false);
    } else {
      const wsRootCanonical = canonicalizePath(workspace.rootDir);
      const orderedRepos = [...workspace.repos].sort((a, b) => {
        const aPrimary = isSubpath(primaryRoot, a.path) || canonicalizePath(a.path) === wsRootCanonical;
        const bPrimary = isSubpath(primaryRoot, b.path) || canonicalizePath(b.path) === wsRootCanonical;
        if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
        return 0;
      });
      for (const repo of orderedRepos) {
        addRoot(repo.name, repo.path, true);
      }
      addRoot('workspace', workspace.rootDir, false);
      addRoot('cwd', primaryRoot, false);
    }
  } else if (workspace && workspace.repos.length === 1) {
    addRoot(workspace.repos[0]!.name, workspace.repos[0]!.path, false);
    addRoot('cwd', primaryRoot, false);
  } else {
    addRoot(path.basename(primaryRoot) || 'workspace', primaryRoot, false);
  }

  return roots;
}

/**
 * Selects non-overlapping walk roots so parent-multi workspaces do not scan child repos twice.
 */
function selectNonOverlappingWalkRoots(roots: AllowedRoot[]): AllowedRoot[] {
  const result: AllowedRoot[] = [];
  for (const candidate of roots) {
    const coveredByExisting = result.some(
      (existing) =>
        existing.rootPath !== candidate.rootPath &&
        isSubpath(candidate.rootPath, existing.rootPath),
    );
    if (coveredByExisting) {
      continue;
    }
    // Remove any previously added root that is strictly inside `candidate`
    for (let i = result.length - 1; i >= 0; i -= 1) {
      const prev = result[i]!;
      if (prev.rootPath !== candidate.rootPath && isSubpath(prev.rootPath, candidate.rootPath)) {
        result.splice(i, 1);
      }
    }
    result.push(candidate);
  }
  return result;
}

type ResolvedSafePath =
  | {
      ok: true;
      absPath: string;
      relDisplayPath: string;
      matchedRoot: AllowedRoot;
      stat: fs.Stats;
    }
  | {
      ok: false;
      error: string;
    };

function resolveSafeWorkspacePath(
  rawInputPath: string,
  roots: AllowedRoot[],
  options: { allowDirectory: boolean },
): ResolvedSafePath {
  const primaryRoot = roots[0]!;
  const trimmed = rawInputPath.trim();

  if (trimmed.includes('\0')) {
    return { ok: false, error: '[ACCESS_DENIED] Null bytes in file path are forbidden.' };
  }

  if (!trimmed || trimmed === '.') {
    if (!options.allowDirectory) {
      return { ok: false, error: '[TOOL_ERROR] A target file path is required.' };
    }
    try {
      const stat = fs.statSync(primaryRoot.rootPath);
      return {
        ok: true,
        absPath: primaryRoot.rootPath,
        relDisplayPath: '.',
        matchedRoot: primaryRoot,
        stat,
      };
    } catch {
      return { ok: false, error: '[NOT_FOUND] Workspace root does not exist.' };
    }
  }

  let lexicalTarget: string;
  let lexicalRoot: AllowedRoot | undefined;

  if (path.isAbsolute(trimmed)) {
    lexicalTarget = path.resolve(trimmed);
    lexicalRoot = roots.find((r) => isSubpath(lexicalTarget, r.rootPath));
    if (!lexicalRoot) {
      return {
        ok: false,
        error: `[ACCESS_DENIED] Path "${rawInputPath}" is outside the allowed workspace directories.`,
      };
    }
  } else {
    const normalizedInput = normalizePosixPath(trimmed);
    const segments = normalizedInput.split('/').filter(Boolean);
    const firstSeg = segments[0];

    const primaryCandidate = path.resolve(primaryRoot.rootPath, trimmed);
    const insidePrimary = isSubpath(primaryCandidate, primaryRoot.rootPath);

    // Support linked multi-repo paths like `backend/app/main.py` when `backend` is outside primary cwd
    const namedRepoRoot = firstSeg
      ? roots.find(
          (r) =>
            r.multiRepoPrefixed &&
            r.label.toLowerCase() === firstSeg.toLowerCase() &&
            (!insidePrimary || !fs.existsSync(primaryCandidate)),
        )
      : undefined;

    if (namedRepoRoot) {
      const restRel = segments.slice(1).join('/');
      lexicalRoot = namedRepoRoot;
      lexicalTarget = restRel
        ? path.resolve(namedRepoRoot.rootPath, restRel)
        : namedRepoRoot.rootPath;
    } else {
      lexicalRoot = primaryRoot;
      lexicalTarget = primaryCandidate;
    }

    if (!isSubpath(lexicalTarget, lexicalRoot.rootPath)) {
      return {
        ok: false,
        error: `[ACCESS_DENIED] Path "${rawInputPath}" escapes workspace directory boundary.`,
      };
    }
  }

  const checkRelExclusion = (rel: string, isDir: boolean, labelPrefix: string): string | null => {
    if (!rel || rel === '.') return null;
    if (hasForbiddenInternalSegment(rel)) {
      return `[ACCESS_DENIED] ${labelPrefix} "${rawInputPath}" accesses forbidden internal path.`;
    }
    const reason = classifyFileExclusion(rel) ?? (isDir ? classifyFileExclusion(`${rel}/__probe__`) : null);
    if (reason === 'sensitive') {
      return `[ACCESS_DENIED] ${labelPrefix} "${rawInputPath}" points to a sensitive file or directory.`;
    }
    if (reason !== null) {
      return `[EXCLUDED] ${labelPrefix} "${rawInputPath}" is excluded from review (${reason}).`;
    }
    return null;
  };

  const lexicalRel = normalizePosixPath(path.relative(lexicalRoot.rootPath, lexicalTarget));
  const lexicalDenied = checkRelExclusion(lexicalRel, false, 'Path');
  if (lexicalDenied) {
    return { ok: false, error: lexicalDenied };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(lexicalTarget);
  } catch {
    return { ok: false, error: `[NOT_FOUND] File or directory not found: "${rawInputPath}".` };
  }

  // Canonicalize symlink chain and re-verify BOTH workspace boundary AND file/directory exclusion
  const canonicalTarget = canonicalizePath(lexicalTarget);
  const canonicalRoot = roots.find((r) => isSubpath(canonicalTarget, r.rootPath));
  if (!canonicalRoot) {
    return {
      ok: false,
      error: `[ACCESS_DENIED] Symlink target for "${rawInputPath}" escapes workspace boundary.`,
    };
  }

  let realStat: fs.Stats;
  try {
    realStat = lstat.isSymbolicLink() ? fs.statSync(canonicalTarget) : lstat;
  } catch {
    return { ok: false, error: `[NOT_FOUND] Broken symlink: "${rawInputPath}".` };
  }

  const canonicalRel = normalizePosixPath(path.relative(canonicalRoot.rootPath, canonicalTarget));
  const canonicalDenied = checkRelExclusion(
    canonicalRel,
    realStat.isDirectory(),
    lstat.isSymbolicLink() ? 'Symlink target for' : 'Path',
  );
  if (canonicalDenied) {
    return { ok: false, error: canonicalDenied };
  }

  if (!options.allowDirectory && !realStat.isFile()) {
    return { ok: false, error: `[TOOL_ERROR] Path "${rawInputPath}" is not a regular file.` };
  }

  const relDisplayPath =
    canonicalRoot.multiRepoPrefixed && canonicalRel
      ? `${canonicalRoot.label}/${canonicalRel}`
      : canonicalRel || '.';

  return {
    ok: true,
    absPath: canonicalTarget,
    relDisplayPath,
    matchedRoot: canonicalRoot,
    stat: realStat,
  };
}

function globToRegExp(globPattern: string): RegExp {
  const normalized = normalizePosixPath(globPattern.trim());
  if (!normalized || normalized === '**' || normalized === '**/*') {
    return /^.+$/;
  }

  let regexStr = '^';
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;

    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.+/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }

    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }

    if (ch === '{') {
      const closeIdx = normalized.indexOf('}', i + 1);
      if (closeIdx !== -1) {
        const options = normalized
          .slice(i + 1, closeIdx)
          .split(',')
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        regexStr += `(?:${options.join('|')})`;
        i = closeIdx + 1;
        continue;
      }
    }

    if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }

  regexStr += '$';
  return new RegExp(regexStr, process.platform === 'win32' ? 'i' : '');
}

interface SafeFileCandidate {
  absPath: string;
  relFromSearchRoot: string;
  displayPath: string;
}

function collectSafeWorkspaceFiles(
  searchRootAbs: string,
  enclosingRoot: AllowedRoot,
  allRoots: AllowedRoot[],
  displayPrefix: string,
  budget: { remaining: number },
): SafeFileCandidate[] {
  const collected: SafeFileCandidate[] = [];

  const walk = (currentDir: string): void => {
    if (budget.remaining <= 0) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (budget.remaining <= 0) return;

      // Never follow directory symlinks during recursive walks
      if (entry.isSymbolicLink()) {
        const linkFull = path.join(currentDir, entry.name);
        const resolved = resolveSafeWorkspacePath(linkFull, allRoots, { allowDirectory: false });
        if (resolved.ok && resolved.stat.isFile()) {
          const relFromSearch = normalizePosixPath(path.relative(searchRootAbs, linkFull));
          budget.remaining -= 1;
          collected.push({
            absPath: resolved.absPath,
            relFromSearchRoot: relFromSearch,
            displayPath: displayPrefix ? `${displayPrefix}/${relFromSearch}` : relFromSearch,
          });
        }
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const relFromAllowed = normalizePosixPath(path.relative(enclosingRoot.rootPath, fullPath));

      if (hasForbiddenInternalSegment(relFromAllowed)) {
        continue;
      }

      if (entry.isDirectory()) {
        // Probe `<dir>/probe` so directory-level exclusions (`node_modules`, `secrets`, `dist`, `.dev-flow`) skip whole subtrees immediately
        if (classifyFileExclusion(`${relFromAllowed}/__probe__`) !== null) {
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (classifyFileExclusion(relFromAllowed) !== null) {
        continue;
      }

      const relFromSearch = normalizePosixPath(path.relative(searchRootAbs, fullPath));
      budget.remaining -= 1;
      collected.push({
        absPath: fullPath,
        relFromSearchRoot: relFromSearch,
        displayPath: displayPrefix ? `${displayPrefix}/${relFromSearch}` : relFromSearch,
      });
    }
  };

  walk(searchRootAbs);
  return collected;
}

function executeReadFileTool(args: Record<string, unknown>, roots: AllowedRoot[]): string {
  const rawPath = typeof args.path === 'string' ? args.path : '';
  const resolved = resolveSafeWorkspacePath(rawPath, roots, { allowDirectory: false });
  if (!resolved.ok) {
    return resolved.error;
  }

  if (resolved.stat.size > MAX_READABLE_FILE_BYTES) {
    return `[LARGE_FILE_SKIPPED] "${resolved.relDisplayPath}" exceeds ${MAX_READABLE_FILE_BYTES} bytes.`;
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(resolved.absPath);
  } catch (err) {
    return `[TOOL_ERROR] Failed to read "${resolved.relDisplayPath}": ${(err as Error).message}`;
  }

  if (isBinaryBuffer(buf)) {
    return `[BINARY_FILE] "${resolved.relDisplayPath}" is a binary file and cannot be read as UTF-8 text.`;
  }

  const rawText = buf.toString('utf8');
  const redactedText = redactInlineSecrets(rawText).text;
  const lines = redactedText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  if (lines.length === 0) {
    return `[EMPTY_FILE] ${resolved.relDisplayPath} (0 lines)`;
  }

  const reqStart =
    typeof args.start_line === 'number' && Number.isFinite(args.start_line)
      ? Math.max(1, Math.floor(args.start_line))
      : 1;
  const maxAllowedEnd = Math.min(lines.length, reqStart + MAX_READ_LINES_PER_CALL - 1);
  const reqEnd =
    typeof args.end_line === 'number' && Number.isFinite(args.end_line)
      ? Math.max(reqStart, Math.min(maxAllowedEnd, Math.floor(args.end_line)))
      : maxAllowedEnd;

  const clampedStart = Math.min(reqStart, lines.length);
  const clampedEnd = Math.min(reqEnd, lines.length);

  const numbered: string[] = [];
  let charCount = 0;
  let actualEnd = clampedStart - 1;

  for (let lineNum = clampedStart; lineNum <= clampedEnd; lineNum += 1) {
    const formatted = `${String(lineNum).padStart(4, ' ')} | ${lines[lineNum - 1] ?? ''}`;
    if (charCount + formatted.length > MAX_READ_CHARS_PER_CALL && numbered.length > 0) {
      break;
    }
    numbered.push(formatted);
    charCount += formatted.length + 1;
    actualEnd = lineNum;
  }

  const header = `File: ${resolved.relDisplayPath} (showing lines ${clampedStart}-${actualEnd} of ${lines.length})`;
  return `${header}\n${numbered.join('\n')}`;
}

function resolveScopedCandidates(
  subPath: string,
  roots: AllowedRoot[],
): { ok: true; singleFileDisplay?: string; files: SafeFileCandidate[] } | { ok: false; error: string } {
  const budget = { remaining: MAX_WALKED_FILES };

  if (subPath) {
    const resolved = resolveSafeWorkspacePath(subPath, roots, { allowDirectory: true });
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    if (resolved.stat.isFile()) {
      return {
        ok: true,
        singleFileDisplay: resolved.relDisplayPath,
        files: [
          {
            absPath: resolved.absPath,
            relFromSearchRoot: path.basename(resolved.absPath),
            displayPath: resolved.relDisplayPath,
          },
        ],
      };
    }
    const prefix = resolved.relDisplayPath === '.' ? '' : resolved.relDisplayPath;
    return {
      ok: true,
      files: collectSafeWorkspaceFiles(
        resolved.absPath,
        resolved.matchedRoot,
        roots,
        prefix,
        budget,
      ),
    };
  }

  const files: SafeFileCandidate[] = [];
  const walkRoots = selectNonOverlappingWalkRoots(roots);
  for (const root of walkRoots) {
    const prefix = walkRoots.length > 1 && root.multiRepoPrefixed ? root.label : '';
    files.push(...collectSafeWorkspaceFiles(root.rootPath, root, roots, prefix, budget));
  }
  return { ok: true, files };
}

function executeGlobFilesTool(args: Record<string, unknown>, roots: AllowedRoot[]): string {
  const patternStr =
    typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : '**/*';
  const subPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '';

  let matcher: RegExp;
  let basenameMatcher: RegExp | null = null;
  try {
    matcher = globToRegExp(patternStr);
    if (!patternStr.includes('/')) {
      basenameMatcher = globToRegExp(patternStr);
    }
  } catch (err) {
    return `[TOOL_ERROR] Invalid glob pattern "${patternStr}": ${(err as Error).message}`;
  }

  const scoped = resolveScopedCandidates(subPath, roots);
  if (!scoped.ok) {
    return scoped.error;
  }
  if (scoped.singleFileDisplay) {
    return scoped.singleFileDisplay;
  }

  const matched: string[] = [];
  for (const file of scoped.files) {
    const base = path.posix.basename(file.relFromSearchRoot);
    if (
      matcher.test(file.relFromSearchRoot) ||
      matcher.test(file.displayPath) ||
      (basenameMatcher !== null && basenameMatcher.test(base))
    ) {
      matched.push(file.displayPath);
      if (matched.length >= MAX_GLOB_RESULTS) {
        break;
      }
    }
  }

  if (matched.length === 0) {
    return `No safe reviewable files matched pattern "${patternStr}".`;
  }

  const suffix =
    matched.length >= MAX_GLOB_RESULTS
      ? `\n... (truncated at ${MAX_GLOB_RESULTS} files)`
      : '';
  return `${matched.join('\n')}${suffix}`;
}

const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*?{]/;

function executeGrepTextTool(args: Record<string, unknown>, roots: AllowedRoot[]): string {
  const patternStr = typeof args.pattern === 'string' ? args.pattern : '';
  if (!patternStr.trim()) {
    return '[TOOL_ERROR] A non-empty search "pattern" is required.';
  }
  if (patternStr.length > 200) {
    return '[TOOL_ERROR] Search pattern exceeds maximum length of 200 characters.';
  }

  const isRegex = args.is_regex === true;
  let regex: RegExp | null = null;
  if (isRegex) {
    if (NESTED_QUANTIFIER_RE.test(patternStr)) {
      return `[TOOL_ERROR] Regular expression "${patternStr}" contains nested quantifiers; simplify pattern or set is_regex=false.`;
    }
    try {
      regex = new RegExp(patternStr);
    } catch (err) {
      return `[TOOL_ERROR] Invalid regular expression "${patternStr}": ${(err as Error).message}`;
    }
  }

  const subPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '';
  const scoped = resolveScopedCandidates(subPath, roots);
  if (!scoped.ok) {
    return scoped.error;
  }

  const matches: string[] = [];

  for (const file of scoped.files) {
    if (matches.length >= MAX_GREP_MATCHES) break;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(file.absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_READABLE_FILE_BYTES) {
      continue;
    }

    let buf: Buffer;
    try {
      buf = fs.readFileSync(file.absPath);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) {
      continue;
    }

    // Redact the full file text BEFORE splitting lines so multi-line PEM private keys
    // are scrubbed intact and secret values can never be probed via substring oracle
    const redactedWholeFile = redactInlineSecrets(buf.toString('utf8')).text;
    const lines = redactedWholeFile.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const rawLine = lines[idx]!;
      const boundedLine =
        rawLine.length > MAX_GREP_LINE_CHARS ? rawLine.slice(0, MAX_GREP_LINE_CHARS) : rawLine;
      const hit = regex ? regex.test(boundedLine) : boundedLine.includes(patternStr);
      if (hit) {
        const trimmedLine = boundedLine.trim();
        const snippet =
          trimmedLine.length > MAX_GREP_SNIPPET_CHARS
            ? `${trimmedLine.slice(0, MAX_GREP_SNIPPET_CHARS)}...`
            : trimmedLine;
        matches.push(`${file.displayPath}:${idx + 1}: ${snippet}`);
        if (matches.length >= MAX_GREP_MATCHES) {
          break;
        }
      }
    }
  }

  if (matches.length === 0) {
    return `No matches found for "${patternStr}".`;
  }

  const suffix =
    matches.length >= MAX_GREP_MATCHES
      ? `\n... (truncated at ${MAX_GREP_MATCHES} matches)`
      : '';
  return `${matches.join('\n')}${suffix}`;
}

/**
 * Executes one of the 3 strictly read-only micro-agent tools (`read_file`, `grep_text`, `glob_files`)
 * while enforcing workspace containment, symlink escape checks, `classifyFileExclusion` hard-blocking,
 * and `redactInlineSecrets` output scrubbing.
 */
export function executeReadOnlyToolCall(
  toolName: string,
  toolArgs: Record<string, unknown>,
  options: { cwd: string; workspace?: WorkspaceInfo },
): { output: string; isError: boolean } {
  const roots = buildAllowedRoots(options.cwd, options.workspace);

  switch (toolName) {
    case 'read_file': {
      const output = executeReadFileTool(toolArgs, roots);
      const isError =
        output.startsWith('[ACCESS_DENIED]') ||
        output.startsWith('[EXCLUDED]') ||
        output.startsWith('[NOT_FOUND]') ||
        output.startsWith('[TOOL_ERROR]');
      return { output, isError };
    }
    case 'glob_files': {
      const output = executeGlobFilesTool(toolArgs, roots);
      const isError =
        output.startsWith('[ACCESS_DENIED]') ||
        output.startsWith('[EXCLUDED]') ||
        output.startsWith('[NOT_FOUND]') ||
        output.startsWith('[TOOL_ERROR]');
      return { output, isError };
    }
    case 'grep_text': {
      const output = executeGrepTextTool(toolArgs, roots);
      const isError =
        output.startsWith('[ACCESS_DENIED]') ||
        output.startsWith('[EXCLUDED]') ||
        output.startsWith('[NOT_FOUND]') ||
        output.startsWith('[TOOL_ERROR]');
      return { output, isError };
    }
    default:
      return {
        output: `[ACCESS_DENIED] Unknown or disallowed tool "${toolName}". Allowed read-only tools: ${READ_ONLY_TOOL_NAMES.join(', ')}.`,
        isError: true,
      };
  }
}

const TOOL_SPECS = [
  {
    name: 'read_file',
    description:
      'Read lines from a UTF-8 source file inside the workspace (sensitive files and paths outside workspace are strictly blocked).',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Workspace-relative path to the file to read.',
        },
        start_line: {
          type: 'integer',
          description: 'Optional 1-indexed starting line number (default: 1).',
        },
        end_line: {
          type: 'integer',
          description: 'Optional 1-indexed inclusive ending line number (max 200 lines per call).',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'grep_text',
    description:
      'Search for a literal string or regular expression across non-excluded workspace source files.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Substring or regex pattern to search for.',
        },
        path: {
          type: 'string',
          description: 'Optional workspace-relative directory or file path to scope the search.',
        },
        is_regex: {
          type: 'boolean',
          description: 'Set true to interpret pattern as a regular expression (default: false).',
        },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'glob_files',
    description:
      'List non-excluded workspace file paths matching a glob pattern (e.g. "**/*.go", "src/**/*.vue").',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob pattern to match (default: "**/*").',
        },
        path: {
          type: 'string',
          description: 'Optional workspace-relative subdirectory to list within.',
        },
      },
    },
  },
] as const;

function parseRetryAfterHeader(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(30_000, delta);
    }
  }
  return undefined;
}

async function postJson(
  provider: ApiProvider,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

  const rawText = await response.text();

  if (!response.ok) {
    const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
    const redactedSnippet = redactInlineSecrets(rawText.slice(0, 1000)).text.trim();
    throw new AdapterHttpError({
      provider,
      statusCode: response.status,
      message: `[api:${provider}:HTTP_${response.status}] ${redactedSnippet || response.statusText}`,
      bodySnippet: redactedSnippet,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!isPlainObject(parsed)) {
      throw new Error('Top-level JSON response is not an object.');
    }
    return parsed;
  } catch (err) {
    throw new Error(
      `[api:${provider}:PARSE_ERROR] Invalid JSON response from ${provider}: ${(err as Error).message}`,
    );
  }
}

function resolveOpenAiEndpoint(baseUrl?: string): string {
  const raw = (baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (raw.endsWith('/chat/completions')) {
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      return `${raw}/v1/chat/completions`;
    }
  } catch {
    // Fall through to standard suffix append
  }
  return `${raw}/chat/completions`;
}

function resolveAnthropicEndpoint(baseUrl?: string): string {
  const raw = (baseUrl?.trim() || 'https://api.anthropic.com').replace(/\/+$/, '');
  if (raw.endsWith('/messages')) {
    return raw;
  }
  if (raw.endsWith('/v1')) {
    return `${raw}/messages`;
  }
  return `${raw}/v1/messages`;
}

function resolveGeminiEndpoint(model: string, baseUrl?: string): string {
  const raw = (baseUrl?.trim() || 'https://generativelanguage.googleapis.com/v1beta').replace(
    /\/+$/,
    '',
  );
  const encodedModel = encodeURIComponent(model);
  try {
    const parsed = new URL(raw);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      return `${raw}/v1beta/models/${encodedModel}:generateContent`;
    }
  } catch {
    // Fall through
  }
  return `${raw}/models/${encodedModel}:generateContent`;
}

function accumulateUsage(target: AdapterTokenUsage, delta: AdapterTokenUsage): void {
  if (delta.inputTokens !== undefined) {
    target.inputTokens = (target.inputTokens ?? 0) + delta.inputTokens;
  }
  if (delta.outputTokens !== undefined) {
    target.outputTokens = (target.outputTokens ?? 0) + delta.outputTokens;
  }
  if (delta.thinkingTokens !== undefined) {
    target.thinkingTokens = (target.thinkingTokens ?? 0) + delta.thinkingTokens;
  }
  if (delta.cacheReadTokens !== undefined) {
    target.cacheReadTokens = (target.cacheReadTokens ?? 0) + delta.cacheReadTokens;
  }
  if (delta.totalTokens !== undefined) {
    target.totalTokens = (target.totalTokens ?? 0) + delta.totalTokens;
  } else if (target.inputTokens !== undefined && target.outputTokens !== undefined) {
    target.totalTokens = target.inputTokens + target.outputTokens;
  }
}

async function runOpenAiCompatibleLoop(params: {
  model: string;
  apiKey: string;
  baseUrl?: string;
  prompt: string;
  cwd: string;
  workspace?: WorkspaceInfo;
  maxToolTurns: number;
  signal?: AbortSignal;
}): Promise<AdapterParsedOutput> {
  const endpoint = resolveOpenAiEndpoint(params.baseUrl);
  const toolsPayload = TOOL_SPECS.map((spec) => ({
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    },
  }));

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: READ_ONLY_SYSTEM_GUARDRAIL },
    { role: 'user', content: params.prompt },
  ];

  const totalUsage: AdapterTokenUsage = {};
  let toolRoundsUsed = 0;

  for (let turn = 0; turn <= params.maxToolTurns; turn += 1) {
    const allowTools = turn < params.maxToolTurns;
    const reqBody: Record<string, unknown> = {
      model: params.model,
      messages,
      ...(allowTools
        ? { tools: toolsPayload, tool_choice: 'auto' }
        : toolRoundsUsed > 0
          ? { tools: toolsPayload, tool_choice: 'none' }
          : {}),
    };

    const json = await postJson(
      'openai-compatible',
      endpoint,
      { Authorization: `Bearer ${params.apiKey}` },
      reqBody,
      params.signal,
    );

    if (isPlainObject(json.usage)) {
      accumulateUsage(totalUsage, {
        ...(typeof json.usage.prompt_tokens === 'number'
          ? { inputTokens: json.usage.prompt_tokens }
          : {}),
        ...(typeof json.usage.completion_tokens === 'number'
          ? { outputTokens: json.usage.completion_tokens }
          : {}),
        ...(typeof json.usage.total_tokens === 'number'
          ? { totalTokens: json.usage.total_tokens }
          : {}),
      });
    }

    const choices = Array.isArray(json.choices) ? json.choices : [];
    const firstChoice = isPlainObject(choices[0]) ? choices[0] : undefined;
    const message = firstChoice && isPlainObject(firstChoice.message) ? firstChoice.message : undefined;
    if (!message) {
      throw new Error('[api:openai-compatible] Missing choices[0].message in response.');
    }

    const rawToolCalls = allowTools && Array.isArray(message.tool_calls) ? message.tool_calls : [];

    if (rawToolCalls.length > 0) {
      toolRoundsUsed += 1;
      messages.push(message);

      for (const rawTc of rawToolCalls) {
        if (!isPlainObject(rawTc)) continue;
        const callId = typeof rawTc.id === 'string' ? rawTc.id : `call_${toolRoundsUsed}`;
        const fnObj = isPlainObject(rawTc.function) ? rawTc.function : {};
        const fnName = typeof fnObj.name === 'string' ? fnObj.name : '';
        const rawArgs = typeof fnObj.arguments === 'string' ? fnObj.arguments : '{}';

        let parsedArgs: Record<string, unknown> = {};
        let parseErr: string | undefined;
        try {
          const decoded = JSON.parse(rawArgs || '{}') as unknown;
          if (isPlainObject(decoded)) {
            parsedArgs = decoded;
          } else {
            parseErr = 'Tool arguments must be a JSON object.';
          }
        } catch (err) {
          parseErr = (err as Error).message;
        }

        const toolResult = parseErr
          ? `[TOOL_ERROR] Invalid JSON arguments: ${parseErr}`
          : executeReadOnlyToolCall(fnName, parsedArgs, {
              cwd: params.cwd,
              workspace: params.workspace,
            }).output;

        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: toolResult,
        });
      }

      if (turn + 1 === params.maxToolTurns) {
        messages.push({
          role: 'user',
          content:
            'Read-only tool call budget reached. Produce your complete final review output now based on the gathered context.',
        });
      }
      continue;
    }

    let textContent = '';
    if (typeof message.content === 'string') {
      textContent = message.content.trim();
    } else if (Array.isArray(message.content)) {
      textContent = message.content
        .map((part) => (isPlainObject(part) && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    }

    if (!textContent) {
      throw new Error('[api:openai-compatible] Model returned empty message content.');
    }

    return {
      content: textContent,
      ...(Object.keys(totalUsage).length > 0 ? { usage: totalUsage } : {}),
      metadata: { provider: 'openai-compatible', toolRoundsUsed },
    };
  }

  throw new Error('[api:openai-compatible] Exceeded maximum tool turns without producing a response.');
}

async function runAnthropicLoop(params: {
  model: string;
  apiKey: string;
  baseUrl?: string;
  prompt: string;
  cwd: string;
  workspace?: WorkspaceInfo;
  maxToolTurns: number;
  signal?: AbortSignal;
}): Promise<AdapterParsedOutput> {
  const endpoint = resolveAnthropicEndpoint(params.baseUrl);
  const toolsPayload = TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    input_schema: spec.parameters,
  }));

  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: params.prompt }];
  const totalUsage: AdapterTokenUsage = {};
  let toolRoundsUsed = 0;

  for (let turn = 0; turn <= params.maxToolTurns; turn += 1) {
    const allowTools = turn < params.maxToolTurns;
    // Anthropic Messages API requires `tools` whenever `messages` contain `tool_use`/`tool_result` blocks;
    // disable further calls on the final synthesis turn via `tool_choice: { type: 'none' }`.
    const reqBody: Record<string, unknown> = {
      model: params.model,
      max_tokens: 8192,
      system: READ_ONLY_SYSTEM_GUARDRAIL,
      messages,
      ...(allowTools
        ? { tools: toolsPayload, tool_choice: { type: 'auto' } }
        : toolRoundsUsed > 0
          ? { tools: toolsPayload, tool_choice: { type: 'none' } }
          : {}),
    };

    const json = await postJson(
      'anthropic',
      endpoint,
      {
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01',
      },
      reqBody,
      params.signal,
    );

    if (isPlainObject(json.usage)) {
      accumulateUsage(totalUsage, {
        ...(typeof json.usage.input_tokens === 'number'
          ? { inputTokens: json.usage.input_tokens }
          : {}),
        ...(typeof json.usage.output_tokens === 'number'
          ? { outputTokens: json.usage.output_tokens }
          : {}),
        ...(typeof json.usage.cache_read_input_tokens === 'number'
          ? { cacheReadTokens: json.usage.cache_read_input_tokens }
          : {}),
      });
    }

    const contentBlocks = Array.isArray(json.content) ? json.content : [];
    const toolCalls: NormalizedToolCall[] = [];

    if (allowTools) {
      for (const block of contentBlocks) {
        if (isPlainObject(block) && block.type === 'tool_use') {
          toolCalls.push({
            id: typeof block.id === 'string' ? block.id : `toolu_${toolRoundsUsed}`,
            name: typeof block.name === 'string' ? block.name : '',
            args: isPlainObject(block.input) ? block.input : {},
          });
        }
      }
    }

    if (toolCalls.length > 0) {
      toolRoundsUsed += 1;
      messages.push({ role: 'assistant', content: contentBlocks });

      const toolResults: Array<Record<string, unknown>> = toolCalls.map((call) => {
        const res = executeReadOnlyToolCall(call.name, call.args, {
          cwd: params.cwd,
          workspace: params.workspace,
        });
        return {
          type: 'tool_result',
          tool_use_id: call.id,
          content: res.output,
          ...(res.isError ? { is_error: true } : {}),
        };
      });

      if (turn + 1 === params.maxToolTurns) {
        toolResults.push({
          type: 'text',
          text: 'Read-only tool call budget reached. Produce your complete final review output now.',
        });
      }

      messages.push({ role: 'user', content: toolResults });
      continue;
    }

    const textContent = contentBlocks
      .map((block) =>
        isPlainObject(block) && block.type === 'text' && typeof block.text === 'string'
          ? block.text
          : '',
      )
      .join('')
      .trim();

    if (!textContent) {
      throw new Error('[api:anthropic] Model returned empty text content.');
    }

    return {
      content: textContent,
      ...(Object.keys(totalUsage).length > 0 ? { usage: totalUsage } : {}),
      metadata: { provider: 'anthropic', toolRoundsUsed },
    };
  }

  throw new Error('[api:anthropic] Exceeded maximum tool turns without producing a response.');
}

async function runGeminiLoop(params: {
  model: string;
  apiKey: string;
  baseUrl?: string;
  prompt: string;
  cwd: string;
  workspace?: WorkspaceInfo;
  maxToolTurns: number;
  signal?: AbortSignal;
}): Promise<AdapterParsedOutput> {
  const endpoint = resolveGeminiEndpoint(params.model, params.baseUrl);
  const functionDeclarations = TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
  }));

  const contents: Array<Record<string, unknown>> = [
    { role: 'user', parts: [{ text: params.prompt }] },
  ];
  const totalUsage: AdapterTokenUsage = {};
  let toolRoundsUsed = 0;

  for (let turn = 0; turn <= params.maxToolTurns; turn += 1) {
    const allowTools = turn < params.maxToolTurns;
    const reqBody: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: READ_ONLY_SYSTEM_GUARDRAIL }] },
      contents,
      ...(allowTools
        ? { tools: [{ functionDeclarations }] }
        : toolRoundsUsed > 0
          ? {
              tools: [{ functionDeclarations }],
              toolConfig: { functionCallingConfig: { mode: 'NONE' } },
            }
          : {}),
    };

    const json = await postJson(
      'gemini',
      endpoint,
      { 'x-goog-api-key': params.apiKey },
      reqBody,
      params.signal,
    );

    if (isPlainObject(json.usageMetadata)) {
      accumulateUsage(totalUsage, {
        ...(typeof json.usageMetadata.promptTokenCount === 'number'
          ? { inputTokens: json.usageMetadata.promptTokenCount }
          : {}),
        ...(typeof json.usageMetadata.candidatesTokenCount === 'number'
          ? { outputTokens: json.usageMetadata.candidatesTokenCount }
          : {}),
        ...(typeof json.usageMetadata.thoughtsTokenCount === 'number'
          ? { thinkingTokens: json.usageMetadata.thoughtsTokenCount }
          : {}),
        ...(typeof json.usageMetadata.totalTokenCount === 'number'
          ? { totalTokens: json.usageMetadata.totalTokenCount }
          : {}),
      });
    }

    const candidates = Array.isArray(json.candidates) ? json.candidates : [];
    const firstCandidate = isPlainObject(candidates[0]) ? candidates[0] : undefined;
    const modelContent =
      firstCandidate && isPlainObject(firstCandidate.content) ? firstCandidate.content : undefined;
    const parts = modelContent && Array.isArray(modelContent.parts) ? modelContent.parts : [];

    const functionCalls: Array<{ id?: string; name: string; args: Record<string, unknown> }> = [];
    if (allowTools) {
      for (const part of parts) {
        if (isPlainObject(part) && isPlainObject(part.functionCall)) {
          const fc = part.functionCall;
          functionCalls.push({
            ...(typeof fc.id === 'string' && fc.id.length > 0 ? { id: fc.id } : {}),
            name: typeof fc.name === 'string' ? fc.name : '',
            args: isPlainObject(fc.args) ? fc.args : {},
          });
        }
      }
    }

    if (functionCalls.length > 0 && modelContent) {
      toolRoundsUsed += 1;
      // Preserve complete `modelContent` parts (including Gemini thought signatures)
      contents.push({
        role: 'model',
        parts: modelContent.parts,
      });

      const responseParts: Array<Record<string, unknown>> = functionCalls.map((fc) => {
        const res = executeReadOnlyToolCall(fc.name, fc.args, {
          cwd: params.cwd,
          workspace: params.workspace,
        });
        return {
          functionResponse: {
            ...(fc.id ? { id: fc.id } : {}),
            name: fc.name,
            response: {
              output: res.output,
              is_error: res.isError,
            },
          },
        };
      });

      if (turn + 1 === params.maxToolTurns) {
        responseParts.push({
          text: 'Read-only tool call budget reached. Produce your complete final review output now.',
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts,
      });
      continue;
    }

    const textContent = parts
      .map((part) =>
        isPlainObject(part) && part.thought !== true && typeof part.text === 'string'
          ? part.text
          : '',
      )
      .join('')
      .trim();

    if (!textContent) {
      throw new Error('[api:gemini] Model returned empty candidate text.');
    }

    return {
      content: textContent,
      ...(Object.keys(totalUsage).length > 0 ? { usage: totalUsage } : {}),
      metadata: { provider: 'gemini', toolRoundsUsed },
    };
  }

  throw new Error('[api:gemini] Exceeded maximum tool turns without producing a response.');
}

export function defaultApiKeyEnvForProvider(provider: ApiProvider): string {
  switch (provider) {
    case 'anthropic':
      return 'ANTHROPIC_API_KEY';
    case 'gemini':
      return 'GEMINI_API_KEY';
    case 'openai-compatible':
    default:
      return 'OPENAI_API_KEY';
  }
}

function defaultBaseUrlEnvForProvider(provider: ApiProvider): string {
  switch (provider) {
    case 'anthropic':
      return 'ANTHROPIC_BASE_URL';
    case 'gemini':
      return 'GEMINI_BASE_URL';
    case 'openai-compatible':
    default:
      return 'OPENAI_BASE_URL';
  }
}

function lookupEnvValue(
  overrideEnv: NodeJS.ProcessEnv | undefined,
  key: string,
): string | undefined {
  const findIn = (source: NodeJS.ProcessEnv | undefined): string | undefined => {
    if (!source) return undefined;
    if (source[key] !== undefined) return source[key];
    if (process.platform === 'win32') {
      const upper = key.toUpperCase();
      for (const [k, v] of Object.entries(source)) {
        if (k.toUpperCase() === upper) return v;
      }
    }
    return undefined;
  };
  const fromOverride = findIn(overrideEnv);
  return fromOverride !== undefined ? fromOverride : findIn(process.env);
}

export interface ApiAdapterRunOptions {
  modelId: string;
  modelDef: ModelDefinition;
  prompt: string;
  cwd: string;
  workspace?: WorkspaceInfo;
  maxToolTurns?: number;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/**
 * Invokes an OpenAI-compatible, Anthropic, or Gemini HTTP endpoint via native `fetch`,
 * backed by a turn-limited 3-tool (`read_file`, `grep_text`, `glob_files`) strictly read-only micro-agent.
 */
export async function invokeApiAdapter(
  options: ApiAdapterRunOptions,
): Promise<AdapterParsedOutput> {
  const provider: ApiProvider = options.modelDef.provider ?? 'openai-compatible';

  const apiKeyEnv = options.modelDef.apiKeyEnv?.trim() || defaultApiKeyEnvForProvider(provider);
  const apiKey = lookupEnvValue(options.env, apiKeyEnv)?.trim();
  if (!apiKey) {
    throw new Error(
      `Missing API key for model "${options.modelId}" (provider: ${provider}). Set environment variable "${apiKeyEnv}" or switch back to a subscription CLI model.`,
    );
  }

  const baseUrlEnv = options.modelDef.baseUrlEnv?.trim() || defaultBaseUrlEnvForProvider(provider);
  const baseUrl = lookupEnvValue(options.env, baseUrlEnv)?.trim() || undefined;
  const maxToolTurns = Math.max(
    0,
    Math.floor(options.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS),
  );

  const timeoutController = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort(new Error(`API request timed out after ${options.timeoutMs}ms`));
  }, options.timeoutMs);

  const onCallerAbort = (): void => {
    timeoutController.abort(options.signal?.reason ?? new Error('Aborted by caller'));
  };

  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw new Error('[api:ABORTED] Model invocation was aborted before starting.');
    }
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const commonParams = {
      model: options.modelDef.model,
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      prompt: options.prompt,
      cwd: options.cwd,
      ...(options.workspace ? { workspace: options.workspace } : {}),
      maxToolTurns,
      signal: timeoutController.signal,
    };

    if (provider === 'anthropic') {
      return await runAnthropicLoop(commonParams);
    }
    if (provider === 'gemini') {
      return await runGeminiLoop(commonParams);
    }
    return await runOpenAiCompatibleLoop(commonParams);
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `[api:${provider}:TIMEOUT] Model "${options.modelId}" timed out after ${Math.round(options.timeoutMs / 1000)}s.`,
      );
    }
    if (options.signal?.aborted) {
      throw new Error(`[api:${provider}:ABORTED] Model "${options.modelId}" was cancelled.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onCallerAbort);
    }
  }
}
