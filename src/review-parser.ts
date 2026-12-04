import { normalizePosixPath } from './context-pack.js';
import type {
  AssumptionImpact,
  CodeReviewVerdict,
  ContextPack,
  DesignReviewRole,
  DesignVerdict,
  FailedModelRun,
  FastGatesReport,
  JsonExtractResult,
  MergedCodeReview,
  MergedDesignReview,
  ParsedCodeReview,
  ParsedDesignReview,
  ReviewCategory,
  ReviewFinding,
  ReviewSeverity,
  TaskAssumption,
} from './types.js';

const MAX_BALANCED_SCAN_STARTS = 2500;
const MAX_BALANCED_SCAN_STEPS = 2_500_000;

const DESIGN_CORE_KEYS = new Set([
  'verdict',
  'fatal_contradiction',
  'fatalContradiction',
  'assumptions',
  'findings',
  'issues',
  'final_design_markdown',
  'finalDesignMarkdown',
  'final_design_summary',
  'finalDesignSummary',
  'revised_sections_markdown',
  'revisedSectionsMarkdown',
]);

const DESIGN_SCHEMA_KEYS = new Set([
  ...DESIGN_CORE_KEYS,
  'summary',
  'fatal_reason',
  'fatalReason',
  'implementation_notes',
  'implementationNotes',
]);

const CODE_REVIEW_CORE_KEYS = new Set([
  'verdict',
  'findings',
  'issues',
  'review_comments',
  'blocking_issues',
]);

const CODE_REVIEW_SCHEMA_KEYS = new Set([
  ...CODE_REVIEW_CORE_KEYS,
  'summary',
  'comments',
]);

const SEVERITY_RANK: Record<ReviewSeverity, number> = {
  P0: 3,
  P1: 2,
  P2: 1,
};

const VALID_SIMPLE_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const HEX_QUAD_RE = /^[0-9a-fA-F]{4}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lexer-aware repair for invalid single-backslash escapes inside JSON string literals
 * (for example Markdown table pipes `\|`, regex `\d`/`\s`, or unescaped Windows path segments)
 * while strictly leaving valid RFC 8259 escapes (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`) intact.
 */
export function repairInvalidJsonEscapes(text: string): {
  repaired: string;
  repairedCount: number;
} {
  let inString = false;
  let repairedCount = 0;
  const out: string[] = [];
  const len = text.length;

  let i = 0;
  while (i < len) {
    const ch = text[i]!;
    if (!inString) {
      out.push(ch);
      if (ch === '"') {
        inString = true;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < len) {
      const next = text[i + 1]!;
      if (VALID_SIMPLE_JSON_ESCAPES.has(next)) {
        out.push(ch, next);
        i += 2;
        continue;
      }
      if (next === 'u' && i + 5 < len && HEX_QUAD_RE.test(text.slice(i + 2, i + 6))) {
        out.push(text.slice(i, i + 6));
        i += 6;
        continue;
      }
      // Invalid escape inside JSON string literal -> double the backslash
      out.push('\\\\', next);
      repairedCount += 1;
      i += 2;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return {
    repaired: repairedCount > 0 ? out.join('') : text,
    repairedCount,
  };
}

interface ParsedPlainObjectResult {
  data: Record<string, unknown>;
  repairedEscapesCount: number;
}

function tryParsePlainObject(text: string): ParsedPlainObjectResult | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? { data: parsed, repairedEscapesCount: 0 } : null;
  } catch {
    const { repaired, repairedCount } = repairInvalidJsonEscapes(text);
    if (repairedCount === 0) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(repaired);
      return isPlainObject(parsed)
        ? { data: parsed, repairedEscapesCount: repairedCount }
        : null;
    } catch {
      return null;
    }
  }
}

function hasAnyKey(obj: Record<string, unknown>, keySet?: ReadonlySet<string>): boolean {
  if (!keySet || keySet.size === 0) return true;
  for (const key of Object.keys(obj)) {
    if (keySet.has(key)) return true;
  }
  return false;
}

function scoreObjectBySchema(
  obj: Record<string, unknown>,
  preferredKeys?: ReadonlySet<string>,
): number {
  if (!preferredKeys || preferredKeys.size === 0) {
    return Object.keys(obj).length > 0 ? 1 : 0;
  }
  let score = 0;
  for (const key of Object.keys(obj)) {
    if (preferredKeys.has(key)) {
      score += 1;
    }
  }
  return score;
}

interface CandidateObject {
  data: Record<string, unknown>;
  repairedEscapesCount: number;
  score: number;
  tagBonus: number;
  order: number;
}

function pickBestCandidate(candidates: CandidateObject[]): CandidateObject | null {
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.tagBonus !== a.tagBonus) return b.tagBonus - a.tagBonus;
    // Prefer the LAST matching JSON object (models often quote an example before emitting final JSON)
    return b.order - a.order;
  });
  return candidates[0]!;
}

interface FenceLine {
  lineStart: number;
  contentStart: number;
  fenceChar: '`' | '~';
  fenceLen: number;
  info: string;
}

/**
 * Layer 2: Extracts valid JSON plain objects from Markdown fenced code blocks (` ```json `, `~~~json`, or untagged).
 * Pairs EVERY opening fence with its CommonMark closing fence (`info === ''`, same fence char, `len >= openLen`)
 * so closing fences of `diff`/`python`/`go` blocks never leak as fake untagged opening fences.
 */
function extractFromCodeFences(
  text: string,
  preferredKeys?: ReadonlySet<string>,
  requirePreferredKey = false,
  requiredAnyKey?: ReadonlySet<string>,
): CandidateObject | null {
  const fenceLines: FenceLine[] = [];
  const lineRe = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)$/gm;
  let match: RegExpExecArray | null;

  while ((match = lineRe.exec(text)) !== null) {
    const marker = match[1]!;
    const lineEnd = match.index + match[0].length;
    let contentStart = lineEnd;
    if (text[contentStart] === '\r') contentStart += 1;
    if (text[contentStart] === '\n') contentStart += 1;
    fenceLines.push({
      lineStart: match.index,
      contentStart,
      fenceChar: marker[0] as '`' | '~',
      fenceLen: marker.length,
      info: match[2]!.trim().toLowerCase(),
    });
  }

  const candidates: CandidateObject[] = [];
  let order = 0;

  let i = 0;
  while (i < fenceLines.length) {
    const open = fenceLines[i]!;
    let closeIdx = -1;

    for (let j = i + 1; j < fenceLines.length; j += 1) {
      const close = fenceLines[j]!;
      if (
        close.fenceChar === open.fenceChar &&
        close.fenceLen >= open.fenceLen &&
        close.info === ''
      ) {
        closeIdx = j;
        break;
      }
    }

    if (closeIdx === -1) {
      i += 1;
      continue;
    }

    const close = fenceLines[closeIdx]!;
    const isJsonTag =
      open.info === 'json' || open.info === 'jsonc' || open.info.startsWith('json ');
    const isUntagged = open.info === '';

    if (isJsonTag || isUntagged) {
      const inner = text.slice(open.contentStart, close.lineStart).trim();
      if (inner.startsWith('{')) {
        const parsed = tryParsePlainObject(inner);
        if (parsed && hasAnyKey(parsed.data, requiredAnyKey)) {
          const score = scoreObjectBySchema(parsed.data, preferredKeys);
          if (!requirePreferredKey || score > 0) {
            candidates.push({
              data: parsed.data,
              repairedEscapesCount: parsed.repairedEscapesCount,
              score,
              tagBonus: isJsonTag ? 2 : 1,
              order: order++,
            });
          }
        }
      }
    }

    // Always advance past the consumed closing fence (even for non-JSON code blocks!)
    i = closeIdx + 1;
  }

  return pickBestCandidate(candidates);
}

/**
 * Layer 3: Lexer-aware balanced `{ ... }` scanner.
 * Evaluates candidate `{` start offsets independently while tracking JSON double-quoted strings
 * and `\\` / `\"` escape sequences inside each candidate, breaking immediately on raw `\n`/`\r`
 * inside strings (illegal per RFC 8259) so unmatched prose quotes never degrade scan performance.
 */
