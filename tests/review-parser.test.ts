import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getUserPromptsDir } from '../src/paths.js';
import {
  loadTemplate,
  renderTemplate,
  resolveBuiltinTemplatesDir,
  TEMPLATE_NAMES,
} from '../src/prompts.js';
import {
  extractJsonFromOutput,
  mergeCodeReviews,
  mergeDesignReviews,
  parseCodeReviewOutput,
  parseDesignReviewOutput,
  renderCodeReviewMarkdown,
  renderDesignReviewMarkdown,
  renderGradedAssumptionsSection,
} from '../src/review-parser.js';

describe('Milestone 4: Prompt Templates & Path Traversal Protection', () => {
  let tmpRoot: string;
  let councilHome: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-prompts-'));
    councilHome = path.join(tmpRoot, '.dev-council');
    process.env.DEV_COUNCIL_HOME = councilHome;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.DEV_COUNCIL_HOME;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('resolves all 5 built-in templates via import.meta.url regardless of process.cwd()', () => {
    // Switch cwd to an unrelated temp folder to prove template loading never depends on process.cwd()
    process.chdir(tmpRoot);

    const builtinDir = resolveBuiltinTemplatesDir();
    expect(fs.existsSync(builtinDir)).toBe(true);

    for (const templateName of Object.values(TEMPLATE_NAMES)) {
      const loaded = loadTemplate(templateName, { homeDir: councilHome });
      expect(loaded.source).toBe('builtin');
      expect(loaded.content.length).toBeGreaterThan(100);
    }
  });

  it('supports ~/.dev-council/prompts/ user overrides and blocks path traversal & symlink escape', () => {
    const promptsDir = getUserPromptsDir(councilHome);
    fs.mkdirSync(path.join(promptsDir, 'rubrics'), { recursive: true });
    fs.writeFileSync(
      path.join(promptsDir, 'rubrics', 'saas-design-critic.md'),
      '# CUSTOM_USER_CRITIC_RUBRIC\n',
      'utf8',
    );

    const overridden = loadTemplate(TEMPLATE_NAMES.designCriticRubric, { homeDir: councilHome });
    expect(overridden.source).toBe('user-override');
    expect(overridden.content).toContain('CUSTOM_USER_CRITIC_RUBRIC');

    // Non-overridden template still loads from built-in templates/
    const builtinDesign = loadTemplate(TEMPLATE_NAMES.design, { homeDir: councilHome });
    expect(builtinDesign.source).toBe('builtin');

    // Lexical path traversal attacks must be blocked
    const traversalAttacks = [
      '../config.yaml',
      '..\\config.yaml',
      'rubrics/../../secret.md',
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'design-template.md\0.txt',
      '   ',
      './design-template.md',
    ];
    for (const bad of traversalAttacks) {
      expect(() => loadTemplate(bad, { homeDir: councilHome })).toThrow(/Invalid template name|empty/);
    }

    // Symlink escape attack inside ~/.dev-council/prompts/ must be blocked
    const outsideSecret = path.join(tmpRoot, 'outside-secret.md');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_SHOULD_NOT_LOAD', 'utf8');
    const symlinkPath = path.join(promptsDir, 'design-template.md');

    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows runners without Developer Mode / SeCreateSymbolicLinkPrivilege may throw EPERM
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      expect(() => loadTemplate(TEMPLATE_NAMES.design, { homeDir: councilHome })).toThrow(
        /escapes/,
      );
    }
  });

  it('renders {{VAR}} placeholders in a single pass without re-interpolating injected tokens', () => {
    const rendered = renderTemplate('Title: {{TITLE}}\nDesc: {{DESC}}\nUnset: {{UNKNOWN}}', {
      TITLE: '{{DESC}} $& literal',
      DESC: 'SAFE_DESC',
    });
    expect(rendered).toBe('Title: {{DESC}} $& literal\nDesc: SAFE_DESC\nUnset: {{UNKNOWN}}');
  });
});

