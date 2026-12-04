import type { DesignReviewRole } from './types.js';

const REVIEW_FINDING_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['severity', 'category', 'title', 'description'],
  properties: {
    severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
    category: {
      type: 'string',
      enum: [
        'cross-repo-contract',
        'tenant-isolation',
        'db-migration',
        'auth-rbac',
        'concurrency-idempotency',
        'over-engineering',
        'logic-bug',
        'spec-alignment',
        'security',
        'performance',
        'other',
      ],
    },
    cross_repo_contract: { type: 'boolean' },
    title: { type: 'string' },
    repo: { type: 'string' },
    file: { type: 'string' },
    line: { type: 'integer' },
    description: { type: 'string' },
    suggestion: { type: 'string' },
  },
};

const TASK_ASSUMPTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['id', 'impact', 'question', 'defaultChoice', 'rationale'],
  properties: {
    id: { type: 'string' },
    impact: { type: 'string', enum: ['architectural', 'local'] },
    question: { type: 'string' },
    defaultChoice: { type: 'string' },
    rationale: { type: 'string' },
  },
};

/**
 * JSON Schema for Stage 2 (`--role critic`) adversarial SaaS design review.
 */
export const DESIGN_CRITIC_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['verdict', 'summary', 'fatal_contradiction', 'fatal_reason', 'assumptions', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'revise', 'halt'] },
    summary: { type: 'string' },
    fatal_contradiction: { type: 'boolean' },
    fatal_reason: { type: 'string' },
    assumptions: {
      type: 'array',
      items: TASK_ASSUMPTION_SCHEMA,
    },
    findings: {
      type: 'array',
      items: REVIEW_FINDING_SCHEMA,
    },
  },
};

/**
 * Lightweight JSON Schema for Stage 4 (`--role judge` & `--role delta`).
 * Omits full-document duplication: `council` appends the baseline design document verbatim
 * to `04-design-final.md`, so Judge/Delta only emit structured rulings, assumptions, findings,
 * implementation notes, and optional concise override/confirmation notes.
 */
export const DESIGN_JUDGE_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: [
    'verdict',
    'summary',
    'fatal_contradiction',
    'fatal_reason',
    'assumptions',
    'findings',
    'implementation_notes',
  ],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'revise', 'halt'] },
    summary: { type: 'string' },
    fatal_contradiction: { type: 'boolean' },
    fatal_reason: { type: 'string' },
    assumptions: {
      type: 'array',
      items: TASK_ASSUMPTION_SCHEMA,
    },
    findings: {
      type: 'array',
      items: REVIEW_FINDING_SCHEMA,
    },
    implementation_notes: {
      type: 'array',
      items: { type: 'string' },
    },
    final_design_summary: { type: 'string' },
    final_design_markdown: { type: 'string' },
  },
};

/**
 * JSON Schema for Stage 6 (`council review-code`) multi-repo code audit.
 */
export const CODE_REVIEW_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['verdict', 'summary', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request-changes', 'comment'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: REVIEW_FINDING_SCHEMA,
    },
  },
};

export function getDesignReviewJsonSchema(role: DesignReviewRole): Record<string, unknown> {
  return role === 'critic' ? DESIGN_CRITIC_JSON_SCHEMA : DESIGN_JUDGE_JSON_SCHEMA;
}