function extractFromBalancedBraces(
  text: string,
  preferredKeys?: ReadonlySet<string>,
  requirePreferredKey = false,
  requiredAnyKey?: ReadonlySet<string>,
): CandidateObject | null {
  const candidates: CandidateObject[] = [];
  let order = 0;
  let startsTried = 0;
  let totalSteps = 0;
  const len = text.length;

  let idx = 0;
  while (idx < len && startsTried < MAX_BALANCED_SCAN_STARTS && totalSteps < MAX_BALANCED_SCAN_STEPS) {
    const openIdx = text.indexOf('{', idx);
    if (openIdx === -1) {
      break;
    }

    startsTried += 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let matchedEnd = -1;

    for (let i = openIdx; i < len; i += 1) {
      totalSteps += 1;
      if (totalSteps >= MAX_BALANCED_SCAN_STEPS) {
        break;
      }

      const ch = text[i]!;
      if (inString) {
        if (ch === '\n' || ch === '\r') {
          // Raw unescaped newlines inside JSON string literals are strictly invalid per RFC 8259
          break;
        }
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }

      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          matchedEnd = i;
          break;
        }
      }
    }

    if (matchedEnd !== -1) {
      const slice = text.slice(openIdx, matchedEnd + 1);
      const parsed = tryParsePlainObject(slice);
      if (parsed && hasAnyKey(parsed.data, requiredAnyKey)) {
        const score = scoreObjectBySchema(parsed.data, preferredKeys);
        if (!requirePreferredKey || score > 0) {
          candidates.push({
            data: parsed.data,
            repairedEscapesCount: parsed.repairedEscapesCount,
            score,
            tagBonus: 0,
            order: order++,
          });
        }
        // Skip past valid top-level object so nested child objects are not re-evaluated
        idx = matchedEnd + 1;
        continue;
      }
    }

    idx = openIdx + 1;
  }

  return pickBestCandidate(candidates);
}

export interface ExtractJsonOptions {
  preferredKeys?: ReadonlySet<string>;
  requirePreferredKey?: boolean;
  requiredAnyKey?: ReadonlySet<string>;
}

/**
 * 3-layer fault-tolerant JSON object extractor with invalid-escape repair & graceful fallback:
 * 1. Direct `JSON.parse` on trimmed output (with safe invalid-escape repair fallback)
 * 2. Markdown code-fence extraction (` ```json ` / `~~~json` / ` ``` `)
 * 3. Lexer-aware balanced `{ ... }` scanning (string & escape aware)
 * 4. Graceful `fallback` returning `ok: false` while preserving `rawText` verbatim
 */
export function extractJsonFromOutput(
  rawOutput: string,
  options?: ExtractJsonOptions,
): JsonExtractResult {
  const rawText = typeof rawOutput === 'string' ? rawOutput : String(rawOutput ?? '');
  const stripped = rawText.replace(/^\uFEFF/, '').trim();
  const preferredKeys = options?.preferredKeys;
  const requirePreferredKey = Boolean(options?.requirePreferredKey);
  const requiredAnyKey = options?.requiredAnyKey;

  if (!stripped) {
    return {
      ok: false,
      strategy: 'fallback',
      data: null,
      rawText,
      error: 'Model output is empty.',
    };
  }

  // Layer 1: Direct JSON.parse (with invalid escape repair fallback)
  const directParsed = tryParsePlainObject(stripped);
  if (directParsed && hasAnyKey(directParsed.data, requiredAnyKey)) {
    const score = scoreObjectBySchema(directParsed.data, preferredKeys);
    if (!requirePreferredKey || score > 0) {
      return {
        ok: true,
        strategy: 'direct',
        data: directParsed.data,
        rawText,
        ...(directParsed.repairedEscapesCount > 0
          ? { repairedEscapesCount: directParsed.repairedEscapesCount }
          : {}),
      };
    }
  }

  // Layer 2: Markdown fenced code blocks
  const fenceCandidate = extractFromCodeFences(
    stripped,
    preferredKeys,
    requirePreferredKey,
    requiredAnyKey,
  );
  if (fenceCandidate) {
    // Guard against a weak 1-key fenced example swallowing a full unfenced review JSON at the end
    if (preferredKeys && fenceCandidate.score < 2) {
      const balancedCandidate = extractFromBalancedBraces(
        stripped,
        preferredKeys,
        requirePreferredKey,
        requiredAnyKey,
      );
      if (balancedCandidate && balancedCandidate.score > fenceCandidate.score + 1) {
        return {
          ok: true,
          strategy: 'balanced-scan',
          data: balancedCandidate.data,
          rawText,
          ...(balancedCandidate.repairedEscapesCount > 0
            ? { repairedEscapesCount: balancedCandidate.repairedEscapesCount }
            : {}),
        };
      }
    }
    return {
      ok: true,
      strategy: 'code-fence',
      data: fenceCandidate.data,
      rawText,
      ...(fenceCandidate.repairedEscapesCount > 0
        ? { repairedEscapesCount: fenceCandidate.repairedEscapesCount }
        : {}),
    };
  }

  // Layer 3: Lexer-aware balanced brace scan
  const balancedCandidate = extractFromBalancedBraces(
    stripped,
    preferredKeys,
    requirePreferredKey,
    requiredAnyKey,
  );
  if (balancedCandidate) {
    return {
      ok: true,
      strategy: 'balanced-scan',
      data: balancedCandidate.data,
      rawText,
      ...(balancedCandidate.repairedEscapesCount > 0
        ? { repairedEscapesCount: balancedCandidate.repairedEscapesCount }
        : {}),
    };
  }

  // Layer 4: Graceful degradation preserving raw output
  return {
    ok: false,
    strategy: 'fallback',
    data: null,
    rawText,
    error: 'Failed to extract a valid structured review JSON object; preserved raw output.',
  };
}

// ---------------------------------------------------------------------------
// Field Normalization Helpers
// ---------------------------------------------------------------------------

function readNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readBooleanStrict(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') {
    return value.trim().toLowerCase() === 'true';
  }
  return false;
}