describe('Milestone 4: 3-Layer Fault-Tolerant JSON Extraction', () => {
  it('Layer 1 (direct): parses trimmed JSON with UTF-8 BOM directly', () => {
    const raw = '\uFEFF  {"verdict": "approve", "summary": "Clean", "findings": []}  \n';
    const res = extractJsonFromOutput(raw);
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('direct');
    expect(res.data?.verdict).toBe('approve');
  });

  it('Layer 2 (code-fence): extracts the best JSON block from markdown prose with multiple fences', () => {
    const raw = [
      'Here is a non-JSON diff excerpt:',
      '```diff',
      '+ tenant_id = req.tenant_id',
      '```',
      '',
      'And an illustrative payload:',
      '```json',
      '{"example_only": true}',
      '```',
      '',
      'Final structured review:',
      '```JSON',
      '{',
      '  "verdict": "request-changes",',
      '  "summary": "Found tenant isolation bug",',
      '  "findings": []',
      '}',
      '```',
    ].join('\r\n');

    const parsed = parseCodeReviewOutput(raw, 'agy-neon');
    expect(parsed.parseFallback).toBe(false);
    expect(parsed.extractStrategy).toBe('code-fence');
    expect(parsed.verdict).toBe('request-changes');
    expect(parsed.summary).toContain('tenant isolation');
  });

  it('Layer 3 (balanced-scan): extracts JSON despite prose unmatched quotes, unclosed braces, Go snippets, and escaped braces/quotes inside JSON strings', () => {
    const raw = [
      'Checked the file with an unmatched " quote and stray { brace.',
      'Also inspected Go snippet: func Charge(m map[string]int) { return }',
      'Structured output follows directly:',
      '{',
      '  "verdict": "request-changes",',
      '  "summary": "Bad map{string}int and escaped quote \\"tenant_id\\" with backslash \\\\",',
      '  "findings": [',
      '    {',
      '      "severity": "P1",',
      '      "category": "tenant-isolation",',
      '      "title": "Missing tenant_id in query",',
      '      "file": "app/billing.py",',
      '      "line": 42,',
      '      "description": "Code uses `SELECT * FROM invoices` without `{tenant_id}` filter"',
      '    }',
      '  ]',
      '}',
      'Hope that helps!',
    ].join('\n');

    const parsed = parseCodeReviewOutput(raw, 'agy-opus');
    expect(parsed.parseFallback).toBe(false);
    expect(parsed.extractStrategy).toBe('balanced-scan');
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]!.line).toBe(42);
    expect(parsed.summary).toContain('map{string}int');
  });

  it('Layer 4 (fallback): gracefully degrades on malformed JSON or plain markdown while preserving raw text verbatim', () => {
    const broken = '```json\n{"verdict": "request-changes", "findings": [\n```';
    const parsedBroken = parseCodeReviewOutput(broken, 'agy-neon');
    expect(parsedBroken.parseFallback).toBe(true);
    expect(parsedBroken.extractStrategy).toBe('fallback');
    expect(parsedBroken.rawOutput).toBe(broken);
    expect(parsedBroken.warnings.length).toBeGreaterThan(0);

    // Incidental non-review JSON snippet inside plain markdown prose must NOT hijack review parsing
    const plainProseWithSnippet =
      'Review notes: example body `{"tenant_id": "t_123"}` should be rejected when mismatched.\nPlease add RBAC checks.';
    const parsedProse = parseCodeReviewOutput(plainProseWithSnippet, 'agy-opus');
    expect(parsedProse.parseFallback).toBe(true);
    expect(parsedProse.rawOutput).toBe(plainProseWithSnippet);

    const merged = mergeCodeReviews([parsedBroken, parsedProse]);
    const md = renderCodeReviewMarkdown(merged, { taskId: 'demo', taskTitle: 'Demo' });
    expect(md).toContain('原始模型输出（JSON 解析降级保留）');
    expect(md).toContain('Please add RBAC checks.');
  });
});

