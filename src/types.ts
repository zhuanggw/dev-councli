/**
 * Core domain types and JSON/YAML schema contracts for dev-council (`council`).
 */

export type AdapterKind = 'agy' | 'cursor' | 'codex' | 'claude' | 'custom-cli' | 'api';

export type ApiProvider = 'openai-compatible' | 'anthropic' | 'gemini';

export type AgyEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelDefinition {
  adapter: AdapterKind;
  model: string;
  command?: string;
  argsTemplate?: string[];
  /** Optional agent name for CLI adapters supporting `--agent` (e.g. `council-reviewer`); `false` disables auto-detection. */
  agent?: string | false;
  /** Optional reasoning effort level for `agy` (`low` | `medium` | `high` | `xhigh` | `max`). */
  effort?: AgyEffortLevel;
  /** Disable slash command & skill expansion in `agy` print mode (default: `true`). */
  disableSlashCommands?: boolean;
  /** Output format for `agy` adapter (`stream-json` default for streaming progress & diagnostics, or `json`). */
  outputFormat?: 'json' | 'stream-json';
  /** Enforce caller-supplied JSON Schema via `agy --json-schema` when available (default: `true`). */
  useJsonSchema?: boolean;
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

export type TechStack = 'vue' | 'python' | 'go' | 'php' | 'node' | 'other';

export type WorkspaceMode = 'single' | 'parent-multi' | 'linked' | 'none';

export interface WorkspaceRepoOverride {
  role?: RepoRole;
  stack?: TechStack;
}

export interface ProjectWorkspaceConfig {
  /** Directory names or simple glob patterns (`*`, `?`) excluded from `parent-multi` scanning (e.g. `repo-backend-copy`, `*-copy`). */
  excludeRepos?: string[];
  /** Optional per-repository role/stack overrides keyed by repository directory name. */
  repoOverrides?: Record<string, WorkspaceRepoOverride>;
}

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
  /** Repository directory names skipped via `.dev-council.yaml` `workspace.excludeRepos`. */
  excludedRepos?: string[];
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
  /** Optional explicit task-level repository scope set via `council start --repos`. */
  scopedRepos?: string[];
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

export type GateLanguage = 'python' | 'go' | 'vue' | 'typescript' | 'php' | 'custom';

export type PythonRuffMode = 'errors-only' | 'full';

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
  /**
   * Controls how `ruff check` runs on changed Python files:
   * - `'errors-only'` (default): `--select E9,F63,F7,F82` (syntax / fatal undefined-name bugs only, so legacy lint debt never blocks)
   * - `'full'`: run repository's full ruff rule set on changed files
   */
  pythonRuffMode?: PythonRuffMode;
  /** Optional extra CLI arguments appended to `ruff check`. */
  pythonRuffArgs?: string[];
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
  /** Override `ruff` rule scope (`errors-only` | `full`). */
  pythonRuffMode?: PythonRuffMode;
}

export interface FastGatesReport {
  skipped: boolean;
  passed: boolean;
  durationMs: number;
  results: GateResult[];
  summary: string;
}

// ---------------------------------------------------------------------------
// Milestone 3: Subscription CLI / API Adapters & Concurrent Scheduler
// ---------------------------------------------------------------------------

export interface AdapterTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}

export interface CliPromptPayload {
  /** Full raw prompt text written into `promptFilePath`. */
  rawPrompt: string;
  /** Temporary UTF-8 file path holding `rawPrompt`. */
  promptFilePath: string;
  /** Short pointer prompt referencing `promptFilePath` (avoids OS `ARG_MAX` limits). */
  pointerPrompt: string;
}

export interface CliInvocationPlan {
  adapter: Exclude<AdapterKind, 'api'>;
  command: string;
  args: string[];
  /** Optional text piped to child stdin (immediately closed with EOF). When omitted, stdin is ignored. */
  stdinText?: string;
  /** Optional adapter-specific environment variables merged into child process env. */
  env?: Record<string, string>;
}

export interface AdapterParsedOutput {
  content: string;
  usage?: AdapterTokenUsage;
  metadata?: Record<string, unknown>;
}