function normalizeSeverity(raw: unknown): ReviewSeverity {
  if (typeof raw !== 'string') return 'P2';
  const norm = raw.trim().toUpperCase();
  if (/^\[?P0\b/.test(norm) || /\b(CRITICAL|BLOCKER|SEV0|S0)\b/.test(norm)) {
    return 'P0';
  }
  if (/^\[?P1\b/.test(norm) || /\b(HIGH|MAJOR|SEV1|S1)\b/.test(norm)) {
    return 'P1';
  }
  if (/^\[?P[23]\b/.test(norm) || /\b(MEDIUM|LOW|MINOR|NIT|INFO)\b/.test(norm)) {
    return 'P2';
  }
  return 'P2';
}

function upgradeSeverityOneStep(severity: ReviewSeverity): {
  severity: ReviewSeverity;
  upgraded: boolean;
} {
  if (severity === 'P2') {
    return { severity: 'P1', upgraded: true };
  }
  if (severity === 'P1') {
    return { severity: 'P0', upgraded: true };
  }
  // P0 is capped at P0
  return { severity: 'P0', upgraded: false };
}

function normalizeCategory(raw: unknown): ReviewCategory {
  if (typeof raw !== 'string') return 'other';
  const norm = raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (
    norm === 'cross-repo-contract' ||
    norm === 'cross-repo' ||
    norm === 'contract-conflict' ||
    norm === 'contract' ||
    norm === 'proto-mismatch' ||
    norm.includes('cross-repo-contract') ||
    norm.includes('跨仓契约')
  ) {
    return 'cross-repo-contract';
  }
  if (norm === 'tenant-isolation' || norm.includes('tenant') || norm.includes('租户')) {
    return 'tenant-isolation';
  }
  if (norm === 'db-migration' || norm.includes('migration') || norm.includes('ddl') || norm.includes('迁移')) {
    return 'db-migration';
  }
  if (
    norm === 'auth-rbac' ||
    norm === 'auth' ||
    norm === 'rbac' ||
    norm.includes('permission') ||
    norm.includes('entitlement') ||
    norm.includes('权限') ||
    norm.includes('越权')
  ) {
    return 'auth-rbac';
  }
  if (
    norm === 'concurrency-idempotency' ||
    norm.includes('idempoten') ||
    norm.includes('concurren') ||
    norm.includes('race') ||
    norm.includes('幂等') ||
    norm.includes('并发')
  ) {
    return 'concurrency-idempotency';
  }
  if (norm === 'over-engineering' || norm.includes('over-engineer') || norm.includes('过度设计')) {
    return 'over-engineering';
  }
  if (norm === 'logic-bug' || norm === 'bug' || norm === 'logic' || norm.includes('逻辑')) {
    return 'logic-bug';
  }
  if (norm === 'spec-alignment' || norm.includes('spec') || norm.includes('对齐')) {
    return 'spec-alignment';
  }
  if (norm === 'performance' || norm === 'perf' || norm.includes('性能')) {
    return 'performance';
  }
  if (norm === 'security' || norm.includes('xss') || norm.includes('injection') || norm.includes('安全')) {
    return 'security';
  }
  return 'other';
}

function normalizeLineNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d+)/);
    if (m?.[1]) {
      const parsed = Number.parseInt(m[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function normalizeAssumptionImpact(raw: unknown): AssumptionImpact {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (
      lower === 'architectural' ||
      lower === 'architecture' ||
      lower === 'arch' ||
      lower === 'high' ||
      lower === 'breaking' ||
      lower.includes('架构联动') ||
      lower.includes('架构')
    ) {
      return 'architectural';
    }
  }
  return 'local';
}

function normalizeDesignVerdict(
  raw: unknown,
  fatalContradiction: boolean,
  findings: ReviewFinding[],
): DesignVerdict {
  if (fatalContradiction) return 'halt';
  const hasP0 = findings.some((f) => f.severity === 'P0');
  if (typeof raw !== 'string') {
    return hasP0 ? 'revise' : 'unknown';
  }
  const lower = raw.trim().toLowerCase();
  if (lower === 'halt' || lower === 'stop' || lower === 'block' || lower === 'fatal') return 'halt';
  if (lower === 'approve' || lower === 'approved' || lower === 'pass' || lower === 'lgtm') {
    return hasP0 ? 'revise' : 'approve';
  }
  if (
    lower === 'revise' ||
    lower === 'request-changes' ||
    lower === 'request_changes' ||
    lower === 'changes-requested' ||
    lower === 'warn'
  ) {
    return 'revise';
  }
  return hasP0 ? 'revise' : 'unknown';
}

function normalizeCodeVerdict(raw: unknown, findings: ReviewFinding[]): CodeReviewVerdict {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'approve' || lower === 'approved' || lower === 'pass' || lower === 'lgtm') {
      return findings.some((f) => f.severity === 'P0') ? 'request-changes' : 'approve';
    }
    if (
      lower === 'request-changes' ||
      lower === 'request_changes' ||
      lower === 'changes_requested' ||
      lower === 'reject' ||
      lower === 'fail' ||
      lower === 'block'
    ) {
      return 'request-changes';
    }
    if (lower === 'comment' || lower === 'warn' || lower === 'nit') {
      return findings.some((f) => f.severity === 'P0') ? 'request-changes' : 'comment';
    }
  }
  if (findings.some((f) => f.severity === 'P0' || f.severity === 'P1')) {
    return 'request-changes';
  }
  return findings.length === 0 ? 'approve' : 'comment';
}

function normalizeFindingsArray(rawList: unknown, modelId: string): ReviewFinding[] {
  if (!Array.isArray(rawList)) {
    return [];
  }

  const findings: ReviewFinding[] = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    if (!isPlainObject(item)) continue;

    const rawTitle = readNonEmptyString(item.title, item.summary, item.message, item.issue);
    const title = rawTitle.replace(/\s+/g, ' ').trim();
    const description = readNonEmptyString(
      item.description,
      item.detail,
      item.details,
      item.reason,
      title,
    );
    if (!title && !description) continue;

    const explicitFlagCrossRepo =
      readBooleanStrict(item.cross_repo_contract) || readBooleanStrict(item.crossRepoContract);
    const category = normalizeCategory(item.category ?? item.type ?? item.tag);
    const explicitCrossRepo =
      explicitFlagCrossRepo ||
      category === 'cross-repo-contract' ||
      /跨仓契约|cross[-\s]?repo\s+contract/i.test(title);

    const rawSeverity = item.severity ?? item.level ?? item.priority;
    const hasExplicitSeverity = typeof rawSeverity === 'string' && rawSeverity.trim().length > 0;
    const severity: ReviewSeverity = hasExplicitSeverity
      ? normalizeSeverity(rawSeverity)
      : explicitFlagCrossRepo || /^\[?P0\b/i.test(title)
        ? 'P0'
        : 'P2';

    const repo = readNonEmptyString(item.repo, item.repository, item.service) || undefined;
    const rawFile = readNonEmptyString(item.file, item.path, item.filePath, item.file_path);
    const file = rawFile ? normalizePosixPath(rawFile) : undefined;
    const line = normalizeLineNumber(item.line ?? item.lineNumber ?? item.line_number);
    const suggestion =
      readNonEmptyString(item.suggestion, item.fix, item.recommendation, item.remediation) ||
      undefined;

    const cleanHeadingTitle = (title || description.slice(0, 80)).replace(/\s+/g, ' ').trim();

    findings.push({
      id: readNonEmptyString(item.id) || `F-${String(idx + 1).padStart(2, '0')}`,
      severity,
      originalSeverity: severity,
      category: explicitCrossRepo ? 'cross-repo-contract' : category,
      isCrossRepoContract: explicitCrossRepo,
      title: cleanHeadingTitle,
      description: description || cleanHeadingTitle,
      ...(suggestion ? { suggestion } : {}),
      ...(repo ? { repo } : {}),
      ...(file ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      models: [modelId],
      consensusUpgraded: false,
      consensusCount: 1,
    });
  }

  return findings;
}

function normalizeAssumptionsArray(rawList: unknown): TaskAssumption[] {
  if (!Array.isArray(rawList)) {
    return [];
  }

  const results: TaskAssumption[] = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    if (typeof item === 'string' && item.trim()) {
      results.push({
        id: `A${idx + 1}`,
        impact: 'local',
        question: item.trim(),
        defaultChoice: item.trim(),
        rationale: '',
      });
      continue;
    }
    if (!isPlainObject(item)) continue;

    const question = readNonEmptyString(item.question, item.topic, item.title, item.assumption);
    const defaultChoice = readNonEmptyString(
      item.defaultChoice,
      item.default_choice,
      item.default,
      item.choice,
      question,
    );
    const rationale = readNonEmptyString(
      item.rationale,
      item.reason,
      item.impact_reason,
      item.description,
    );

    if (!question && !defaultChoice) continue;

    results.push({
      id: readNonEmptyString(item.id) || `A${idx + 1}`,
      impact: normalizeAssumptionImpact(item.impact ?? item.level ?? item.risk ?? item.tier),
      question: question || defaultChoice,
      defaultChoice: defaultChoice || question,
      rationale,
    });
  }

  return sortAndReindexAssumptions(results);
}

/**
 * Sorts assumptions so `[架构联动]` (`architectural`) always appears strictly before
 * `[局部改动]` (`local`), ensuring uniform sequential IDs when missing/duplicated.
 */
export function sortAndReindexAssumptions(assumptions: TaskAssumption[]): TaskAssumption[] {
  const sorted = [...assumptions].sort((a, b) => {
    if (a.impact !== b.impact) {
      return a.impact === 'architectural' ? -1 : 1;
    }
    return a.id.localeCompare(b.id);
  });

  const seenIds = new Set<string>();
  return sorted.map((item, idx) => {
    let id = item.id.trim();
    if (!id || seenIds.has(id)) {
      id = `A${idx + 1}`;
      let suffix = 1;
      while (seenIds.has(id)) {
        id = `A${idx + 1}_${suffix}`;
        suffix += 1;
      }
    }
    seenIds.add(id);
    return { ...item, id };
  });
}

// ---------------------------------------------------------------------------
// Bilingual (ASCII Identifier + CJK Bigram) Similarity & Deduplication
// ---------------------------------------------------------------------------

function extractSimilarityTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  // ASCII identifiers / words / paths (len >= 2)
  const asciiMatches = lower.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const token of asciiMatches) {
    if (
      token === 'the' ||
      token === 'and' ||
      token === 'for' ||
      token === 'with' ||
      token === 'from' ||
      token === 'that' ||
      token === 'this' ||
      token === 'not'
    ) {
      continue;
    }
    tokens.add(token);
  }

  // CJK contiguous runs -> bigrams (handles Chinese technical titles cleanly without external tokenizers)
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

