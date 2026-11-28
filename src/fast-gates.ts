import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);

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

const MAX_CAPTURED_OUTPUT_CHARS = 256 * 1024;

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

function findLocalBinary(repoPath: string, candidates: string[]): string | null {
  for (const rel of candidates) {
    const full = path.join(repoPath, rel);
    if (fs.existsSync(full)) {
      return full;
    }
  }
  return null;
}

const PYTHON_VERSION_CHECK_ARGS = [
  '-c',
  'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)',
];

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

/**
 * Zero-dependency lexical & balanced-delimiter syntax checker for TypeScript / JavaScript.
 * Detects unterminated strings, template literals, block comments, and mismatched or unclosed
 * `()`, `[]`, `{}` while properly handling comments, nested `${...}` expressions, and regexes.
 */
export function validateJsTsLexicalSyntax(
  source: string,
  fileLabel: string,
  lineOffset = 0,
  isTsx = false,
): string[] {
  const errors: string[] = [];
  const stack: Array<{ open: string; expected: string; line: number }> = [];
  const templateBraceDepths: number[] = [];

  let line = 1;
  let i = 0;
  let prevTokenType: 'value' | 'operator' = 'operator';

  const len = source.length;

  const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);

  const scanTemplateSegment = (): boolean => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\') {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        prevTokenType = 'value';
        return true;
      }
      if (ch === '$' && source[i + 1] === '{') {
        templateBraceDepths.push(stack.length);
        stack.push({ open: '${', expected: '}', line: line + lineOffset });
        i += 2;
        prevTokenType = 'operator';
        return true;
      }
      if (ch === '\n') {
        line += 1;
      }
      i += 1;
    }
    return false;
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const startLine = line + lineOffset;
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === '\n') line += 1;
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        errors.push(`${fileLabel}:${startLine}: Unterminated block comment`);
        return errors;
      }
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line + lineOffset;
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (c === '\n') {
          errors.push(`${fileLabel}:${startLine}: Unterminated string literal`);
          line += 1;
          i += 1;
          closed = true;
          break;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        errors.push(`${fileLabel}:${startLine}: Unterminated string literal`);
        return errors;
      }
      prevTokenType = 'value';
      continue;
    }

    // Template literal
    if (ch === '`') {
      const startLine = line + lineOffset;
      i += 1;
      if (!scanTemplateSegment()) {
        errors.push(`${fileLabel}:${startLine}: Unterminated template literal`);
        return errors;
      }
      continue;
    }

    // Regex literal (when `/` follows an operator/keyword, and not JSX closing tag in TSX)
    if (ch === '/' && prevTokenType === 'operator' && !isTsx) {
      const startLine = line + lineOffset;
      let j = i + 1;
      let inCharClass = false;
      let closed = false;
      while (j < len) {
        const c = source[j]!;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '\n') {
          break;
        }
        if (c === '[') {
          inCharClass = true;
        } else if (c === ']') {
          inCharClass = false;
        } else if (c === '/' && !inCharClass) {
          closed = true;
          j += 1;
          while (j < len && /[a-z]/i.test(source[j]!)) j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        i = j;
        prevTokenType = 'value';
        continue;
      }
      // If not closed before EOL, treat as syntax error only if clearly not a division
      if (next !== ' ' && next !== '\t' && next !== '=') {
        errors.push(`${fileLabel}:${startLine}: Unterminated regular expression literal`);
        return errors;
      }
    }

    // Opening brackets
    if (ch === '(' || ch === '[' || ch === '{') {
      const expected = ch === '(' ? ')' : ch === '[' ? ']' : '}';
      stack.push({ open: ch, expected, line: line + lineOffset });
      prevTokenType = 'operator';
      i += 1;
      continue;
    }

    // Closing brackets
    if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop();
      if (!top) {
        errors.push(`${fileLabel}:${line + lineOffset}: Unexpected closing "${ch}"`);
        return errors;
      }
      if (top.expected !== ch) {
        errors.push(
          `${fileLabel}:${line + lineOffset}: Mismatched "${ch}" (expected "${top.expected}" to close "${top.open}" opened at line ${top.line})`,
        );
        return errors;
      }
      i += 1;
      if (
        ch === '}' &&
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === stack.length
      ) {
        templateBraceDepths.pop();
        const resumeLine = line + lineOffset;
        if (!scanTemplateSegment()) {
          errors.push(`${fileLabel}:${resumeLine}: Unterminated template literal`);
          return errors;
        }
        continue;
      }
      prevTokenType = ch === '}' ? 'operator' : 'value';
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i]!)) i += 1;
      const word = source.slice(start, i);
      prevTokenType = REGEX_PRECEDING_KEYWORDS.has(word) ? 'operator' : 'value';
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObBn._]/.test(source[i]!)) i += 1;
      prevTokenType = 'value';
      continue;
    }

    // Other operators / punctuation
    prevTokenType = 'operator';
    i += 1;
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    errors.push(
      `${fileLabel}:${unclosed.line}: Unclosed "${unclosed.open}" (expected "${unclosed.expected}")`,
    );
  }

  return errors;
}

