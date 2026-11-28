/**
 * Core domain types and JSON/YAML schema contracts for dev-council (`council`).
 */

export type AdapterKind = 'agy' | 'cursor' | 'codex' | 'claude' | 'custom-cli' | 'api';

export type ApiProvider = 'openai-compatible' | 'anthropic' | 'gemini';

export interface ModelDefinition {
  adapter: AdapterKind;
  model: string;
  command?: string;
  argsTemplate?: string[];
  provider?: ApiProvider;
  apiKeyEnv?: string;
  baseUrlEnv?: string;
  timeoutSec?: number;
  description?: string;
}

export interface RoleSlots {
  /** Stage 2: Fast adversarial design review & SaaS redline check (default: Neon) */
  critic: string;
  /** Stage 4: Final design convergence & spec judgment (default: Opus) */
  judge: string;
  /** Stage 4 (`--role delta`): 30s incremental review on revised architectural sections */
  delta: string;
  /** Stage 6: Concurrent read-only code review models */
  code_reviewers: string[];
}

export type RoleSlotKey = keyof RoleSlots;

export interface CouncilDefaults {
  maxRetries: number;
  retryBaseDelayMs: number;
  contextBudgetChars: number;
  protectAiCredits: boolean;
}

export interface CouncilConfig {
  version: 1;
  roles: RoleSlots;
  models: Record<string, ModelDefinition>;
  defaults: CouncilDefaults;
}

export interface ModelListEntry {
  id: string;
  definition: ModelDefinition;
  billingMode: 'subscription-cli' | 'api-key';
  activeRoles: RoleSlotKey[];
}

export type RepoRole = 'frontend' | 'backend' | 'go-service' | 'repo';

export type TechStack = 'vue' | 'python' | 'go' | 'node' | 'other';

export type WorkspaceMode = 'single' | 'parent-multi' | 'linked' | 'none';

export interface WorkspaceRepo {
  id: string;
  name: string;
  role: RepoRole;
  stack: TechStack;
  detectedStacks: TechStack[];
  path: string;
  gitDir: string;
  commonGitDir: string;
  excludeConfigured: boolean;
}

export interface LinkedRepoEntry {
  path: string;
  roleOverride?: RepoRole;
}

export interface LinkedWorkspaceGroup {
  id: string;
  name: string;
  primaryRoot: string;
  repos: LinkedRepoEntry[];
  updatedAt: string;
}

export interface WorkspaceRegistry {
  version: 1;
  groups: LinkedWorkspaceGroup[];
}

export interface WorkspaceInfo {
  mode: WorkspaceMode;
  rootDir: string;
  devFlowDir: string;
  repos: WorkspaceRepo[];
  linkedGroupId?: string;
}

export type TaskStage =
  | 'init'
  | 'decisions'
  | 'design-v1'
  | 'design-critic'
  | 'design-halt'
  | 'design-v2'
  | 'design-final'
  | 'design-delta'
  | 'coding'
  | 'code-review'
  | 'verified';

export type AssumptionImpact = 'local' | 'architectural';

export interface TaskAssumption {
  id: string;
  impact: AssumptionImpact;
  question: string;
  defaultChoice: string;
  rationale: string;
}

export interface TaskRepoSnapshot {
  id: string;
  name: string;
  role: RepoRole;
  stack: TechStack;
  path: string;
}

export const TASK_ARTIFACTS = {
  decisions: 'decisions.md',
  designV1: '01-design-v1.md',
  designCritic: '02-design-critic.md',
  designV2: '03-design-v2.md',
  designFinal: '04-design-final.md',
  designDelta: '04-design-delta.md',
  codeReview: '06-code-review.md',
  verifyChecklist: '08-verify-checklist.md',
} as const;

export type TaskArtifactKey = keyof typeof TASK_ARTIFACTS;
export type TaskArtifactFilename = (typeof TASK_ARTIFACTS)[TaskArtifactKey];