const GENERIC_REPO_LABELS = new Set([
  'frontend',
  'backend',
  'go-service',
  'repo',
  'multi-repo',
]);

function extractExplicitRepoName(repo?: string): string {
  if (!repo) return '';
  const lower = normalizePosixPath(repo).toLowerCase().trim();
  return GENERIC_REPO_LABELS.has(lower) ? '' : lower;
}

function normalizeComparableFile(repo?: string, file?: string): string {
  if (!file) return '';
  let norm = normalizePosixPath(file).toLowerCase();
  if (repo) {
    const repoPrefix = `${normalizePosixPath(repo).toLowerCase()}/`;
    if (norm.startsWith(repoPrefix)) {
      norm = norm.slice(repoPrefix.length);
    }
  }
  return norm;
}

function filesMatch(a: ReviewFinding, b: ReviewFinding): boolean {
  const repoA = extractExplicitRepoName(a.repo);
  const repoB = extractExplicitRepoName(b.repo);
  if (repoA && repoB && repoA !== repoB) {
    return false;
  }

  const fileA = normalizeComparableFile(a.repo, a.file);
  const fileB = normalizeComparableFile(b.repo, b.file);
  if (!fileA || !fileB) return false;
  if (fileA === fileB) return true;

  // Handle one model prefixing `repoName/src/foo.py` while peer writes `src/foo.py` with `repo: repoName`
  const fullA = a.file ? normalizePosixPath(a.file).toLowerCase() : '';
  const fullB = b.file ? normalizePosixPath(b.file).toLowerCase() : '';
  if (fullA === fullB) return true;

  if (fullA.endsWith(`/${fileB}`)) {
    const prefixA = fullA.slice(0, fullA.length - fileB.length - 1);
    if (repoB && prefixA === repoB) return true;
    if (!repoB && fileB.includes('/') && !prefixA.includes('/')) return true;
  }
  if (fullB.endsWith(`/${fileA}`)) {
    const prefixB = fullB.slice(0, fullB.length - fileA.length - 1);
    if (repoA && prefixB === repoA) return true;
    if (!repoA && fileA.includes('/') && !prefixB.includes('/')) return true;
  }
  return false;
}

function areFindingsEquivalent(a: ReviewFinding, b: ReviewFinding): boolean {
  const titleA = a.title.trim().toLowerCase();
  const titleB = b.title.trim().toLowerCase();
  const tokensA = extractSimilarityTokens(`${a.title} ${a.description}`);
  const tokensB = extractSimilarityTokens(`${b.title} ${b.description}`);
  const titleTokensA = extractSimilarityTokens(a.title);
  const titleTokensB = extractSimilarityTokens(b.title);

  const titleSim = jaccardSimilarity(titleTokensA, titleTokensB);
  const fullSim = jaccardSimilarity(tokensA, tokensB);
  const exactOrSubstringTitle =
    Boolean(titleA && titleB) &&
    (titleA === titleB ||
      (Math.min(titleA.length, titleB.length) >= 8 &&
        (titleA.includes(titleB) || titleB.includes(titleA))));

  const sameFile = filesMatch(a, b);
  const bothHaveLines = a.line !== undefined && b.line !== undefined;
  const lineDiff = bothHaveLines ? Math.abs(a.line! - b.line!) : null;
  const sameCategory =
    a.category === b.category || (a.isCrossRepoContract && b.isCrossRepoContract);

  if (sameFile) {
    if (lineDiff !== null && lineDiff <= 10) {
      if (exactOrSubstringTitle || titleSim >= 0.3 || fullSim >= 0.25) {
        return true;
      }
      if (sameCategory && lineDiff <= 5 && (titleSim >= 0.15 || fullSim >= 0.15)) {
        return true;
      }
    }
    if (lineDiff === null) {
      if (exactOrSubstringTitle || titleSim >= 0.35 || (sameCategory && fullSim >= 0.28)) {
        return true;
      }
    }
    if (sameCategory && exactOrSubstringTitle) {
      return true;
    }
    return false;
  }

  // Different or absent file paths (e.g., design-level issues or cross-repo issues cited from different repo ends)
  if (!a.file || !b.file || (a.isCrossRepoContract && b.isCrossRepoContract)) {
    if (exactOrSubstringTitle && sameCategory) {
      return true;
    }
    if (sameCategory && (titleSim >= 0.45 || fullSim >= 0.38)) {
      return true;
    }
    if (titleSim >= 0.65) {
      return true;
    }
  }

  return false;
}

function findingPriorityBucket(f: ReviewFinding): number {
  if (f.severity === 'P0' && f.isCrossRepoContract) return 0; // Absolute top!
  if (f.severity === 'P0') return 1;
  if (f.severity === 'P1') return 2;
  return 3;
}

export function sortReviewFindings(findings: ReviewFinding[]): ReviewFinding[] {
  const sorted = [...findings].sort((a, b) => {
    const bucketDiff = findingPriorityBucket(a) - findingPriorityBucket(b);
    if (bucketDiff !== 0) return bucketDiff;

    // Within same severity tier, cross-repo contract findings come first
    if (a.isCrossRepoContract !== b.isCrossRepoContract) {
      return a.isCrossRepoContract ? -1 : 1;
    }

    // Consensus-confirmed / upgraded findings sort before single-model findings
    if (b.consensusCount !== a.consensusCount) {
      return b.consensusCount - a.consensusCount;
    }
    if (a.consensusUpgraded !== b.consensusUpgraded) {
      return a.consensusUpgraded ? -1 : 1;
    }

    const fileA = a.file ?? '';
    const fileB = b.file ?? '';
    const fileDiff = fileA.localeCompare(fileB);
    if (fileDiff !== 0) return fileDiff;

    return (a.line ?? 0) - (b.line ?? 0);
  });

  return sorted.map((f, idx) => ({
    ...f,
    id: `F-${String(idx + 1).padStart(2, '0')}`,
  }));
}

/**
 * Deduplicates findings across one or more models and applies dual-model consensus upgrade:
 * - Same-model duplicates are deduplicated WITHOUT severity escalation (`consensusCount = 1`).
 * - Distinct-model duplicates (`uniqueModels.size >= 2`) upgrade base severity by 1 level:
 *   `P2 -> P1`, `P1 -> P0`, `P0 -> P0` (capped at `P0`).
 * - Sorts final findings with `[P0 跨仓契约冲突]` pinned at the absolute top.
 */