interface VueSfcBlock {
  tag: 'template' | 'script' | 'style';
  attrs: string;
  content: string;
  openLine: number;
  contentStartLine: number;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') count += 1;
  }
  return count;
}

function validateVueTemplateTags(
  templateContent: string,
  fileLabel: string,
  startLine: number,
): string[] {
  const errors: string[] = [];
  const stack: Array<{ tag: string; line: number }> = [];

  // Strip HTML comments and Vue mustache expressions while preserving newlines for line accuracy
  const preserveNewlines = (match: string): string => match.replace(/[^\n]/g, ' ');
  const cleaned = templateContent
    .replace(/<!--[\s\S]*?-->/g, preserveNewlines)
    .replace(/\{\{[\s\S]*?\}\}/g, preserveNewlines);

  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9:_-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(cleaned)) !== null) {
    const isClosing = match[1] === '/';
    const tagName = match[2]!;
    const lowerTag = tagName.toLowerCase();
    const isSelfClosing = match[4] === '/';
    const line = startLine + countNewlines(cleaned.slice(0, match.index));

    if (isSelfClosing || VOID_HTML_TAGS.has(lowerTag)) {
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

async function validateNodeJsSyntax(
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

/**
 * Lightweight Vue SFC syntax validator (0 extra runtime deps):
 * checks top-level `<template>`/`<script>`/`<style>` structure, `<template>` tag balance,
 * plain JS `<script>` via `node --check`, and `<script lang="ts">` via lexical syntax analysis.
 */
export async function validateVueSfcFile(
  absPath: string,
  relPath: string,
  timeoutMs: number,
): Promise<string[]> {
  const content = fs.readFileSync(absPath, 'utf8');
  const errors: string[] = [];
  const blocks: VueSfcBlock[] = [];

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

    const openMatch = content
      .slice(i)
      .match(/^<(template|script|style)\b([^>]*)>/i);

    if (openMatch) {
      const tag = openMatch[1]!.toLowerCase() as 'template' | 'script' | 'style';
      const attrs = openMatch[2] ?? '';
      const openLine = line;
      const openTagLen = openMatch[0].length;
      const contentStart = i + openTagLen;
      const contentStartLine = line + countNewlines(openMatch[0]);

      if (tag === 'template') {
        // Track nested <template> tags (e.g. `<template #header>`), skipping HTML comments
        let depth = 1;
        const nestedTokenRe = /<!--[\s\S]*?-->|<(\/?)template\b[^>]*>/gi;
        nestedTokenRe.lastIndex = contentStart;
        let closeStart = -1;
        let closeEnd = -1;
        let m: RegExpExecArray | null;
        while ((m = nestedTokenRe.exec(content)) !== null) {
          if (m[0].startsWith('<!--')) {
            continue;
          }
          if (m[1] === '/') {
            depth -= 1;
            if (depth === 0) {
              closeStart = m.index;
              closeEnd = m.index + m[0].length;
              break;
            }
          } else if (!m[0].endsWith('/>')) {
            depth += 1;
          }
        }
        if (closeStart === -1) {
          errors.push(`${relPath}:${openLine}: Unclosed <template> block`);
          return errors;
        }
        const blockContent = content.slice(contentStart, closeStart);
        blocks.push({ tag, attrs, content: blockContent, openLine, contentStartLine });
        line += countNewlines(content.slice(i, closeEnd));
        i = closeEnd;
        continue;
      }

      // `<script>` or `<style>` closes at the next matching `</script>` or `</style>`
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = content.slice(contentStart);
      const closeMatch = closeRe.exec(rest);
      if (!closeMatch) {
        errors.push(`${relPath}:${openLine}: Unclosed <${tag}> block`);
        return errors;
      }
      const blockContent = rest.slice(0, closeMatch.index);
      const blockEnd = contentStart + closeMatch.index + closeMatch[0].length;
      blocks.push({ tag, attrs, content: blockContent, openLine, contentStartLine });
      line += countNewlines(content.slice(i, blockEnd));
      i = blockEnd;
      continue;
    }

    const strayClose = content.slice(i).match(/^<\/(template|script|style)\s*>/i);
    if (strayClose) {
      errors.push(`${relPath}:${line}: Stray closing tag </${strayClose[1]}>`);
      return errors;
    }

    if (content[i] === '\n') {
      line += 1;
    }
    i += 1;
  }

  let templateCount = 0;
  let scriptSetupCount = 0;
  let normalScriptCount = 0;

  for (const block of blocks) {
    if (block.tag === 'template') {
      templateCount += 1;
      if (templateCount > 1) {
        errors.push(`${relPath}:${block.openLine}: Duplicate <template> block in Vue SFC`);
      }
      errors.push(...validateVueTemplateTags(block.content, relPath, block.contentStartLine));
    } else if (block.tag === 'script') {
      const isSetup = /\bsetup\b/i.test(block.attrs);
      if (isSetup) {
        scriptSetupCount += 1;
        if (scriptSetupCount > 1) {
          errors.push(`${relPath}:${block.openLine}: Duplicate <script setup> block in Vue SFC`);
        }
      } else {
        normalScriptCount += 1;
        if (normalScriptCount > 1) {
          errors.push(`${relPath}:${block.openLine}: Duplicate <script> block in Vue SFC`);
        }
      }

      const langMatch = block.attrs.match(/\blang\s*=\s*["']?([a-z0-9_-]+)["']?/i);
      const lang = langMatch?.[1]?.toLowerCase() ?? 'js';
      if (lang === 'ts' || lang === 'tsx') {
        errors.push(
          ...validateJsTsLexicalSyntax(
            block.content,
            relPath,
            block.contentStartLine - 1,
            lang === 'tsx',
          ),
        );
      } else {
        errors.push(...(await validateNodeJsSyntax(block.content, relPath, timeoutMs)));
      }
    }
  }

  return errors;
}

function quoteShellArg(arg: string): string {
  if (process.platform === 'win32') {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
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

  const pkgDirs = Array.from(
    new Set(
      goFiles.map((f) => {
        const dir = path.posix.dirname(normalizePosixPath(f));
        return dir === '.' ? '.' : `./${dir}`;
      }),
    ),
  ).sort();

  const hasGoMod = fs.existsSync(path.join(repo.path, 'go.mod'));
  const args = hasGoMod ? ['vet', ...pkgDirs] : ['vet', ...goFiles];

  const res = await runSubprocessAsync('go', args, {
    cwd: repo.path,
    timeoutMs,
  });
  const passed = res.exitCode === 0 && !res.timedOut;

  return {
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    language: 'go',
    tool: 'go vet',
    command: `go ${args.join(' ')}`,
    files: goFiles,
    status: passed ? 'passed' : 'failed',
    durationMs: res.durationMs,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    summary: passed
      ? `go vet passed on ${pkgDirs.length} changed Go package(s)`
      : res.timedOut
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
    const fileErrors = await validateVueSfcFile(absPath, relFile, timeoutMs);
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

async function runJsTsGate(
  repo: WorkspaceRepo,
  jsFiles: string[],
  tsFiles: string[],
  timeoutMs: number,
): Promise<GateResult> {
  const startedAt = Date.now();
  const allFiles = [...jsFiles, ...tsFiles];
  const allErrors: string[] = [];

  for (const relFile of jsFiles) {
    const absPath = path.join(repo.path, relFile);
    const res = await runSubprocessAsync(process.execPath, ['--check', absPath], {
      cwd: repo.path,
      timeoutMs,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      allErrors.push(res.stderr || res.stdout || `${relFile}: JavaScript syntax error`);
    }
  }

  for (const relFile of tsFiles) {
    const absPath = path.join(repo.path, relFile);
    const content = fs.readFileSync(absPath, 'utf8');
    const isTsx = /\.tsx$/i.test(relFile);
    allErrors.push(...validateJsTsLexicalSyntax(content, relFile, 0, isTsx));
  }

  const passed = allErrors.length === 0;
  return {
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    language: 'js-ts',
    tool: 'js-ts-syntax',
    command: `js-ts-syntax ${allFiles.join(' ')}`,
    files: allFiles,
    status: passed ? 'passed' : 'failed',
    durationMs: Date.now() - startedAt,
    exitCode: passed ? 0 : 1,
    stdout: '',
    stderr: allErrors.join('\n'),
    summary: passed
      ? `JS/TS syntax check passed on ${allFiles.length} changed file(s)`
      : `JS/TS syntax check failed (${allErrors.length} error(s))`,
  };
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
 * in each workspace repository so untouched legacy debt never blocks review.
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
        return fs.existsSync(path.join(repo.path, relPath));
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
    const jsFiles = changedFiles.filter((f) => /\.(?:js|mjs|cjs)$/i.test(f));
    const tsFiles = changedFiles.filter((f) => /\.(?:ts|tsx|mts|cts)$/i.test(f));

    if (pyFiles.length > 0 && !disabledBuiltin.has('python')) {
      results.push(await runPythonGate(repo, pyFiles, timeoutMs, pythonTool));
    }

    if (goFiles.length > 0 && !disabledBuiltin.has('go')) {
      results.push(await runGoGate(repo, goFiles, timeoutMs));
    }

    if (vueFiles.length > 0 && !disabledBuiltin.has('vue')) {
      results.push(await runVueGate(repo, vueFiles, timeoutMs));
    }

    if ((jsFiles.length > 0 || tsFiles.length > 0) && !disabledBuiltin.has('js-ts')) {
      results.push(await runJsTsGate(repo, jsFiles, tsFiles, timeoutMs));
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
