import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {
  classifyFileExclusion,
  isGeneratedFilename,
  listRepoChangedFiles,
  normalizePosixPath,
} from './context-pack.js';
import { killProcessTree, registerChildProcess } from './process-cleanup.js';
import type {
  CustomGateConfig,
  FastGatesOptions,
  FastGatesReport,
  GateLanguage,
  GateResult,
  ProjectGatesConfig,
  WorkspaceInfo,
  WorkspaceRepo,
} from './types.js';

const DEFAULT_GATE_TIMEOUT_SEC = 30;
const MAX_CAPTURED_OUTPUT_CHARS = 256 * 1024;
const PROJECT_CONFIG_FILENAMES = ['.dev-council.yaml', '.dev-council.yml'];

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const PYTHON_VERSION_CHECK_ARGS = [
  '-c',
  'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)',
];

const PYTHON_SYNTAX_CHECK_SCRIPT = [
  'import os, py_compile, sys, tempfile',
  'errors = []',
  'with tempfile.TemporaryDirectory() as tmp:',
  '    for idx, file_path in enumerate(sys.argv[1:]):',
  '        try:',
  '            py_compile.compile(file_path, cfile=os.path.join(tmp, f"{idx}.pyc"), doraise=True)',
  '        except py_compile.PyCompileError as exc:',
  '            errors.append(str(exc))',
  'if errors:',
  '    sys.stderr.write("\\n".join(errors) + "\\n")',
  '    sys.exit(1)',
].join('\n');

interface CommandExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  spawnError?: string;
}

function runSubprocessAsync(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    shell?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): Promise<CommandExecResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: options.shell ?? false,
      env: { ...process.env, ...(options.env ?? {}) },
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const unregister = registerChildProcess(child);

    const timer = setTimeout(() => {
      timedOut = true;
      if (typeof child.pid === 'number') {
        killProcessTree(child.pid, 'SIGKILL');
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdoutTruncated) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stdout.length + text.length > MAX_CAPTURED_OUTPUT_CHARS) {
        stdout += text.slice(0, Math.max(0, MAX_CAPTURED_OUTPUT_CHARS - stdout.length));
        stdout += '\n... [output truncated]';
        stdoutTruncated = true;
      } else {
        stdout += text;
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderrTruncated) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length + text.length > MAX_CAPTURED_OUTPUT_CHARS) {
        stderr += text.slice(0, Math.max(0, MAX_CAPTURED_OUTPUT_CHARS - stderr.length));
        stderr += '\n... [output truncated]';
        stderrTruncated = true;
      } else {
        stderr += text;
      }
    });

    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unregister();
      resolve({
        exitCode,
        stdout: stdout.trim(),
        stderr: spawnError ? `${stderr}\n${spawnError}`.trim() : stderr.trim(),
        durationMs: Date.now() - startedAt,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.once('error', (err) => {
      finish(null, err.message);
    });

    child.once('close', (code) => {
      finish(code);
    });
  });
}