describe('Milestone 4: Consensus Upgrade Deduplication, [P0 跨仓契约冲突] Pinning & Graded Assumptions', () => {
  it('upgrades dual-model consensus findings (P2->P1, P1->P0, P0 capped at P0), does not upgrade same-model duplicates, and pins [P0 跨仓契约冲突] at absolute top', () => {
    const neonRaw = JSON.stringify({
      verdict: 'request-changes',
      summary: 'Neon found contract mismatch, tenant leak, and minor perf issue',
      findings: [
        {
          severity: 'P0',
          category: 'tenant-isolation',
          title: 'Missing tenant_id filter on invoice delete',
          repo: 'py-api',
          file: 'app/routers/invoice.py',
          line: 88,
          description: 'DELETE query only checks invoice_id without tenant_id.',
          suggestion: 'Add WHERE tenant_id = current_tenant.id',
        },
        {
          severity: 'P1',
          category: 'concurrency-idempotency',
          title: '计费扣减缺少幂等键防重',
          repo: 'go-billing',
          file: 'internal/ledger.go',
          line: 50,
          description: '重试请求会导致重复扣费',
          suggestion: '增加 Idempotency-Key 唯一索引',
        },
        {
          severity: 'P2',
          category: 'performance',
          title: 'N+1 query in list seats',
          repo: 'py-api',
          file: 'app/services/seats.py',
          line: 20,
          description: 'Loops over members issuing individual queries.',
        },
        // Same-model duplicate of the P2 finding should deduplicate WITHOUT upgrading!
        {
          severity: 'P2',
          category: 'performance',
          title: 'Duplicate note: N+1 query in list seats',
          repo: 'py-api',
          file: 'app/services/seats.py',
          line: 21,
          description: 'Loops over members issuing individual queries.',
        },
        {
          severity: 'P2',
          category: 'logic-bug',
          title: 'Missing loading spinner guard on submit button',
          repo: 'web-console',
          file: 'src/views/Billing.vue',
          line: 15,
          description: 'Double click triggers duplicate POST.',
        },
        {
          severity: 'P0',
          category: 'cross-repo-contract',
          cross_repo_contract: true,
          title: 'Vue 发送 seatLimit 但 Python/Go 期望 seat_quota 导致 422',
          repo: 'web-console',
          file: 'src/api/billing.ts',
          line: 12,
          description: '前端字段名 seatLimit 与后端 Pydantic schema seat_quota 不一致。',
          suggestion: '统一前后端字段为 seat_quota',
        },
      ],
    });

    const opusRaw = JSON.stringify({
      verdict: 'request-changes',
      summary: 'Opus confirmed invoice tenant leak, idempotency race, and Vue loading double submit',
      findings: [
        // Confirms P0 -> must stay capped at P0 (not P-1!)
        {
          severity: 'P0',
          category: 'tenant-isolation',
          title: 'Missing tenant_id filter on invoice delete endpoint',
          file: 'py-api/app/routers/invoice.py',
          line: 90,
          description: 'Cross-tenant IDOR on invoice deletion.',
        },
        // Confirms P1 -> must upgrade P1 -> P0!
        {
          severity: 'P1',
          category: 'concurrency-idempotency',
          title: '计费扣减缺少幂等键防重复扣款',
          repo: 'go-billing',
          file: 'internal/ledger.go',
          line: 53,
          description: '并发重试会触发双倍扣减余额。',
        },
        // Confirms P2 -> must upgrade P2 -> P1!
        {
          severity: 'P2',
          category: 'logic-bug',
          title: 'Missing loading spinner guard on submit button',
          repo: 'web-console',
          file: 'src/views/Billing.vue',
          line: 16,
          description: 'Rapid double click sends concurrent mutations.',
        },
      ],
    });

    const neon = parseCodeReviewOutput(neonRaw, 'agy-neon');
    const opus = parseCodeReviewOutput(opusRaw, 'agy-opus');
    const merged = mergeCodeReviews([neon, opus]);

    // 1. [P0 跨仓契约冲突] MUST be index 0 (absolute top), even ahead of 2-model consensus P0!
    expect(merged.findings[0]!.isCrossRepoContract).toBe(true);
    expect(merged.findings[0]!.severity).toBe('P0');
    expect(merged.findings[0]!.title).toContain('seatLimit');

    // 2. Consensus P0 capped at P0
    const invoiceFinding = merged.findings.find((f) => f.file?.includes('invoice.py'));
    expect(invoiceFinding).toBeDefined();
    expect(invoiceFinding!.severity).toBe('P0');
    expect(invoiceFinding!.originalSeverity).toBe('P0');
    expect(invoiceFinding!.consensusCount).toBe(2);
    expect(invoiceFinding!.consensusUpgraded).toBe(false);
    expect(invoiceFinding!.models).toEqual(['agy-neon', 'agy-opus']);

    // 3. Consensus P1 -> P0 upgrade
    const ledgerFinding = merged.findings.find((f) => f.file?.includes('ledger.go'));
    expect(ledgerFinding).toBeDefined();
    expect(ledgerFinding!.severity).toBe('P0');
    expect(ledgerFinding!.originalSeverity).toBe('P1');
    expect(ledgerFinding!.consensusCount).toBe(2);
    expect(ledgerFinding!.consensusUpgraded).toBe(true);

    // 4. Consensus P2 -> P1 upgrade
    const vueFinding = merged.findings.find((f) => f.file?.includes('Billing.vue'));
    expect(vueFinding).toBeDefined();
    expect(vueFinding!.severity).toBe('P1');
    expect(vueFinding!.originalSeverity).toBe('P2');
    expect(vueFinding!.consensusCount).toBe(2);
    expect(vueFinding!.consensusUpgraded).toBe(true);

    // 5. Same-model duplicate P2 stays P2 (NOT upgraded!)
    const nPlusOne = merged.findings.find((f) => f.file?.includes('seats.py'));
    expect(nPlusOne).toBeDefined();
    expect(nPlusOne!.severity).toBe('P2');
    expect(nPlusOne!.consensusCount).toBe(1);
    expect(nPlusOne!.consensusUpgraded).toBe(false);
    expect(nPlusOne!.models).toEqual(['agy-neon']);

    // Rendered Markdown pins [P0 跨仓契约冲突] at the very top and displays consensus upgrade labels
    const md = renderCodeReviewMarkdown(merged, {
      taskId: 'billing-seats',
      taskTitle: 'Billing Seats',
    });
    expect(md).toContain('## 🚨 绝对置顶：[P0 跨仓契约冲突]');
    expect(md).toContain('### F-01 [P0 跨仓契约冲突]');
    expect(md).toContain('共识升级 P1→P0 (2 模型)');
    expect(md).toContain('共识升级 P2→P1 (2 模型)');
    expect(md).toContain('共识确认 (2 模型 · P0 封顶)');
  });

  it('promotes dual-model P1 cross-repo-contract consensus (P1->P0) into [P0 跨仓契约冲突] absolute top', () => {
    const r1 = parseCodeReviewOutput(
      JSON.stringify({
        verdict: 'request-changes',
        findings: [
          {
            severity: 'P0',
            category: 'logic-bug',
            title: 'Null pointer dereference',
            file: 'internal/calc.go',
            line: 10,
            description: 'Nil pointer deref.',
          },
          {
            severity: 'P1',
            category: 'cross-repo-contract',
            title: 'Enum status mismatch pending vs queued',
            file: 'proto/billing.proto',
            line: 25,
            description: 'Python emits queued while Go expects pending.',
          },
        ],
      }),
      'agy-neon',
    );
    const r2 = parseCodeReviewOutput(
      JSON.stringify({
        verdict: 'request-changes',
        findings: [
          {
            severity: 'P1',
            category: 'cross-repo-contract',
            title: 'Enum status mismatch pending vs queued between Python and Go',
            file: 'proto/billing.proto',
            line: 26,
            description: 'Contract mismatch breaks deserialization.',
          },
        ],
      }),
      'agy-opus',
    );

    const merged = mergeCodeReviews([r1, r2]);
    expect(merged.findings[0]!.isCrossRepoContract).toBe(true);
    expect(merged.findings[0]!.severity).toBe('P0');
    expect(merged.findings[0]!.consensusUpgraded).toBe(true);
    expect(merged.stats.crossRepoP0).toBe(1);
  });

  it('renders fatal_contradiction halt banner and top-pinned [架构联动] (with --role delta command) ahead of [局部改动]', () => {
    const haltRaw = JSON.stringify({
      verdict: 'halt',
      summary: 'Design conflicts with Stage 0 decision on billing currency.',
      fatal_contradiction: true,
      fatal_reason: 'decisions.md 要求纯人民币结算，但 01-design-v1.md 引入多币种汇率表。',
      assumptions: [
        {
          id: 'A2',
          impact: 'local',
          question: '列表页默认每页条数',
          defaultChoice: '20 条/页',
          rationale: '仅影响前端分页默认值',
        },
        {
          id: 'A1',
          impact: 'architectural',
          question: '配额超限后是否允许软超发并异步补扣',
          defaultChoice: '严格硬拦截（拒绝超额请求）',
          rationale: '若改为软超发需改动 Go 计费状态机与异步对账表',
        },
      ],
      findings: [],
    });

    const parsed = parseDesignReviewOutput(haltRaw, 'agy-neon', 'critic');
    expect(parsed.fatalContradiction).toBe(true);
    expect(parsed.verdict).toBe('halt');
    expect(parsed.assumptions[0]!.impact).toBe('architectural');
    expect(parsed.assumptions[1]!.impact).toBe('local');

    const merged = mergeDesignReviews([parsed], 'critic');
    const md = renderDesignReviewMarkdown(merged, {
      taskId: 'quota-v2',
      taskTitle: 'Quota V2',
    });

    expect(md).toContain('DESIGN HALT');
    expect(md).toContain('fatal_contradiction: true');
    expect(md).toContain('decisions.md 要求纯人民币结算');

    const assumptionsMd = renderGradedAssumptionsSection(merged.assumptions, 'quota-v2');
    const archHeadingIdx = assumptionsMd.indexOf('### `[架构联动]`');
    const deltaCmdIdx = assumptionsMd.indexOf('council review-design quota-v2 --role delta');
    const localHeadingIdx = assumptionsMd.indexOf('### `[局部改动]`');
    expect(archHeadingIdx).toBeGreaterThan(-1);
    expect(deltaCmdIdx).toBeGreaterThan(archHeadingIdx);
    expect(localHeadingIdx).toBeGreaterThan(deltaCmdIdx);
    expect(assumptionsMd.indexOf('- **[架构联动]')).toBeLessThan(
      assumptionsMd.indexOf('- **[局部改动]'),
    );

    // Parallel merge takes strictest assumption impact (`architectural` overrides `local`)
    const peerLocal = parseDesignReviewOutput(
      JSON.stringify({
        verdict: 'approve',
        assumptions: [
          {
            id: 'A9',
            impact: 'local',
            question: '配额超限后是否允许软超发并异步补扣',
            defaultChoice: '严格硬拦截',
            rationale: '局部策略',
          },
        ],
      }),
      'agy-opus',
      'judge',
    );
    const peerArch = parseDesignReviewOutput(
      JSON.stringify({
        verdict: 'approve',
        assumptions: [
          {
            id: 'A1',
            impact: 'architectural',
            question: '配额超限后是否允许软超发并异步补扣',
            defaultChoice: '严格硬拦截',
            rationale: '影响 Go 账本表结构与跨仓错误码',
          },
        ],
      }),
      'agy-neon',
      'judge',
    );
    const mergedParallel = mergeDesignReviews([peerLocal, peerArch], 'judge');
    expect(mergedParallel.assumptions).toHaveLength(1);
    expect(mergedParallel.assumptions[0]!.impact).toBe('architectural');
  });
});