export interface CliAdapterContext {
  cwd: string;
  workspace?: WorkspaceInfo;
  timeoutMs?: number;
  jsonSchemaFilePath?: string;
  userHome?: string;
  /** Disable automatic attachment of default review agent (e.g. `council-reviewer`) for non-review tasks like checklist generation. */
  disableDefaultAgent?: boolean;
}

export interface AdapterProgressEvent {
  modelId: string;
  adapter: AdapterKind;
  elapsedMs: number;
  turnCount?: number;
  eventCount?: number;
  message: string;
}

export interface CliAdapter {
  readonly kind: Exclude<AdapterKind, 'api'>;
  buildInvocation(
    modelDef: ModelDefinition,
    payload: CliPromptPayload,
    context: CliAdapterContext,
  ): CliInvocationPlan;
  parseOutput(stdout: string, stderr: string, exitCode: number): AdapterParsedOutput;
}

export type DirtyWriteKind =
  | 'created'
  | 'modified'
  | 'deleted'
  | 'status-changed'
  | 'head-changed';

export interface DirtyWriteMutation {
  repoPath: string;
  repoName: string;
  path: string;
  kind: DirtyWriteKind;
  detail?: string;
}

export interface DirtyWriteAudit {
  detected: boolean;
  mutations: DirtyWriteMutation[];
  warning?: string;
}

export interface RetryAttemptInfo {
  modelId: string;
  adapter: AdapterKind;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
}

export interface AdapterInvokeOptions {
  /** Model ID from `config.models` (e.g. `agy-neon`, `agy-opus`). */
  modelId: string;
  /** Full prompt text (written to a temporary file for CLI adapters to avoid `ARG_MAX`). */
  prompt: string;
  /** Working directory for subprocess / read-only workspace tools (default: `process.cwd()`). */
  cwd?: string;
  /** Optional resolved workspace (enables multi-repo dirty-write audit & multi-repo API tool roots). */
  workspace?: WorkspaceInfo;
  /** Optional loaded council config (defaults to `loadConfig()`). */
  config?: CouncilConfig;
  /** Optional override for model definition without mutating `config.yaml`. */
  modelDefinitionOverride?: ModelDefinition;
  /** Optional JSON Schema enforced natively by adapters supporting `--json-schema` (e.g. `agy`). */
  jsonSchema?: Record<string, unknown>;
  /** Optional override for user home directory when resolving installed CLI agents. */
  userHome?: string;
  /** Disable automatic default review agent (`council-reviewer`) for non-review prompts such as checklist enrichment. */
  disableDefaultAgent?: boolean;
  /** Override per-attempt timeout in seconds. */
  timeoutSec?: number;
  /** Override max retries on `429` / capacity / overload errors. */
  maxRetries?: number;
  /** Override exponential backoff base delay in milliseconds. */
  retryBaseDelayMs?: number;
  /** Maximum read-only tool rounds for the `api` micro-agent adapter (default: 6). */
  maxToolTurns?: number;
  /** Extra environment variables passed to CLI subprocesses or API key lookup. */
  env?: NodeJS.ProcessEnv;
  /** Optional cancellation signal (`SIGINT` / caller abort). */
  signal?: AbortSignal;
  /** Treat detected read-only dirty writes as a hard error instead of warning (default: false). */
  failOnDirtyWrite?: boolean;
  /** Optional callback fired before sleeping on a `429/capacity` retry. */
  onRetry?: (info: RetryAttemptInfo) => void;
  /** Optional periodic/stream progress callback (typically logged to stderr). */
  onProgress?: (event: AdapterProgressEvent) => void;
  /** Optional diagnostic callback fired when the temporary prompt file is created. */
  onTempFileCreated?: (promptFilePath: string) => void;
}

export interface AdapterInvokeResult {
  modelId: string;
  adapter: AdapterKind;
  model: string;
  output: string;
  durationMs: number;
  attempts: number;
  dirtyWrite: DirtyWriteAudit;
  warnings: string[];
  usage?: AdapterTokenUsage;
  metadata?: Record<string, unknown>;
}