function commandExists(command: string, args: string[], cwd: string): boolean {
  try {
    const res = spawnSync(command, args, {
      cwd,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function isRegularFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function findLocalBinary(repoPath: string, candidates: string[]): string | null {
  for (const rel of candidates) {
    const full = path.join(repoPath, rel);
    if (isRegularFile(full)) {
      return full;
    }
  }
  return null;
}

function resolvePythonExecutable(repoPath: string): string | null {
  const local = findLocalBinary(repoPath, [
    '.venv/bin/python',
    '.venv/bin/python3',
    '.venv/Scripts/python.exe',
    'venv/bin/python',
    'venv/Scripts/python.exe',
  ]);
  if (local && commandExists(local, PYTHON_VERSION_CHECK_ARGS, repoPath)) {
    return local;
  }
  for (const bin of ['python3', 'python']) {
    if (commandExists(bin, PYTHON_VERSION_CHECK_ARGS, repoPath)) {
      return bin;
    }
  }
  return null;
}

function resolveRuffExecutable(repoPath: string): string | null {
  const local = findLocalBinary(repoPath, [
    '.venv/bin/ruff',
    '.venv/Scripts/ruff.exe',
    'venv/bin/ruff',
    'venv/Scripts/ruff.exe',
  ]);
  if (local && commandExists(local, ['--version'], repoPath)) {
    return local;
  }
  if (commandExists('ruff', ['--version'], repoPath)) {
    return 'ruff';
  }
  return null;
}

/**
 * Loads optional project-level gate settings from `.dev-council.yaml` or `.dev-council.yml`.
 */
export function loadProjectGatesConfig(dirPath: string): ProjectGatesConfig {
  for (const filename of PROJECT_CONFIG_FILENAMES) {
    const fullPath = path.join(dirPath, filename);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const parsed = YAML.parse(fs.readFileSync(fullPath, 'utf8')) as {
        gates?: ProjectGatesConfig;
      } | null;
      if (parsed && typeof parsed === 'object' && parsed.gates && typeof parsed.gates === 'object') {
        return {
          disableBuiltin: Array.isArray(parsed.gates.disableBuiltin)
            ? parsed.gates.disableBuiltin
            : [],
          customGates: Array.isArray(parsed.gates.customGates)
            ? parsed.gates.customGates.filter(
                (g): g is CustomGateConfig =>
                  Boolean(g && typeof g.name === 'string' && typeof g.command === 'string'),
              )
            : [],
        };
      }
    } catch {
      // Ignore invalid project config and fall back to built-in fast gates
    }
  }
  return { disableBuiltin: [], customGates: [] };
}

interface TypeScriptCompilerLike {
  transpileModule: (
    input: string,
    transpileOptions: {
      fileName?: string;
      reportDiagnostics?: boolean;
      compilerOptions?: Record<string, unknown>;
    },
  ) => {
    diagnostics?: Array<{
      messageText: string | { messageText: string };
      file?: { getLineAndCharacterOfPosition: (pos: number) => { line: number } };
      start?: number;
    }>;
  };
  flattenDiagnosticMessageText?: (msg: unknown, newLine: string) => string;
}

interface VueCompilerSfcLike {
  parse: (
    source: string,
    options?: { filename?: string },
  ) => {
    descriptor: {
      template: { content: string; loc: { start: { line: number } } } | null;
      script: { content: string; lang?: string; loc: { start: { line: number } } } | null;
      scriptSetup: { content: string; lang?: string; loc: { start: { line: number } } } | null;
    };
    errors: Array<Error | { message: string; loc?: { start?: { line?: number } } }>;
  };
  compileTemplate?: (options: {
    source: string;
    filename: string;
    id: string;
  }) => {
    errors: Array<Error | string | { message: string }>;
  };
}

function tryResolveModuleFromRepo<T>(repoPath: string, pkgName: string): T | null {
  try {
    const repoRequire = createRequire(path.join(repoPath, 'package.json'));
    return repoRequire(pkgName) as T;
  } catch {
    try {
      const fallbackRequire = createRequire(import.meta.url);
      return fallbackRequire(pkgName) as T;
    } catch {
      return null;
    }
  }
}

/**
 * Checks TypeScript syntax (single-file AST parse diagnostics only; never checks cross-file
 * imports or legacy type debt) using the official `typescript` package when available.
 */
export function checkTypeScriptSyntax(
  source: string,
  fileLabel: string,
  repoPath: string,
  lineOffset = 0,
  isTsx = false,
): string[] {
  const ts = tryResolveModuleFromRepo<TypeScriptCompilerLike>(repoPath, 'typescript');
  if (!ts || typeof ts.transpileModule !== 'function') {
    return [];
  }

  const res = ts.transpileModule(source, {
    fileName: isTsx ? `${fileLabel}.tsx` : `${fileLabel}.ts`,
    reportDiagnostics: true,
    compilerOptions: {
      target: 99, // ESNext
      ...(isTsx ? { jsx: 1 } : {}), // JsxEmit.Preserve = 1
    },
  });

  if (!res.diagnostics || res.diagnostics.length === 0) {
    return [];
  }

  return res.diagnostics.map((diag) => {
    const line =
      diag.file && typeof diag.start === 'number'
        ? diag.file.getLineAndCharacterOfPosition(diag.start).line + 1 + lineOffset
        : 1 + lineOffset;
    const msg =
      typeof ts.flattenDiagnosticMessageText === 'function'
        ? ts.flattenDiagnosticMessageText(diag.messageText, ' ')
        : typeof diag.messageText === 'string'
          ? diag.messageText
          : diag.messageText.messageText;
    return `${fileLabel}:${line}: ${msg}`;
  });
}

async function checkPlainJavaScriptSyntax(
  source: string,
  fileLabel: string,
  timeoutMs: number,
): Promise<string[]> {
  const tmpFile = path.join(
    os.tmpdir(),
    `dev-council-chk-${process.pid}-${crypto.randomBytes(4).toString('hex')}.mjs`,
  );
  try {
    fs.writeFileSync(tmpFile, source, 'utf8');
    const res = await runSubprocessAsync(process.execPath, ['--check', tmpFile], {
      cwd: os.tmpdir(),
      timeoutMs,
    });
    if (res.exitCode !== 0) {
      const errMsg = (res.stderr || res.stdout || 'JavaScript syntax error').replaceAll(
        tmpFile,
        fileLabel,
      );
      return [errMsg];
    }
    return [];
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') count += 1;
  }
  return count;
}

/**
 * Finds the matching closing `</script>` or `</style>` while skipping string literals and comments
 * so `const tag = "</script>"` inside `<script>` never prematurely terminates block scanning.
 */
function findScriptOrStyleCloseIndex(
  content: string,
  startIndex: number,
  tag: 'script' | 'style',
): { closeStart: number; closeEnd: number } | null {
  const closeRe = new RegExp(`^</${tag}\\s*>`, 'i');
  let i = startIndex;
  const len = content.length;

  while (i < len) {
    const ch = content[i]!;
    const next = content[i + 1];

    if (tag === 'script' && ch === '/' && next === '/') {
      i += 2;
      while (i < len && content[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(content[i] === '*' && content[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || (tag === 'script' && ch === '`')) {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (content[i] === '\\') {
          i += 2;
          continue;
        }
        if (content[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '<' && next === '/') {
      const m = content.slice(i).match(closeRe);
      if (m) {
        return { closeStart: i, closeEnd: i + m[0].length };
      }
    }
    i += 1;
  }

  return null;
}

function validateFallbackTemplateTags(
  templateContent: string,
  fileLabel: string,
  startLine: number,
): string[] {
  const errors: string[] = [];
  const stack: Array<{ tag: string; line: number }> = [];

  const preserveNewlines = (match: string): string => match.replace(/[^\n]/g, ' ');
  const cleaned = templateContent
    .replace(/<!--[\s\S]*?-->/g, preserveNewlines)
    .replace(/\{\{[\s\S]*?\}\}/g, preserveNewlines);

  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:_-]*)(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*?)?\s*(\/?)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(cleaned)) !== null) {
    const isClosing = match[1] === '/';
    const tagName = match[2]!;
    const isSelfClosing = match[3] === '/';
    const line = startLine + countNewlines(cleaned.slice(0, match.index));

    if (isSelfClosing || VOID_HTML_TAGS.has(tagName.toLowerCase())) {
      continue;
    }

    if (!isClosing) {
      stack.push({ tag: tagName, line });
    } else {
      const top = stack.pop();
      if (!top) {
        errors.push(`${fileLabel}:${line}: Unexpected closing tag </${tagName}> in <template>`);
        return errors;
      }
      if (top.tag !== tagName) {
        errors.push(
          `${fileLabel}:${line}: Mismatched closing tag </${tagName}> (expected </${top.tag}> opened at line ${top.line})`,
        );
        return errors;
      }
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    errors.push(`${fileLabel}:${unclosed.line}: Unclosed <${unclosed.tag}> tag in <template>`);
  }

  return errors;
}

/**
 * Validates a changed `.vue` SFC file:
 * 1. Uses official `@vue/compiler-sfc` from the project's `node_modules` when installed.
 * 2. Falls back to quote/comment-aware top-level block extraction + official `typescript` / `node --check`.
 */
export async function validateVueSfcFile(
  absPath: string,
  relPath: string,
  timeoutMs: number,
  repoPath: string = path.dirname(absPath),
): Promise<string[]> {
  const content = fs.readFileSync(absPath, 'utf8');
  const errors: string[] = [];

  const compilerSfc = tryResolveModuleFromRepo<VueCompilerSfcLike>(repoPath, '@vue/compiler-sfc');
  if (compilerSfc && typeof compilerSfc.parse === 'function') {
    const parsed = compilerSfc.parse(content, { filename: relPath });
    for (const err of parsed.errors) {
      const line = 'loc' in err && err.loc?.start?.line ? err.loc.start.line : 1;
      errors.push(`${relPath}:${line}: ${err.message}`);
    }

    if (parsed.descriptor.template && typeof compilerSfc.compileTemplate === 'function') {
      const tplRes = compilerSfc.compileTemplate({
        source: parsed.descriptor.template.content,
        filename: relPath,
        id: 'council-fast-gate',
      });
      for (const tplErr of tplRes.errors) {
        const msg = typeof tplErr === 'string' ? tplErr : tplErr.message;
        errors.push(`${relPath}: ${msg}`);
      }
    }

    for (const scriptBlock of [parsed.descriptor.script, parsed.descriptor.scriptSetup]) {
      if (!scriptBlock) continue;
      const lang = (scriptBlock.lang ?? 'js').toLowerCase();
      const lineOffset = Math.max(0, scriptBlock.loc.start.line - 1);
      if (lang === 'ts' || lang === 'tsx') {
        errors.push(
          ...checkTypeScriptSyntax(
            scriptBlock.content,
            relPath,
            repoPath,
            lineOffset,
            lang === 'tsx',
          ),
        );
      } else {
        errors.push(...(await checkPlainJavaScriptSyntax(scriptBlock.content, relPath, timeoutMs)));
      }
    }

    return errors;
  }

  // Fallback when `@vue/compiler-sfc` is not installed in repo `node_modules`
  const openTagRe = /^<(template|script|style)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i;
  const strayCloseRe = /^<\/(template|script|style)\s*>/i;

  let i = 0;
  let line = 1;
  const len = content.length;

  while (i < len) {
    if (content.startsWith('<!--', i)) {
      const endComment = content.indexOf('-->', i + 4);
      if (endComment === -1) {
        errors.push(`${relPath}:${line}: Unterminated HTML comment`);
        return errors;
      }
      line += countNewlines(content.slice(i, endComment + 3));
      i = endComment + 3;
      continue;
    }

    const openMatch = content.slice(i).match(openTagRe);
    if (openMatch) {
      const tag = openMatch[1]!.toLowerCase() as 'template' | 'script' | 'style';
      const attrs = openMatch[2] ?? '';
      const openLine = line;
      const contentStart = i + openMatch[0].length;
      const contentStartLine = line + countNewlines(openMatch[0]);

      if (tag === 'template') {
        let depth = 1;
        const nestedTokenRe =
          /<!--[\s\S]*?-->|<(\/?)template\b(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*?)?\s*(\/?)>/gi;
        nestedTokenRe.lastIndex = contentStart;
        let closeStart = -1;
        let closeEnd = -1;
        let m: RegExpExecArray | null;
        while ((m = nestedTokenRe.exec(content)) !== null) {
          if (m[0].startsWith('<!--') || m[2] === '/') continue;
          if (m[1] === '/') {
            depth -= 1;
            if (depth === 0) {
              closeStart = m.index;
              closeEnd = m.index + m[0].length;
              break;
            }
          } else {
            depth += 1;
          }
        }
        if (closeStart === -1) {
          errors.push(`${relPath}:${openLine}: Unclosed <template> block`);
          return errors;
        }
        const tplBody = content.slice(contentStart, closeStart);
        errors.push(...validateFallbackTemplateTags(tplBody, relPath, contentStartLine));
        line += countNewlines(content.slice(i, closeEnd));
        i = closeEnd;
        continue;
      }

      const closed = findScriptOrStyleCloseIndex(content, contentStart, tag);
      if (!closed) {
        errors.push(`${relPath}:${openLine}: Unclosed <${tag}> block`);
        return errors;
      }

      if (tag === 'script') {
        const scriptBody = content.slice(contentStart, closed.closeStart);
        const langMatch = attrs.match(/\blang\s*=\s*["']?([a-z0-9_-]+)["']?/i);
        const lang = langMatch?.[1]?.toLowerCase() ?? 'js';
        if (lang === 'ts' || lang === 'tsx') {
          errors.push(
            ...checkTypeScriptSyntax(
              scriptBody,
              relPath,
              repoPath,
              contentStartLine - 1,
              lang === 'tsx',
            ),
          );
        } else {
          errors.push(...(await checkPlainJavaScriptSyntax(scriptBody, relPath, timeoutMs)));
        }
      }

      line += countNewlines(content.slice(i, closed.closeEnd));
      i = closed.closeEnd;
      continue;
    }

    const strayClose = content.slice(i).match(strayCloseRe);
    if (strayClose) {
      errors.push(`${relPath}:${line}: Stray closing tag </${strayClose[1]}>`);
      return errors;
    }

    if (content[i] === '\n') line += 1;
    i += 1;
  }

  return errors;
}

function findNearestGoModDir(repoRoot: string, relGoFile: string): string | null {
  let current = path.dirname(path.join(repoRoot, relGoFile));
  const resolvedRoot = path.resolve(repoRoot);

  while (true) {
    if (isRegularFile(path.join(current, 'go.mod'))) {
      return current;
    }
    if (path.resolve(current) === resolvedRoot) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function runPythonGate(
  repo: WorkspaceRepo,
  pyFiles: string[],
  timeoutMs: number,
  toolPref: 'auto' | 'ruff' | 'py_compile',
): Promise<GateResult> {
  const startedAt = Date.now();

  if (toolPref === 'auto' || toolPref === 'ruff') {
    const ruffBin = resolveRuffExecutable(repo.path);
    if (ruffBin) {
      const args = ['check', '--no-fix', ...pyFiles];
      const res = await runSubprocessAsync(ruffBin, args, {
        cwd: repo.path,
        timeoutMs,
      });
      const passed = res.exitCode === 0 && !res.timedOut;
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        language: 'python',
        tool: 'ruff',
        command: `${path.basename(ruffBin)} ${args.join(' ')}`,
        files: pyFiles,
        status: passed ? 'passed' : 'failed',
        durationMs: res.durationMs,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        summary: passed
          ? `ruff check passed on ${pyFiles.length} changed Python file(s)`
          : res.timedOut
            ? `ruff check timed out after ${timeoutMs}ms`
            : `ruff check failed on changed Python file(s)`,
      };
    }
    if (toolPref === 'ruff') {
      return {
        repoId: repo.id,
        repoName: repo.name,
        repoPath: repo.path,
        language: 'python',
        tool: 'ruff',
        command: 'ruff check',
        files: pyFiles,
        status: 'skipped',
        durationMs: Date.now() - startedAt,
        exitCode: null,
        stdout: '',
        stderr: '',
        summary: 'ruff not found on PATH; skipped',
      };
    }
  }

  const pyBin = resolvePythonExecutable(repo.path);
  if (!pyBin) {
    return {
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      language: 'python',
      tool: 'py_compile',
      command: 'python -m py_compile',
      files: pyFiles,
      status: 'skipped',
      durationMs: Date.now() - startedAt,
      exitCode: null,
      stdout: '',
      stderr: '',
      summary: 'Neither ruff nor python3/python found on PATH; skipped Python fast gate',
    };
  }

  const args = ['-B', '-c', PYTHON_SYNTAX_CHECK_SCRIPT, ...pyFiles];
  const res = await runSubprocessAsync(pyBin, args, {
    cwd: repo.path,
    timeoutMs,
    env: { PYTHONDONTWRITEBYTECODE: '1' },
  });
  const passed = res.exitCode === 0 && !res.timedOut;

  return {
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    language: 'python',
    tool: 'py_compile',
    command: `${path.basename(pyBin)} py_compile ${pyFiles.join(' ')}`,
    files: pyFiles,
    status: passed ? 'passed' : 'failed',
    durationMs: res.durationMs,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    summary: passed
      ? `py_compile passed on ${pyFiles.length} changed Python file(s)`
      : res.timedOut
        ? `py_compile timed out after ${timeoutMs}ms`
        : `py_compile detected syntax error(s) in changed Python file(s)`,
  };
}

async function runGoGate(
  repo: WorkspaceRepo,
  goFiles: string[],
  timeoutMs: number,
): Promise<GateResult> {
  const startedAt = Date.now();
  const hasGoBin = commandExists('go', ['version'], repo.path);
  if (!hasGoBin) {
    return {
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      language: 'go',
      tool: 'go vet',
      command: 'go vet',
      files: goFiles,
      status: 'skipped',
      durationMs: Date.now() - startedAt,
      exitCode: null,
      stdout: '',
      stderr: '',
      summary: 'go toolchain not found on PATH; skipped Go fast gate',
    };
  }

  // Group changed `.go` files by their nearest enclosing `go.mod` directory (supports nested Go modules)
  const modulePkgs = new Map<string, Set<string>>();
  const unmoduledFiles: string[] = [];

  for (const relFile of goFiles) {
    const modDir = findNearestGoModDir(repo.path, relFile);
    if (!modDir) {
      unmoduledFiles.push(relFile);
      continue;
    }
    const absFileDir = path.dirname(path.join(repo.path, relFile));
    const relPkg = normalizePosixPath(path.relative(modDir, absFileDir));
    const pkgSpec = !relPkg || relPkg === '.' ? '.' : `./${relPkg}`;
    if (!modulePkgs.has(modDir)) {
      modulePkgs.set(modDir, new Set<string>());
    }
    modulePkgs.get(modDir)!.add(pkgSpec);
  }

  const commandsRun: string[] = [];
  const stdouts: string[] = [];
  const stderrs: string[] = [];
  let allPassed = true;
  let lastExitCode: number | null = 0;
  let anyTimedOut = false;

  for (const [modDir, pkgSet] of modulePkgs.entries()) {
    const pkgArgs = Array.from(pkgSet).sort();
    const args = ['vet', ...pkgArgs];
    commandsRun.push(`go ${args.join(' ')}`);
    const res = await runSubprocessAsync('go', args, { cwd: modDir, timeoutMs });
    if (res.stdout) stdouts.push(res.stdout);
    if (res.stderr) stderrs.push(res.stderr);
    if (res.timedOut) anyTimedOut = true;
    if (res.exitCode !== 0 || res.timedOut) {
      allPassed = false;
      lastExitCode = res.exitCode;
    }
  }

  if (unmoduledFiles.length > 0) {
    const args = ['vet', ...unmoduledFiles];
    commandsRun.push(`go ${args.join(' ')}`);
    const res = await runSubprocessAsync('go', args, { cwd: repo.path, timeoutMs });
    if (res.stdout) stdouts.push(res.stdout);
    if (res.stderr) stderrs.push(res.stderr);
    if (res.timedOut) anyTimedOut = true;
    if (res.exitCode !== 0 || res.timedOut) {
      allPassed = false;
      lastExitCode = res.exitCode;
    }
  }

  return {
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    language: 'go',
    tool: 'go vet',
    command: commandsRun.join(' && '),
    files: goFiles,
    status: allPassed ? 'passed' : 'failed',
    durationMs: Date.now() - startedAt,
    exitCode: allPassed ? 0 : lastExitCode,
    stdout: stdouts.join('\n'),
    stderr: stderrs.join('\n'),
    summary: allPassed
      ? `go vet passed on changed Go package(s)`
      : anyTimedOut
        ? `go vet timed out after ${timeoutMs}ms`
        : `go vet reported issue(s) in changed Go package(s)`,
  };
}

async function runVueGate(
  repo: WorkspaceRepo,
  vueFiles: string[],
  timeoutMs: number,
): Promise<GateResult> {
  const startedAt = Date.now();
  const allErrors: string[] = [];

  for (const relFile of vueFiles) {
    const absPath = path.join(repo.path, relFile);
    const fileErrors = await validateVueSfcFile(absPath, relFile, timeoutMs, repo.path);
    allErrors.push(...fileErrors);
  }

  const passed = allErrors.length === 0;
  return {
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    language: 'vue',
    tool: 'vue-sfc-syntax',
    command: `vue-sfc-syntax ${vueFiles.join(' ')}`,
    files: vueFiles,
    status: passed ? 'passed' : 'failed',
    durationMs: Date.now() - startedAt,
    exitCode: passed ? 0 : 1,
    stdout: '',
    stderr: allErrors.join('\n'),
    summary: passed
      ? `Vue SFC syntax check passed on ${vueFiles.length} changed file(s)`
      : `Vue SFC syntax check failed (${allErrors.length} error(s))`,
  };
}

function isSafeShellPathToken(arg: string): boolean {
  if (/[\r\n\0]/.test(arg)) return false;
  if (process.platform === 'win32' && /[%&|^<>!]/.test(arg)) return false;
  return true;
}

function quoteShellArg(arg: string): string {
  if (process.platform === 'win32') {
    return `"${arg.replace(/"/g, '""')}"`;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

async function runCustomGate(
  repo: WorkspaceRepo,
  gate: CustomGateConfig,
  changedFiles: string[],
  defaultTimeoutSec: number,
): Promise<GateResult | null> {
  if (gate.repo && gate.repo !== repo.name && gate.repo !== repo.id) {
    return null;
  }
  if (gate.stack && gate.stack !== repo.stack) {
    return null;
  }

  const matchingFiles =
    gate.extensions && gate.extensions.length > 0
      ? changedFiles.filter((f) =>
          gate.extensions!.some((ext) => f.toLowerCase().endsWith(ext.toLowerCase())),
        )
      : changedFiles;

  if (gate.extensions && gate.extensions.length > 0 && matchingFiles.length === 0) {
    return {
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      language: 'custom',
      tool: gate.name,
      command: gate.command,
      files: [],
      status: 'skipped',
      durationMs: 0,
      exitCode: null,
      stdout: '',
      stderr: '',
      summary: `Custom gate "${gate.name}" skipped (no changed files matched ${gate.extensions.join(', ')})`,
    };
  }

  const usesShellPlaceholders =
    gate.command.includes('{files}') || gate.command.includes('{packages}');
  if (usesShellPlaceholders && !matchingFiles.every(isSafeShellPathToken)) {
    return {
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      language: 'custom',
      tool: gate.name,
      command: gate.command,
      files: matchingFiles,
      status: 'failed',
      durationMs: 0,
      exitCode: 1,
      stdout: '',
      stderr: 'Refused to interpolate changed file path containing unsafe shell control characters; read DEV_COUNCIL_CHANGED_FILES env var instead.',
      summary: `Custom gate "${gate.name}" blocked unsafe shell path characters`,
    };
  }

  const pkgDirs = Array.from(
    new Set(
      matchingFiles.map((f) => {
        const dir = path.posix.dirname(normalizePosixPath(f));
        return dir === '.' ? '.' : `./${dir}`;
      }),
    ),
  );

  const interpolated = gate.command
    .replaceAll('{files}', matchingFiles.map(quoteShellArg).join(' '))
    .replaceAll('{packages}', pkgDirs.map(quoteShellArg).join(' '));

  const timeoutMs = Math.max(1, gate.timeoutSec ?? defaultTimeoutSec) * 1000;
  const res = await runSubprocessAsync(interpolated, [], {
    cwd: repo.path,
    timeoutMs,
    shell: true,
    env: {
      DEV_COUNCIL_CHANGED_FILES: matchingFiles.join('\n'),
    },
  });
  const passed = res.exitCode === 0 && !res.timedOut;

  return {
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    language: 'custom',
    tool: gate.name,
    command: interpolated,
    files: matchingFiles,
    status: passed ? 'passed' : 'failed',
    durationMs: res.durationMs,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    summary: passed
      ? `Custom gate "${gate.name}" passed`
      : res.timedOut
        ? `Custom gate "${gate.name}" timed out after ${timeoutMs}ms`
        : `Custom gate "${gate.name}" failed (exit ${res.exitCode ?? 'err'})`,
  };
}

/**
 * Executes incremental sub-second/few-second static checks strictly against changed files
 * (Python / Go / Vue + optional `.dev-council.yaml` custom gates) so untouched legacy debt never blocks.
 */
export async function runFastGates(
  workspace: WorkspaceInfo,
  options?: FastGatesOptions,
): Promise<FastGatesReport> {
  if (options?.skipGates) {
    return {
      skipped: true,
      passed: true,
      durationMs: 0,
      results: [],
      summary: 'Fast gates skipped (--skip-gates).',
    };
  }

  const startedAt = Date.now();
  const timeoutSec = Math.max(1, options?.timeoutSec ?? DEFAULT_GATE_TIMEOUT_SEC);
  const timeoutMs = timeoutSec * 1000;
  const pythonTool = options?.pythonTool ?? 'auto';

  const workspaceProjectCfg = loadProjectGatesConfig(workspace.rootDir);
  const results: GateResult[] = [];

  for (const repo of workspace.repos) {
    const { files: rawChanged } = listRepoChangedFiles(repo.path, {
      baseRef: options?.baseRef,
      includeUntracked: true,
    });

    const changedFiles = rawChanged
      .filter((entry) => entry.status !== 'deleted')
      .map((entry) => entry.path)
      .filter((relPath) => {
        if (classifyFileExclusion(relPath)) return false;
        if (isGeneratedFilename(relPath)) return false;
        return isRegularFile(path.join(repo.path, relPath));
      });

    const repoProjectCfg =
      repo.path !== workspace.rootDir
        ? loadProjectGatesConfig(repo.path)
        : { disableBuiltin: [], customGates: [] };

    const disabledBuiltin = new Set<GateLanguage>([
      ...(workspaceProjectCfg.disableBuiltin ?? []),
      ...(repoProjectCfg.disableBuiltin ?? []),
    ]);

    const pyFiles = changedFiles.filter((f) => /\.py$/i.test(f));
    const goFiles = changedFiles.filter((f) => /\.go$/i.test(f));
    const vueFiles = changedFiles.filter((f) => /\.vue$/i.test(f));

    if (pyFiles.length > 0 && !disabledBuiltin.has('python')) {
      results.push(await runPythonGate(repo, pyFiles, timeoutMs, pythonTool));
    }

    if (goFiles.length > 0 && !disabledBuiltin.has('go')) {
      results.push(await runGoGate(repo, goFiles, timeoutMs));
    }

    if (vueFiles.length > 0 && !disabledBuiltin.has('vue')) {
      results.push(await runVueGate(repo, vueFiles, timeoutMs));
    }

    const customGates: CustomGateConfig[] = [
      ...(workspaceProjectCfg.customGates ?? []),
      ...(repoProjectCfg.customGates ?? []),
      ...(options?.customGates ?? []),
    ];

    for (const gate of customGates) {
      const customResult = await runCustomGate(repo, gate, changedFiles, timeoutSec);
      if (customResult) {
        results.push(customResult);
      }
    }
  }

  const failedCount = results.filter((r) => r.status === 'failed').length;
  const passedCount = results.filter((r) => r.status === 'passed').length;
  const skippedCount = results.filter((r) => r.status === 'skipped').length;
  const passed = failedCount === 0;
  const durationMs = Date.now() - startedAt;

  const summary =
    results.length === 0
      ? 'No changed source files required fast gates.'
      : passed
        ? `Fast gates passed (${passedCount} passed, ${skippedCount} skipped) in ${durationMs}ms.`
        : `Fast gates failed (${failedCount} failed, ${passedCount} passed, ${skippedCount} skipped) in ${durationMs}ms.`;

  return {
    skipped: false,
    passed,
    durationMs,
    results,
    summary,
  };
}