export function mergeAndUpgradeFindings(allFindings: ReviewFinding[]): ReviewFinding[] {
  interface Cluster {
    representative: ReviewFinding;
    baseSeverity: ReviewSeverity;
    models: Set<string>;
    descriptions: string[];
    suggestions: string[];
  }

  const clusters: Cluster[] = [];

  for (const finding of allFindings) {
    let matched: Cluster | undefined;
    for (const cluster of clusters) {
      if (areFindingsEquivalent(cluster.representative, finding)) {
        matched = cluster;
        break;
      }
    }

    if (!matched) {
      clusters.push({
        representative: { ...finding },
        baseSeverity: finding.originalSeverity ?? finding.severity,
        models: new Set(finding.models),
        descriptions: [finding.description],
        suggestions: finding.suggestion ? [finding.suggestion] : [],
      });
      continue;
    }

    for (const m of finding.models) {
      matched.models.add(m);
    }

    const incomingBase = finding.originalSeverity ?? finding.severity;
    if (SEVERITY_RANK[incomingBase] > SEVERITY_RANK[matched.baseSeverity]) {
      matched.baseSeverity = incomingBase;
    }

    if (finding.isCrossRepoContract) {
      matched.representative.isCrossRepoContract = true;
      matched.representative.category = 'cross-repo-contract';
    }
    if (!matched.representative.repo && finding.repo) {
      matched.representative.repo = finding.repo;
    }
    if (!matched.representative.file && finding.file) {
      matched.representative.file = finding.file;
    }
    if (matched.representative.line === undefined && finding.line !== undefined) {
      matched.representative.line = finding.line;
    }

    const normDesc = finding.description.trim().toLowerCase();
    if (
      normDesc &&
      !matched.descriptions.some((d) => d.trim().toLowerCase() === normDesc)
    ) {
      matched.descriptions.push(finding.description.trim());
    }

    if (finding.suggestion) {
      const normSug = finding.suggestion.trim().toLowerCase();
      if (
        normSug &&
        !matched.suggestions.some((s) => s.trim().toLowerCase() === normSug)
      ) {
        matched.suggestions.push(finding.suggestion.trim());
      }
    }
  }

  const merged: ReviewFinding[] = clusters.map((cluster) => {
    const uniqueModels = Array.from(cluster.models);
    const hasConsensus = uniqueModels.length >= 2;
    let finalSeverity = cluster.baseSeverity;
    let consensusUpgraded = false;

    if (hasConsensus) {
      const upgraded = upgradeSeverityOneStep(cluster.baseSeverity);
      finalSeverity = upgraded.severity;
      consensusUpgraded = upgraded.upgraded;
    }

    const combinedDescription =
      cluster.descriptions.length === 1
        ? cluster.descriptions[0]!
        : cluster.descriptions.join('\n\n- **补充视角**: ');

    const combinedSuggestion =
      cluster.suggestions.length === 0
        ? undefined
        : cluster.suggestions.length === 1
          ? cluster.suggestions[0]!
          : cluster.suggestions.join('；');

    return {
      ...cluster.representative,
      severity: finalSeverity,
      originalSeverity: cluster.baseSeverity,
      description: combinedDescription,
      ...(combinedSuggestion ? { suggestion: combinedSuggestion } : {}),
      models: uniqueModels,
      consensusUpgraded,
      consensusCount: uniqueModels.length,
    };
  });

  return sortReviewFindings(merged);
}

function mergeAssumptionsAcrossModels(lists: TaskAssumption[][]): TaskAssumption[] {
  const merged: TaskAssumption[] = [];

  for (const list of lists) {
    for (const item of list) {
      const itemTokens = extractSimilarityTokens(`${item.question} ${item.defaultChoice}`);
      const existing = merged.find((prev) => {
        if (prev.question.trim().toLowerCase() === item.question.trim().toLowerCase()) {
          return true;
        }
        const prevTokens = extractSimilarityTokens(`${prev.question} ${prev.defaultChoice}`);
        return jaccardSimilarity(prevTokens, itemTokens) >= 0.5;
      });

      if (!existing) {
        merged.push({ ...item });
      } else {
        // Strictest risk classification wins (`architectural` overrides `local`)
        if (item.impact === 'architectural') {
          existing.impact = 'architectural';
        }
        if (item.rationale && !existing.rationale.includes(item.rationale)) {
          existing.rationale = existing.rationale
            ? `${existing.rationale}；${item.rationale}`
            : item.rationale;
        }
      }
    }
  }

  return sortAndReindexAssumptions(merged);
}

// ---------------------------------------------------------------------------
// Design Review Parsing, Merging & Rendering
// ---------------------------------------------------------------------------

export function parseDesignReviewOutput(
  rawOutput: string,
  modelId: string,
  role: DesignReviewRole,
): ParsedDesignReview {
  const extracted = extractJsonFromOutput(rawOutput, {
    preferredKeys: DESIGN_SCHEMA_KEYS,
    requirePreferredKey: true,
    requiredAnyKey: DESIGN_CORE_KEYS,
  });

  if (!extracted.ok || !extracted.data) {
    return {
      modelId,
      role,
      verdict: 'unknown',
      summary: `模型 "${modelId}" 输出未能提取为合法 JSON，已降级完整保留原始评审正文。`,
      fatalContradiction: false,
      assumptions: [],
      findings: [],
      implementationNotes: [],
      extractStrategy: 'fallback',
      parseFallback: true,
      rawOutput,
      warnings: [
        `[JSON_PARSE_FALLBACK] Model "${modelId}" did not return valid review JSON (${extracted.error ?? 'unknown error'}). Raw output preserved verbatim.`,
      ],
    };
  }

  const data = extracted.data;
  const findings = sortReviewFindings(
    normalizeFindingsArray(data.findings ?? data.issues, modelId),
  );
  const assumptions = normalizeAssumptionsArray(data.assumptions);

  const fatalContradiction =
    readBooleanStrict(data.fatal_contradiction) ||
    readBooleanStrict(data.fatalContradiction) ||
    (typeof data.verdict === 'string' && data.verdict.trim().toLowerCase() === 'halt');

  const fatalReasonRaw = readNonEmptyString(data.fatal_reason, data.fatalReason);
  const summary =
    readNonEmptyString(data.summary) ||
    (fatalContradiction && fatalReasonRaw
      ? fatalReasonRaw
      : `已完成 ${role} 阶段设计审查，共识别 ${findings.length} 项问题、${assumptions.length} 项默认假设。`);

  const fatalReason = fatalContradiction
    ? fatalReasonRaw || summary || findings[0]?.description || '检测到不可调和的致命业务矛盾，需要用户决策后继续。'
    : undefined;

  const verdict = normalizeDesignVerdict(data.verdict, fatalContradiction, findings);

  const rawNotes = data.implementation_notes ?? data.implementationNotes;
  const implementationNotes = Array.isArray(rawNotes)
    ? rawNotes
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .map((n) => n.trim())
    : [];

  const finalDesignMarkdown =
    readNonEmptyString(
      data.final_design_markdown,
      data.finalDesignMarkdown,
      data.final_design_summary,
      data.finalDesignSummary,
      data.revised_sections_markdown,
      data.revisedSectionsMarkdown,
    ) || undefined;

  const warnings: string[] = [];
  if (extracted.repairedEscapesCount && extracted.repairedEscapesCount > 0) {
    warnings.push(
      `[JSON_ESCAPE_REPAIRED] Auto-repaired ${extracted.repairedEscapesCount} invalid JSON escape sequence(s) in model "${modelId}" output (e.g. Markdown \\|).`,
    );
  }

  return {
    modelId,
    role,
    verdict,
    summary,
    fatalContradiction,
    ...(fatalReason ? { fatalReason } : {}),
    assumptions,
    findings,
    implementationNotes,
    ...(finalDesignMarkdown ? { finalDesignMarkdown } : {}),
    extractStrategy: extracted.strategy,
    parseFallback: false,
    ...(extracted.repairedEscapesCount ? { repairedEscapesCount: extracted.repairedEscapesCount } : {}),
    rawOutput,
    warnings,
  };
}