export interface FailedModelRun {
  modelId: string;
  adapter: AdapterKind;
  model: string;
  error: string;
  attempts: number;
  durationMs: number;
  retryable: boolean;
  retryFlag: string;
  retryHint: string;
}

export type ParallelModelOutcome =
  | {
      modelId: string;
      ok: true;
      result: AdapterInvokeResult;
    }
  | {
      modelId: string;
      ok: false;
      failure: FailedModelRun;
    };

export interface ParallelInvokeOptions {
  /** Candidate model IDs to run concurrently (e.g. `config.roles.code_reviewers`). */
  modelIds: string[];
  /** Optional `--only <model>` filter for single-model retry runs. */
  onlyModel?: string;
  /** Prompt text (or per-model prompt builder). */
  prompt: string | ((modelId: string) => string);
  /** Working directory (default: `process.cwd()`). */
  cwd?: string;
  /** Optional resolved workspace for multi-repo dirty-write auditing and API tool roots. */
  workspace?: WorkspaceInfo;
  /** Optional loaded council config. */
  config?: CouncilConfig;
  /** Optional JSON Schema enforced natively by supporting CLI adapters (e.g. `agy`). */
  jsonSchema?: Record<string, unknown>;
  /** Optional override for user home directory when resolving installed CLI agents. */
  userHome?: string;
  /** Disable automatic default review agent (`council-reviewer`) for non-review prompts. */
  disableDefaultAgent?: boolean;
  /** Max concurrent model executions (default: 4). */
  concurrency?: number;
  /** Command prefix used when rendering `--only <model>` retry hints (e.g. `council review-code my-task`). */
  retryCommandPrefix?: string;
  timeoutSec?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxToolTurns?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  failOnDirtyWrite?: boolean;
  onRetry?: (info: RetryAttemptInfo) => void;
  onProgress?: (event: AdapterProgressEvent) => void;
}