export interface TaskManifest {
  id: string;
  title: string;
  description?: string;
  stage: TaskStage;
  workspaceMode: WorkspaceMode;
  workspaceRoot: string;
  repos: TaskRepoSnapshot[];
  fatalContradiction: boolean;
  fatalReason?: string;
  assumptions: TaskAssumption[];
  artifacts: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Milestone 2: Smart Context Pack
// ---------------------------------------------------------------------------

export type RiskTag = 'DB_MIGRATION' | 'CONTRACT/PROTO' | 'AUTH/TENANT';

export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';

export type DiffFileKind = 'normal' | 'generated' | 'binary';

export type ExcludedFileReason =
  | 'sensitive'
  | 'lockfile'
  | 'build-cache'
  | 'workflow-artifact';

export interface ExcludedFileEntry {
  repoId: string;
  repoName: string;
  path: string;
  reason: ExcludedFileReason;
}

export interface PackedDiffFile {
  repoId: string;
  repoName: string;
  repoRole: RepoRole;
  repoPath: string;
  path: string;
  oldPath?: string;
  status: FileChangeStatus;
  kind: DiffFileKind;
  riskTags: RiskTag[];
  additions: number;
  deletions: number;
  diff: string;
  inlineContext?: string;
  truncated?: boolean;
  redactedSecretsCount: number;
}

export interface ContextPackOptions {
  /** Optional Git base ref (e.g. `main`, `HEAD~1`). Defaults to working tree vs `HEAD`. */
  baseRef?: string;
  /** Total character budget for the rendered context pack (default: 120000). */
  budgetChars?: number;
  /** Extra surrounding lines around diff hunks for inline context (default: 20). */
  inlineContextLines?: number;
  /** Files with <= this many lines are inlined completely instead of windowed (default: 160). */
  fullFileMaxLines?: number;
  /** Include untracked non-ignored files (default: true). */
  includeUntracked?: boolean;
}

export interface ContextPackStats {
  totalReposScanned: number;
  includedFiles: number;
  highRiskFiles: number;
  generatedSummaries: number;
  excludedFiles: number;
  excludedSensitive: number;
  excludedLockfiles: number;
  excludedBuildCache: number;
  redactedSecrets: number;
  totalChars: number;
  budgetChars: number;
  truncated: boolean;
}

export interface ContextPack {
  workspaceMode: WorkspaceMode;
  workspaceRoot: string;
  baseRef?: string;
  generatedAt: string;
  warnings: string[];
  files: PackedDiffFile[];
  excluded: ExcludedFileEntry[];
  stats: ContextPackStats;
  markdown: string;
}

// ---------------------------------------------------------------------------
// Milestone 2: Incremental Fast Gates
// ---------------------------------------------------------------------------

export type GateStatus = 'passed' | 'failed' | 'skipped';

export type GateLanguage = 'python' | 'go' | 'vue' | 'js-ts' | 'custom';

export interface GateResult {
  repoId: string;
  repoName: string;
  repoPath: string;
  language: GateLanguage;
  tool: string;
  command: string;
  files: string[];
  status: GateStatus;
  durationMs: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  summary: string;
}

export interface CustomGateConfig {
  name: string;
  /** Shell command template. Supports `{files}` and `{packages}` placeholders. */
  command: string;
  /** Optional repo name/id filter (runs on matching repo only). */
  repo?: string;
  /** Optional repo stack filter. */
  stack?: TechStack;
  /** Optional file extension filter (e.g. `['.py']`); gate skips if no changed files match. */
  extensions?: string[];
  timeoutSec?: number;
}

export interface ProjectGatesConfig {
  disableBuiltin?: GateLanguage[];
  customGates?: CustomGateConfig[];
}

export interface FastGatesOptions {
  /** Skip all static checks immediately (`--skip-gates`). */
  skipGates?: boolean;
  /** Optional base Git ref for determining changed files. */
  baseRef?: string;
  /** Per-gate timeout in seconds (default: 30). */
  timeoutSec?: number;
  /** Optional programmatic custom gates merged with `.dev-council.yaml`. */
  customGates?: CustomGateConfig[];
  /** Override Python tool selection for deterministic testing (`auto` | `ruff` | `py_compile`). */
  pythonTool?: 'auto' | 'ruff' | 'py_compile';
}

export interface FastGatesReport {
  skipped: boolean;
  passed: boolean;
  durationMs: number;
  results: GateResult[];
  summary: string;
}