export function mergeDesignReviews(
  reviews: ParsedDesignReview[],
  role: DesignReviewRole,
): MergedDesignReview {
  if (reviews.length === 0) {
    return {
      role,
      verdict: 'unknown',
      summary: '无可用的模型审查输出。',
      fatalContradiction: false,
      assumptions: [],
      findings: [],
      implementationNotes: [],
      models: [],
      fallbackModels: [],
      rawFallbacks: [],
      warnings: ['No model outputs provided for design review merge.'],
    };
  }

  const models = reviews.map((r) => r.modelId);
  const fallbackModels = reviews.filter((r) => r.parseFallback).map((r) => r.modelId);
  const rawFallbacks = reviews
    .filter((r) => r.parseFallback)
    .map((r) => ({ modelId: r.modelId, rawOutput: r.rawOutput }));
  const warnings = reviews.flatMap((r) => r.warnings);

  const fatalTriggers = reviews.filter((r) => r.fatalContradiction);
  const fatalContradiction = fatalTriggers.length > 0;
  const fatalReason = fatalContradiction
    ? fatalTriggers
        .map((r) =>
          reviews.length > 1
            ? `[${r.modelId}] ${r.fatalReason ?? r.summary}`
            : (r.fatalReason ?? r.summary),
        )
        .join('；')
    : undefined;

  const findings = mergeAndUpgradeFindings(reviews.flatMap((r) => r.findings));
  const assumptions = mergeAssumptionsAcrossModels(reviews.map((r) => r.assumptions));

  const implementationNotes = Array.from(
    new Set(reviews.flatMap((r) => r.implementationNotes)),
  );

  const finalDesignMarkdown = reviews
    .map((r) => r.finalDesignMarkdown)
    .filter((md): md is string => Boolean(md && md.trim()))
    .join('\n\n---\n\n') || undefined;

  let verdict: DesignVerdict = 'unknown';
  if (fatalContradiction) {
    verdict = 'halt';
  } else if (reviews.some((r) => r.verdict === 'revise') || findings.some((f) => f.severity === 'P0')) {
    verdict = 'revise';
  } else if (reviews.some((r) => r.verdict === 'approve')) {
    verdict = 'approve';
  }

  const summary =
    reviews.length === 1
      ? reviews[0]!.summary
      : reviews
          .map((r) => `- **${r.modelId}**: ${r.summary}`)
          .join('\n');

  return {
    role,
    verdict,
    summary,
    fatalContradiction,
    ...(fatalReason ? { fatalReason } : {}),
    assumptions,
    findings,
    implementationNotes,
    ...(finalDesignMarkdown ? { finalDesignMarkdown } : {}),
    models,
    fallbackModels,
    rawFallbacks,
    warnings,
  };
}

function formatFindingBadge(f: ReviewFinding): string {
  if (f.severity === 'P0' && f.isCrossRepoContract) {
    return '[P0 跨仓契约冲突]';
  }
  if (f.isCrossRepoContract) {
    return `[${f.severity} 跨仓契约]`;
  }
  return `[${f.severity}]`;
}

function formatConsensusTag(f: ReviewFinding): string {
  if (f.consensusUpgraded && f.originalSeverity) {
    return ` · **共识升级 ${f.originalSeverity}→${f.severity} (${f.consensusCount} 模型)**`;
  }
  if (f.consensusCount >= 2) {
    const capNote = f.severity === 'P0' ? ' · P0 封顶' : '';
    return ` · **共识确认 (${f.consensusCount} 模型${capNote})**`;
  }
  return '';
}