export interface ParallelInvokeReport {
  outcomes: ParallelModelOutcome[];
  succeeded: AdapterInvokeResult[];
  failed: FailedModelRun[];
  allSucceeded: boolean;
  partialFailure: boolean;
  dirtyWrite: DirtyWriteAudit;
  warnings: string[];
  retryHints: string[];
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Milestone 4: Templates, Review Parser, Consensus Merging & Workflow Commands
// ---------------------------------------------------------------------------

export type DesignReviewRole = 'critic' | 'judge' | 'delta';

export type ReviewSeverity = 'P0' | 'P1' | 'P2';

export type ReviewCategory =
  | 'cross-repo-contract'
  | 'tenant-isolation'
  | 'db-migration'
  | 'auth-rbac'
  | 'concurrency-idempotency'
  | 'over-engineering'
  | 'logic-bug'
  | 'spec-alignment'
  | 'performance'
  | 'security'
  | 'other';

export type DesignVerdict = 'approve' | 'revise' | 'halt' | 'unknown';

export type CodeReviewVerdict = 'approve' | 'request-changes' | 'comment' | 'unknown';

export type JsonExtractStrategy = 'direct' | 'code-fence' | 'balanced-scan' | 'fallback';

export interface JsonExtractResult {
  ok: boolean;
  strategy: JsonExtractStrategy;
  data: Record<string, unknown> | null;
  rawText: string;
  repairedEscapesCount?: number;
  error?: string;
}

export interface ReviewFinding {
  id: string;
  severity: ReviewSeverity;
  originalSeverity?: ReviewSeverity;
  category: ReviewCategory;
  isCrossRepoContract: boolean;
  title: string;
  description: string;
  suggestion?: string;
  repo?: string;
  file?: string;
  line?: number;
  models: string[];
  consensusUpgraded: boolean;
  consensusCount: number;
}

export interface ParsedDesignReview {
  modelId: string;
  role: DesignReviewRole;
  verdict: DesignVerdict;
  summary: string;
  fatalContradiction: boolean;
  fatalReason?: string;
  assumptions: TaskAssumption[];
  findings: ReviewFinding[];
  implementationNotes: string[];
  finalDesignMarkdown?: string;
  extractStrategy: JsonExtractStrategy;
  parseFallback: boolean;
  repairedEscapesCount?: number;
  rawOutput: string;
  warnings: string[];
}

export interface MergedDesignReview {
  role: DesignReviewRole;
  verdict: DesignVerdict;
  summary: string;
  fatalContradiction: boolean;
  fatalReason?: string;
  assumptions: TaskAssumption[];
  findings: ReviewFinding[];
  implementationNotes: string[];
  finalDesignMarkdown?: string;
  models: string[];
  fallbackModels: string[];
  rawFallbacks: Array<{ modelId: string; rawOutput: string }>;
  warnings: string[];
}

export interface ParsedCodeReview {
  modelId: string;
  verdict: CodeReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  extractStrategy: JsonExtractStrategy;
  parseFallback: boolean;
  repairedEscapesCount?: number;
  rawOutput: string;
  warnings: string[];
}

export interface MergedCodeReview {
  verdict: CodeReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  models: string[];
  fallbackModels: string[];
  rawFallbacks: Array<{ modelId: string; rawOutput: string }>;
  warnings: string[];
  stats: {
    total: number;
    crossRepoP0: number;
    p0: number;
    p1: number;
    p2: number;
    consensusUpgraded: number;
    consensusConfirmed: number;
  };
}

export interface CachedCodeReviewRun {
  version: 1;
  taskId: string;
  modelId: string;
  adapter: AdapterKind;
  model: string;
  baseRef?: string;
  contextFingerprint: string;
  createdAt: string;
  durationMs: number;
  attempts: number;
  promptChars?: number;
  contextChars?: number;
  usage?: AdapterTokenUsage;
  metadata?: Record<string, unknown>;
  dirtyWriteDetected: boolean;
  warnings: string[];
  parsed: ParsedCodeReview;
}

export interface TaskRunTelemetryEntry {
  version: 1;
  timestamp: string;
  taskId: string;
  command: 'review-design' | 'review-code' | 'checklist';
  role?: string;
  modelId: string;
  adapter: AdapterKind;
  model: string;
  ok: boolean;
  durationMs: number;
  attempts: number;
  promptChars?: number;
  contextChars?: number;
  usage?: AdapterTokenUsage;
  metadata?: Record<string, unknown>;
  extractStrategy?: JsonExtractStrategy;
  parseFallback?: boolean;
  repairedEscapesCount?: number;
  dirtyWriteDetected?: boolean;
  error?: string;
  retryable?: boolean;
}

export interface TemplateLoadResult {
  name: string;
  content: string;
  source: 'user-override' | 'builtin';
  filePath: string;
}

export class CliExitError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'CliExitError';
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// Milestone 5: Cross-Tool Skill Installer & Read-Only Environment Doctor
// ---------------------------------------------------------------------------

export type InstallTarget = 'antigravity' | 'dsh' | 'cursor' | 'codex' | 'claude';

export type InstallScope = 'global' | 'workspace';

export type InstallFileKind = 'skill' | 'agent' | 'cursor-rule';

export type InstallFileAction = 'created' | 'updated' | 'unchanged' | 'skipped';

export interface InstallFileResult {
  target: InstallTarget;
  kind: InstallFileKind;
  path: string;
  action: InstallFileAction;
  reason?: string;
}

export interface InstallSummaryCounts {
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

export interface InstallReport {
  scope: InstallScope;
  targets: InstallTarget[];
  dryRun: boolean;
  force: boolean;
  userHome: string;
  workspaceRoot?: string;
  configInitialized: boolean;
  configCreated: boolean;
  configPath: string;
  items: InstallFileResult[];
  summary: InstallSummaryCounts;
}

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export type DoctorCheckId =
  | 'toolchain'
  | 'config'
  | 'subscription-cli'
  | 'agy-credits-guard'
  | 'workspace';

export interface DoctorCheckItem {
  id: DoctorCheckId;
  title: string;
  status: DoctorCheckStatus;
  summary: string;
  details?: Record<string, unknown>;
  remediation?: string;
}

export interface DoctorSummaryCounts {
  pass: number;
  warn: number;
  fail: number;
}

export interface DoctorReport {
  ok: boolean;
  summary: DoctorSummaryCounts;
  checks: DoctorCheckItem[];
}