function renderFindingMarkdownBlock(f: ReviewFinding): string {
  const badge = formatFindingBadge(f);
  const consensusTag = formatConsensusTag(f);
  const locParts: string[] = [];
  if (f.repo) locParts.push(`仓库: \`${f.repo}\``);
  if (f.file) locParts.push(`位置: \`${f.file}${f.line ? `:${f.line}` : ''}\``);
  locParts.push(`分类: \`${f.category}\``);
  locParts.push(`来源模型: ${f.models.map((m) => `\`${m}\``).join(', ')}`);

  const lines: string[] = [
    `### ${f.id} ${badge} ${f.title}${consensusTag}`,
    `- ${locParts.join(' | ')}`,
    `- **风险与说明**: ${f.description}`,
  ];
  if (f.suggestion) {
    lines.push(`- **建议修复**: ${f.suggestion}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Renders top-pinned graded business assumptions:
 * 1. `[架构联动]` (`architectural`) pinned FIRST with explicit `--role delta` command hint
 * 2. `[局部改动]` (`local`) listed directly below
 */
export function renderGradedAssumptionsSection(
  assumptions: TaskAssumption[],
  taskId: string,
): string {
  const sorted = sortAndReindexAssumptions(assumptions);
  const architectural = sorted.filter((a) => a.impact === 'architectural');
  const local = sorted.filter((a) => a.impact === 'local');

  const lines: string[] = [
    '## 置顶汇总：默认业务假设分级确认',
    '',
  ];

  if (sorted.length === 0) {
    lines.push('> 无未确认业务默认假设，可直接按方案推进。');
    lines.push('');
    return lines.join('\n');
  }

  lines.push(
    `- **汇总统计**: \`${architectural.length}\` 项 \`[架构联动]\`（需重点确认），\`${local.length}\` 项 \`[局部改动]\`（可按需微调，无需重审）。`,
  );
  lines.push('');

  if (architectural.length > 0) {
    lines.push('### `[架构联动]` 假设（高影响 · 推翻后需增量复核）');
    lines.push('');
    for (const item of architectural) {
      lines.push(`- **[架构联动] ${item.id}**：${item.question}`);
      lines.push(`  - **默认采纳**: ${item.defaultChoice}`);
      if (item.rationale) {
        lines.push(`  - **联动影响**: ${item.rationale}`);
      }
    }
    lines.push('');
    lines.push(
      '> 若你推翻了上方任意 `[架构联动]` 默认假设，只需修改对应章节后执行一次 30 秒增量复核（无需重跑全流程）：',
    );
    lines.push('> ```bash');
    lines.push(`> council review-design ${taskId} --role delta`);
    lines.push('> ```');
    lines.push('');
  }

  if (local.length > 0) {
    lines.push('### `[局部改动]` 假设（低影响 · 微调后可直接编码）');
    lines.push('');
    for (const item of local) {
      lines.push(`- **[局部改动] ${item.id}**：${item.question}`);
      lines.push(`  - **默认采纳**: ${item.defaultChoice}`);
      if (item.rationale) {
        lines.push(`  - **说明**: ${item.rationale}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

export interface RenderDesignMarkdownContext {
  taskId: string;
  taskTitle: string;
  inputFilename?: string;
  failedModels?: FailedModelRun[];
  dirtyWriteWarning?: string;
  /** Prior assumptions retained in `task.json` so JSON fallback never renders a misleading "no assumptions" banner. */
  preservedAssumptions?: TaskAssumption[];
  /** Baseline design spec (e.g. `03-design-v2.md`) auto-appended verbatim for lightweight `--role judge` runs. */
  baselineDesignMarkdown?: string;
  baselineSourceFilename?: string;
}

export function renderDesignReviewMarkdown(
  merged: MergedDesignReview,
  context: RenderDesignMarkdownContext,
): string {
  const lines: string[] = [];

  if (merged.role === 'critic') {
    const titleSuffix = merged.fatalContradiction
      ? ' — ⛔ 致命业务矛盾熔断 (DESIGN HALT)'
      : '';
    lines.push(`# Stage 2 设计对抗审查报告（Critic）${titleSuffix}`);
  } else if (merged.role === 'judge') {
    const titleSuffix = merged.fatalContradiction
      ? ' — ⛔ 致命业务矛盾熔断 (DESIGN HALT)'
      : '';
    lines.push(`# Stage 4 设计终审定稿（Judge）${titleSuffix}`);
  } else {
    lines.push('# Stage 4 架构联动增量复核报告（Delta）');
  }

  lines.push('');
  lines.push(`- **Task**: \`${context.taskId}\` — ${context.taskTitle}`);
  lines.push(`- **Role**: \`${merged.role}\``);
  lines.push(`- **Review Models**: ${merged.models.map((m) => `\`${m}\``).join(', ') || '(none)'}`);
  if (context.inputFilename) {
    lines.push(`- **Input Document**: \`${context.inputFilename}\``);
  }
  lines.push(`- **Verdict**: \`${merged.verdict}\` | **fatal_contradiction**: \`${merged.fatalContradiction}\``);
  lines.push(`- **Generated At**: ${new Date().toISOString()}`);
  lines.push('');

  if (context.dirtyWriteWarning) {
    lines.push(`> ⚠️ **READ-ONLY VIOLATION**: ${context.dirtyWriteWarning}`);
    lines.push('');
  }

  if (merged.fatalContradiction) {
    const safeFatalReason = (merged.fatalReason ?? '未提供具体原因').replace(/\r?\n/g, '\n> ');
    lines.push('> ⛔ **DESIGN HALT — 检测到致命业务矛盾（`fatal_contradiction: true`）**');
    lines.push(`> **熔断原因**: ${safeFatalReason}`);
    lines.push('> **流程状态**: 已提前熔断，默认阻断直接进入 `judge` 终审以节省 Opus 额度。');
    lines.push(
      `> **恢复方式**: 请先与用户确认并更新 \`decisions.md\` / \`01-design-v1.md\`，然后重新执行 \`council review-design ${context.taskId} --role critic\` 解除熔断。`,
    );
    lines.push('');
  }

  if (context.failedModels && context.failedModels.length > 0) {
    lines.push('> ⚠️ **部分模型执行失败（已保留健康同伴审查结果）**:');
    for (const f of context.failedModels) {
      lines.push(`> - \`${f.modelId}\`: ${f.retryHint}`);
    }
    lines.push('');
  }

  if (merged.warnings.length > 0) {
    lines.push('## 解析与运行告警');
    lines.push('');
    for (const w of merged.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  const allModelsFallback =
    merged.models.length > 0 && merged.fallbackModels.length === merged.models.length;

  // Top-pinned graded business assumptions: NEVER claim "无未确认假设" when JSON parsing fell back!
  if (merged.rawFallbacks.length > 0 && merged.assumptions.length === 0) {
    lines.push('## 置顶汇总：默认业务假设分级确认');
    lines.push('');
    lines.push(
      '> ⚠️ **JSON 解析降级警告（`JSON_PARSE_FALLBACK`）**：模型输出未能提取为结构化 JSON，无法自动解析本轮默认假设与发现问题。请务必核对下方原始模型输出（或重跑本阶段评审），切勿误判为“无未确认假设”！',
    );
    lines.push('');
    if (context.preservedAssumptions && context.preservedAssumptions.length > 0) {
      lines.push(
        '> 以下为 `task.json` 保留的上一阶段默认假设（仅供参考，最终结论请以人工核对下方原始输出为准）：',
      );
      lines.push('');
      const preservedRendered = renderGradedAssumptionsSection(
        context.preservedAssumptions,
        context.taskId,
      )
        .replace(/^## 置顶汇总：默认业务假设分级确认\r?\n\r?\n/, '')
        .trimEnd();
      lines.push(preservedRendered);
      lines.push('');
    }
  } else if (merged.role === 'judge' || merged.role === 'delta' || merged.assumptions.length > 0) {
    lines.push(renderGradedAssumptionsSection(merged.assumptions, context.taskId).trimEnd());
    lines.push('');
  }

  lines.push('## 审查结论摘要');
  lines.push('');
  lines.push(merged.summary);
  lines.push('');

  if (merged.findings.length > 0) {
    lines.push(`## 审查发现问题（共 ${merged.findings.length} 项）`);
    lines.push('');
    for (const finding of merged.findings) {
      lines.push(renderFindingMarkdownBlock(finding).trimEnd());
      lines.push('');
    }
  } else if (merged.rawFallbacks.length === 0) {
    lines.push('## 审查发现问题');
    lines.push('');
    lines.push('_未发现阻塞性设计缺陷。_');
    lines.push('');
  }

  if (merged.implementationNotes.length > 0) {
    lines.push('## Phase B 编码期必须遵守的工程约束');
    lines.push('');
    for (const note of merged.implementationNotes) {
      lines.push(`- ${note}`);
    }
    lines.push('');
  }

  if (merged.finalDesignMarkdown) {
    lines.push('## 收敛定稿规格说明');
    lines.push('');
    lines.push(merged.finalDesignMarkdown);
    lines.push('');
  }

  // Lightweight Judge baseline auto-composition: append `03-design-v2.md` verbatim when Judge
  // emitted structured rulings without duplicating the full baseline spec inside JSON.
  const trimmedBaseline = context.baselineDesignMarkdown?.trim() ?? '';
  if (
    merged.role === 'judge' &&
    !merged.fatalContradiction &&
    merged.rawFallbacks.length === 0 &&
    trimmedBaseline.length > 0
  ) {
    const judgeSpecLen = merged.finalDesignMarkdown?.trim().length ?? 0;
    const judgeAlreadyDuplicatedBaseline =
      judgeSpecLen > 0 && judgeSpecLen >= Math.floor(trimmedBaseline.length * 0.6);
    if (!judgeAlreadyDuplicatedBaseline) {
      const sourceLabel = context.baselineSourceFilename || context.inputFilename || '03-design-v2.md';
      lines.push(`## 定稿设计基线（来自 \`${sourceLabel}\`）`);
      lines.push('');
      lines.push(
        `> 本节由 \`council\` 自动无损拼合自 \`${sourceLabel}\`；若上方终审裁决、发现问题或 Phase B 工程约束与下方基线存在冲突，以上方终审裁决为准。`,
      );
      lines.push('');
      lines.push(trimmedBaseline);
      lines.push('');
    }
  }

  if (merged.role === 'judge' && !merged.fatalContradiction) {
    lines.push('## Phase B 干净会话交接口令');
    lines.push('');
    if (allModelsFallback) {
      lines.push(
        '> ⚠️ **请先人工确认下方原始评审输出或重跑 `council review-design --role judge`**；确认无阻塞项后再继续编码或新开干净会话粘贴：',
      );
    } else {
      lines.push('> 确认上方默认假设无误后，可直接在当前会话进入编码，或新开干净会话粘贴：');
    }
    lines.push('```text');
    lines.push(`/saas-flow impl ${context.taskId}`);
    lines.push('```');
    lines.push('');
  }

  if (merged.rawFallbacks.length > 0) {
    lines.push('## 原始模型输出（JSON 解析降级保留）');
    lines.push('');
    for (const fb of merged.rawFallbacks) {
      lines.push(`### Model \`${fb.modelId}\` Raw Output`);
      lines.push('');
      lines.push(fb.rawOutput.trim() || '_(empty output)_');
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// Code Review Parsing, Dual-Model Consensus Merging & Rendering
// ---------------------------------------------------------------------------

export function parseCodeReviewOutput(
  rawOutput: string,
  modelId: string,
): ParsedCodeReview {
  const extracted = extractJsonFromOutput(rawOutput, {
    preferredKeys: CODE_REVIEW_SCHEMA_KEYS,
    requirePreferredKey: true,
    requiredAnyKey: CODE_REVIEW_CORE_KEYS,
  });

  if (!extracted.ok || !extracted.data) {
    return {
      modelId,
      verdict: 'unknown',
      summary: `模型 "${modelId}" 输出未能提取为合法 JSON，已降级完整保留原始审查正文。`,
      findings: [],
      extractStrategy: 'fallback',
      parseFallback: true,
      rawOutput,
      warnings: [
        `[JSON_PARSE_FALLBACK] Model "${modelId}" did not return valid code review JSON (${extracted.error ?? 'unknown error'}). Raw output preserved verbatim.`,
      ],
    };
  }

  const data = extracted.data;
  const rawFindings =
    data.findings ?? data.issues ?? data.comments ?? data.review_comments ?? data.blocking_issues;
  const findings = sortReviewFindings(normalizeFindingsArray(rawFindings, modelId));
  const verdict = normalizeCodeVerdict(data.verdict, findings);
  const summary =
    readNonEmptyString(data.summary) ||
    `模型 ${modelId} 完成多仓代码审查，共报告 ${findings.length} 项问题。`;

  const warnings: string[] = [];
  if (extracted.repairedEscapesCount && extracted.repairedEscapesCount > 0) {
    warnings.push(
      `[JSON_ESCAPE_REPAIRED] Auto-repaired ${extracted.repairedEscapesCount} invalid JSON escape sequence(s) in model "${modelId}" output.`,
    );
  }

  return {
    modelId,
    verdict,
    summary,
    findings,
    extractStrategy: extracted.strategy,
    parseFallback: false,
    ...(extracted.repairedEscapesCount ? { repairedEscapesCount: extracted.repairedEscapesCount } : {}),
    rawOutput,
    warnings,
  };
}

export function mergeCodeReviews(reviews: ParsedCodeReview[]): MergedCodeReview {
  if (reviews.length === 0) {
    return {
      verdict: 'unknown',
      summary: '无可用的代码审查结果。',
      findings: [],
      models: [],
      fallbackModels: [],
      rawFallbacks: [],
      warnings: ['No model outputs provided for code review merge.'],
      stats: {
        total: 0,
        crossRepoP0: 0,
        p0: 0,
        p1: 0,
        p2: 0,
        consensusUpgraded: 0,
        consensusConfirmed: 0,
      },
    };
  }

  const models = reviews.map((r) => r.modelId);
  const fallbackModels = reviews.filter((r) => r.parseFallback).map((r) => r.modelId);
  const rawFallbacks = reviews
    .filter((r) => r.parseFallback)
    .map((r) => ({ modelId: r.modelId, rawOutput: r.rawOutput }));
  const warnings = reviews.flatMap((r) => r.warnings);

  const findings = mergeAndUpgradeFindings(reviews.flatMap((r) => r.findings));

  const crossRepoP0 = findings.filter((f) => f.severity === 'P0' && f.isCrossRepoContract).length;
  const p0 = findings.filter((f) => f.severity === 'P0').length;
  const p1 = findings.filter((f) => f.severity === 'P1').length;
  const p2 = findings.filter((f) => f.severity === 'P2').length;
  const consensusUpgraded = findings.filter((f) => f.consensusUpgraded).length;
  const consensusConfirmed = findings.filter((f) => f.consensusCount >= 2).length;

  let verdict: CodeReviewVerdict = 'approve';
  if (reviews.every((r) => r.parseFallback)) {
    verdict = 'unknown';
  } else if (p0 > 0 || p1 > 0 || reviews.some((r) => r.verdict === 'request-changes')) {
    verdict = 'request-changes';
  } else if (fallbackModels.length > 0) {
    verdict = 'comment';
    warnings.push(
      `[PARTIAL_PARSE_FALLBACK] Model(s) ${fallbackModels.join(', ')} fell back to raw text; verdict downgraded to "comment" for manual verification.`,
    );
  } else if (reviews.some((r) => r.verdict === 'comment')) {
    verdict = 'comment';
  } else {
    // Unanimous `approve` remains `approve` even when non-blocking P2 suggestions exist
    verdict = 'approve';
  }

  const summary =
    reviews.length === 1
      ? reviews[0]!.summary
      : reviews.map((r) => `- **${r.modelId}**: ${r.summary}`).join('\n');

  return {
    verdict,
    summary,
    findings,
    models,
    fallbackModels,
    rawFallbacks,
    warnings,
    stats: {
      total: findings.length,
      crossRepoP0,
      p0,
      p1,
      p2,
      consensusUpgraded,
      consensusConfirmed,
    },
  };
}

export interface RenderCodeReviewMarkdownContext {
  taskId: string;
  taskTitle: string;
  gatesReport?: FastGatesReport;
  contextPack?: ContextPack;
  failedModels?: FailedModelRun[];
  dirtyWriteWarning?: string;
  mergedFromCacheModels?: string[];
}

export function renderCodeReviewMarkdown(
  merged: MergedCodeReview,
  context: RenderCodeReviewMarkdownContext,
): string {
  const lines: string[] = [
    '# Stage 6 多仓代码双审共识报告（Code Review）',
    '',
    `- **Task**: \`${context.taskId}\` — ${context.taskTitle}`,
    `- **Review Models**: ${merged.models.map((m) => `\`${m}\``).join(', ') || '(none)'}`,
    `- **Verdict**: \`${merged.verdict}\``,
    `- **Findings Summary**: 共 ${merged.stats.total} 项（\`[P0 跨仓契约冲突]\`: ${merged.stats.crossRepoP0} | \`P0\`: ${merged.stats.p0} | \`P1\`: ${merged.stats.p1} | \`P2\`: ${merged.stats.p2} | 共识确认: ${merged.stats.consensusConfirmed}，共识升级: ${merged.stats.consensusUpgraded}）`,
  ];

  if (context.mergedFromCacheModels && context.mergedFromCacheModels.length > 0) {
    lines.push(
      `- **Peer Cache Merged**: 已自动合并健康同伴缓存 ${context.mergedFromCacheModels.map((m) => `\`${m}\``).join(', ')}`,
    );
  }
  if (context.gatesReport) {
    lines.push(`- **Fast Gates**: ${context.gatesReport.summary}`);
  }
  if (context.contextPack) {
    lines.push(
      `- **Context Pack**: ${context.contextPack.stats.includedFiles} file(s) (${context.contextPack.stats.highRiskFiles} high-risk, ${context.contextPack.stats.excludedSensitive} sensitive excluded)`,
    );
  }
  lines.push(`- **Generated At**: ${new Date().toISOString()}`);
  lines.push('');

  if (context.dirtyWriteWarning) {
    lines.push(`> ⚠️ **READ-ONLY VIOLATION**: ${context.dirtyWriteWarning}`);
    lines.push('');
  }

  if (context.failedModels && context.failedModels.length > 0) {
    lines.push('> ⚠️ **部分审查模型执行失败（已保留健康同伴结果并写入缓存）**:');
    for (const f of context.failedModels) {
      lines.push(`> - \`${f.modelId}\`: ${f.retryHint}`);
    }
    lines.push(
      '> 执行上述 `--only <model>` 命令补跑后，将自动与本次缓存的健康同伴结果合并产出双审共识。',
    );
    lines.push('');
  }

  if (merged.warnings.length > 0) {
    lines.push('## 解析与运行告警');
    lines.push('');
    for (const w of merged.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push('');
  }

  // Absolute top pinned call-out for [P0 跨仓契约冲突]
  const crossRepoP0Findings = merged.findings.filter(
    (f) => f.severity === 'P0' && f.isCrossRepoContract,
  );
  if (crossRepoP0Findings.length > 0) {
    lines.push('## 🚨 绝对置顶：[P0 跨仓契约冲突]');
    lines.push('');
    lines.push(
      '> 以下跨仓契约冲突会直接导致 Vue / Python / Go 联调或线上故障，**必须优先修复**：',
    );
    lines.push('');
    for (const f of crossRepoP0Findings) {
      const loc = f.file ? ` (\`${f.repo ? `${f.repo}:` : ''}${f.file}${f.line ? `:${f.line}` : ''}\`)` : '';
      lines.push(`- **${f.id} [P0 跨仓契约冲突]** ${f.title}${loc}${formatConsensusTag(f)}`);
    }
    lines.push('');
  }

  lines.push('## 审查总结');
  lines.push('');
  lines.push(merged.summary);
  lines.push('');

  lines.push(`## 问题明细（按优先级与共识排序，共 ${merged.findings.length} 项）`);
  lines.push('');
  if (merged.findings.length === 0) {
    if (merged.rawFallbacks.length === 0) {
      lines.push('_未发现代码缺陷，可直接进入 Stage 8 验证清单。_');
      lines.push('');
    } else {
      lines.push('_未从 JSON 中提取出结构化问题，请直接阅读下方降级保留的原始审查正文。_');
      lines.push('');
    }
  } else {
    for (const f of merged.findings) {
      lines.push(renderFindingMarkdownBlock(f).trimEnd());
      lines.push('');
    }
  }

  if (merged.rawFallbacks.length > 0) {
    lines.push('## 原始模型输出（JSON 解析降级保留）');
    lines.push('');
    for (const fb of merged.rawFallbacks) {
      lines.push(`### Model \`${fb.modelId}\` Raw Output`);
      lines.push('');
      lines.push(fb.rawOutput.trim() || '_(empty output)_');
      lines.push('');
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
