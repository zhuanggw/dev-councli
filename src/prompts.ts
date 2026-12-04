import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactInlineSecrets } from './context-pack.js';
import { canonicalizePath, getUserPromptsDir } from './paths.js';
import type {
  ContextPack,
  DesignReviewRole,
  FastGatesReport,
  GateResult,
  PackedDiffFile,
  RepoRole,
  TaskAssumption,
  TaskManifest,
  TaskRepoSnapshot,
  TemplateLoadResult,
  WorkspaceInfo,
} from './types.js';

export const TEMPLATE_NAMES = {
  design: 'design-template.md',
  checklist: 'checklist-template.md',
  designCriticRubric: 'rubrics/saas-design-critic.md',
  designJudgeRubric: 'rubrics/saas-design-judge.md',
  codeReviewRubric: 'rubrics/saas-code-review.md',
  councilReviewerAgent: 'agents/council-reviewer.md',
} as const;

export type BuiltinTemplateKey = keyof typeof TEMPLATE_NAMES;
export type BuiltinTemplatePath = (typeof TEMPLATE_NAMES)[BuiltinTemplateKey];

export const SKILL_NAMES = {
  saasFlow: 'saas-flow/SKILL.md',
} as const;

export type BuiltinSkillKey = keyof typeof SKILL_NAMES;
export type BuiltinSkillPath = (typeof SKILL_NAMES)[BuiltinSkillKey];

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveBuiltinAssetDir(dirName: 'templates' | 'skills', sentinelPosixRel: string): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '..', dirName),
    path.resolve(moduleDir, '..', '..', dirName),
    path.resolve(moduleDir, dirName),
  ];
  const sentinelSegments = sentinelPosixRel.split('/');

  for (const candidate of candidates) {
    if (
      isExistingDirectory(candidate) &&
      fs.existsSync(path.join(candidate, ...sentinelSegments))
    ) {
      return canonicalizePath(candidate);
    }
  }
  for (const candidate of candidates) {
    if (isExistingDirectory(candidate)) {
      return canonicalizePath(candidate);
    }
  }

  throw new Error(
    `Built-in ${dirName} directory not found relative to ${moduleDir}. Expected "${dirName}/" alongside "src/" or "dist/".`,
  );
}

/**
 * Resolves the package's built-in `templates/` directory via `import.meta.url`
 * across both Vitest source (`src/prompts.ts`) and compiled ESM (`dist/prompts.js`).
 */
export function resolveBuiltinTemplatesDir(): string {
  return resolveBuiltinAssetDir('templates', TEMPLATE_NAMES.design);
}

/**
 * Resolves the package's built-in `skills/` directory via `import.meta.url`
 * across both Vitest source (`src/prompts.ts`) and compiled ESM (`dist/prompts.js`), without `process.cwd()`.
 */
export function resolveBuiltinSkillsDir(): string {
  return resolveBuiltinAssetDir('skills', SKILL_NAMES.saasFlow);
}


/**
 * Validates and normalizes a relative template path, rejecting null bytes,
 * absolute/drive paths, and `..` / `.` traversal segments.
 */
export function sanitizeTemplateRelativePath(rawTemplateName: string): string {
  const trimmed = rawTemplateName.trim();
  if (!trimmed) {
    throw new Error('Template name cannot be empty.');
  }
  if (trimmed.includes('\0')) {
    throw new Error(`Invalid template name "${rawTemplateName}": null bytes are not allowed.`);
  }
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new Error(
      `Invalid template name "${rawTemplateName}": absolute paths are not allowed.`,
    );
  }

  const normalizedPosix = trimmed.replace(/\\/g, '/');
  const segments = normalizedPosix.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes(':'))) {
    throw new Error(
      `Invalid template name "${rawTemplateName}": path traversal segments are not allowed.`,
    );
  }

  return segments.join('/');
}

function isStrictChildPath(targetPath: string, baseDir: string): boolean {
  const normalizedBase = canonicalizePath(baseDir);
  const normalizedTarget = canonicalizePath(targetPath);
  const rel = path.relative(normalizedBase, normalizedTarget);
  return Boolean(rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Checks whether a candidate file inside `baseDir` exists and does NOT escape `baseDir`
 * lexically or via symlink targets.
 */
function resolveContainedFileIfExists(
  baseDir: string,
  safeRelPosix: string,
  label: string,
): string | null {
  const resolvedBase = path.resolve(baseDir);
  const segments = safeRelPosix.split('/');
  const candidatePath = path.resolve(resolvedBase, ...segments);

  const lexicalRel = path.relative(resolvedBase, candidatePath);
  if (
    !lexicalRel ||
    lexicalRel === '.' ||
    lexicalRel.startsWith('..') ||
    path.isAbsolute(lexicalRel)
  ) {
    throw new Error(`Template path "${safeRelPosix}" escapes ${label} directory.`);
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidatePath);
  } catch {
    return null;
  }

  // Block symlinks (including dangling ones) that point outside `baseDir`
  if (lstat.isSymbolicLink()) {
    let rawLinkTarget: string;
    try {
      rawLinkTarget = fs.readlinkSync(candidatePath);
    } catch {
      throw new Error(`Template symlink "${safeRelPosix}" inside ${label} cannot be resolved.`);
    }
    const resolvedLinkTarget = path.resolve(path.dirname(candidatePath), rawLinkTarget);
    if (!isStrictChildPath(resolvedLinkTarget, resolvedBase)) {
      throw new Error(
        `Template path "${safeRelPosix}" escapes ${label} directory via symbolic link.`,
      );
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidatePath);
  } catch {
    return null;
  }

  if (!stat.isFile()) {
    throw new Error(`Template path "${safeRelPosix}" inside ${label} is not a regular file.`);
  }

  const realBase = canonicalizePath(resolvedBase);
  const realTarget = canonicalizePath(candidatePath);
  if (!isStrictChildPath(realTarget, realBase)) {
    throw new Error(`Template path "${safeRelPosix}" escapes ${label} directory.`);
  }

  return realTarget;
}

export interface LoadTemplateOptions {
  homeDir?: string;
  builtinTemplatesDir?: string;
}

/**
 * Loads a prompt or document template:
 * 1. Checks user override under `~/.dev-council/prompts/<templateName>` first (with traversal + symlink protection).
 * 2. Falls back to the package's built-in `templates/<templateName>` resolved via `import.meta.url`.
 */
export function loadTemplate(
  templateName: string,
  options?: LoadTemplateOptions,
): TemplateLoadResult {
  const safeRel = sanitizeTemplateRelativePath(templateName);

  const userPromptsDir = getUserPromptsDir(options?.homeDir);
  if (isExistingDirectory(userPromptsDir)) {
    const userOverridePath = resolveContainedFileIfExists(
      userPromptsDir,
      safeRel,
      '~/.dev-council/prompts',
    );
    if (userOverridePath) {
      return {
        name: safeRel,
        content: fs.readFileSync(userOverridePath, 'utf8'),
        source: 'user-override',
        filePath: userOverridePath,
      };
    }
  }

  const builtinDir = options?.builtinTemplatesDir
    ? canonicalizePath(options.builtinTemplatesDir)
    : resolveBuiltinTemplatesDir();
  const builtinPath = resolveContainedFileIfExists(builtinDir, safeRel, 'built-in templates');
  if (!builtinPath) {
    throw new Error(
      `Template "${safeRel}" not found in user overrides (${userPromptsDir}) or built-in templates (${builtinDir}).`,
    );
  }

  return {
    name: safeRel,
    content: fs.readFileSync(builtinPath, 'utf8'),
    source: 'builtin',
    filePath: builtinPath,
  };
}

/**
 * Loads a built-in template directly from `templates/` via `import.meta.url`
 * (ignoring `~/.dev-council/prompts/` overrides, used by `council install` for canonical agent definitions).
 */
export function loadBuiltinTemplate(
  templateName: string,
  options?: { builtinTemplatesDir?: string },
): TemplateLoadResult {
  const safeRel = sanitizeTemplateRelativePath(templateName);
  const builtinDir = options?.builtinTemplatesDir
    ? canonicalizePath(options.builtinTemplatesDir)
    : resolveBuiltinTemplatesDir();
  const builtinPath = resolveContainedFileIfExists(builtinDir, safeRel, 'built-in templates');
  if (!builtinPath) {
    throw new Error(`Built-in template "${safeRel}" not found in ${builtinDir}.`);
  }
  return {
    name: safeRel,
    content: fs.readFileSync(builtinPath, 'utf8'),
    source: 'builtin',
    filePath: builtinPath,
  };
}

export interface BuiltinSkillLoadResult {
  name: string;
  content: string;
  filePath: string;
}

/**
 * Loads a built-in skill file from `skills/<skillName>` via `import.meta.url`
 * with strict traversal and symlink containment validation.
 */
export function loadBuiltinSkill(
  skillName: string = SKILL_NAMES.saasFlow,
  options?: { builtinSkillsDir?: string },
): BuiltinSkillLoadResult {
  const safeRel = sanitizeTemplateRelativePath(skillName);
  const builtinDir = options?.builtinSkillsDir
    ? canonicalizePath(options.builtinSkillsDir)
    : resolveBuiltinSkillsDir();
  const builtinPath = resolveContainedFileIfExists(builtinDir, safeRel, 'built-in skills');
  if (!builtinPath) {
    throw new Error(`Built-in skill "${safeRel}" not found in ${builtinDir}.`);
  }
  return {
    name: safeRel,
    content: fs.readFileSync(builtinPath, 'utf8'),
    filePath: builtinPath,
  };
}


/**
 * Single-pass `{{KEY}}` template renderer.
 * Values are substituted verbatim without re-expanding `{{...}}` tokens or `$&` patterns.
 */
export function renderTemplate(
  template: string,
  variables: Record<string, string>,
): string {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key]! : match;
  });
}

export function formatReposBulletList(
  repos: ReadonlyArray<Pick<TaskRepoSnapshot, 'name' | 'role' | 'stack' | 'path'>>,
): string {
  if (repos.length === 0) {
    return '- （当前目录未检测到 Git 仓库）';
  }
  return repos
    .map((repo) => `- **[${repo.role}]** \`${repo.name}\` (${repo.stack}) — \`${repo.path}\``)
    .join('\n');
}

export interface RenderDesignSkeletonParams {
  manifest: TaskManifest;
  decisionsMarkdown?: string | null;
  homeDir?: string;
}

export function renderDesignSkeleton(params: RenderDesignSkeletonParams): {
  markdown: string;
  template: TemplateLoadResult;
} {
  const template = loadTemplate(TEMPLATE_NAMES.design, { homeDir: params.homeDir });
  const decisionsBody = params.decisionsMarkdown?.trim()
    ? params.decisionsMarkdown.trim()
    : '_（Stage 0 未触发不可逆分叉，0 提问穿透；如后续补充关键拍板，可写入 `decisions.md`。）_';

  const markdown = renderTemplate(template.content, {
    TASK_ID: params.manifest.id,
    TASK_TITLE: params.manifest.title,
    TASK_DESCRIPTION:
      params.manifest.description?.trim() || '_待补充一句话业务目标与上下文背景。_',
    CREATED_AT: params.manifest.createdAt,
    WORKSPACE_MODE: params.manifest.workspaceMode,
    REPOS_SUMMARY: formatReposBulletList(params.manifest.repos),
    DECISIONS_SUMMARY: decisionsBody,
  });

  return { markdown, template };
}

export interface DeployOrderResult {
  deploySteps: string[];
  rollbackSteps: string[];
}

export function computeDeployAndRollbackOrder(
  workspace: WorkspaceInfo,
  contextPack?: ContextPack,
): DeployOrderResult {
  const changedRepoIds =
    contextPack && contextPack.files.length > 0
      ? new Set(contextPack.files.map((f) => f.repoId))
      : null;

  const activeRepos =
    changedRepoIds && changedRepoIds.size > 0
      ? workspace.repos.filter((r) => changedRepoIds.has(r.id))
      : workspace.repos;
  const effectiveRepos = activeRepos.length > 0 ? activeRepos : workspace.repos;

  const byRole = new Map<RepoRole, typeof effectiveRepos>();
  for (const repo of effectiveRepos) {
    const list = byRole.get(repo.role) ?? [];
    list.push(repo);
    byRole.set(repo.role, list);
  }

  const formatLabels = (repos: typeof effectiveRepos): string =>
    repos.map((r) => `\`${r.name} (${r.stack})\``).join('、');

  const hasDbMigration = Boolean(
    contextPack?.files.some((f) => f.riskTags.includes('DB_MIGRATION')),
  );
  const deploySteps: string[] = [];

  if (hasDbMigration) {
    deploySteps.push(
      '**数据库迁移（Expand-Only / 零停机 DDL）**：先执行向后兼容的 Schema 迁移，确认新旧版本应用均兼容',
    );
  }

  const goRepos = byRole.get('go-service');
  if (goRepos && goRepos.length > 0) {
    deploySteps.push(
      `**Go 下游服务**：发布 ${formatLabels(goRepos)}，确认健康检查与 gRPC/HTTP 契约就绪`,
    );
  }

  const backendRepos = byRole.get('backend');
  if (backendRepos && backendRepos.length > 0) {
    const stacks = new Set(backendRepos.map((r) => r.stack));
    const backendLabel =
      stacks.size === 1 && stacks.has('python')
        ? 'Python 后端 API'
        : stacks.size === 1 && stacks.has('php')
          ? 'PHP 后端服务'
          : '后端 API 服务';
    deploySteps.push(
      `**${backendLabel}**：发布 ${formatLabels(backendRepos)}，确认鉴权、租户隔离与新接口生效`,
    );
  }

  const frontendRepos = byRole.get('frontend');
  if (frontendRepos && frontendRepos.length > 0) {
    deploySteps.push(
      `**Vue 前端应用**：发布 ${formatLabels(frontendRepos)}，切换静态资源并验证页面主流程`,
    );
  }

  const genericRepos = byRole.get('repo');
  if (genericRepos && genericRepos.length > 0) {
    deploySteps.push(
      `**项目仓库服务**：发布 ${formatLabels(genericRepos)} 并验证核心健康检查`,
    );
  }

  if (deploySteps.length === 0) {
    deploySteps.push('**应用服务**：按“数据库迁移 → 后端接口 → 前端应用”顺序灰度发布');
  }

  const rollbackSteps: string[] = [];
  if (frontendRepos && frontendRepos.length > 0) {
    rollbackSteps.push(`先回滚 Vue 前端（${frontendRepos.map((n) => `\`${n}\``).join('、')}）至上一稳定构建`);
  }
  if (backendRepos && backendRepos.length > 0) {
    rollbackSteps.push(`回滚 Python 后端（${backendRepos.map((n) => `\`${n}\``).join('、')}）并观察错误率与延迟`);
  }
  if (goRepos && goRepos.length > 0) {
    rollbackSteps.push(`回滚 Go 服务（${goRepos.map((n) => `\`${n}\``).join('、')}）`);
  }
  if (genericRepos && genericRepos.length > 0) {
    rollbackSteps.push(`回滚应用服务（${genericRepos.map((n) => `\`${n}\``).join('、')}）至上一稳定版本`);
  }
  if (hasDbMigration) {
    rollbackSteps.push(
      '**数据库迁移保持向前兼容**：优先保留新增可空列/表不执行破坏性 `DROP`，确认无写流量后再按需清理',
    );
  }
  if (rollbackSteps.length === 0) {
    rollbackSteps.push('按发布逆序回滚前端与后端版本，保留向后兼容的数据库结构');
  }

  return { deploySteps, rollbackSteps };
}

function formatHighRiskFilesSummary(files: PackedDiffFile[]): string {
  const highRisk = files.filter((f) => f.kind === 'normal' && f.riskTags.length > 0);
  if (highRisk.length === 0) {
    return '- 本次变更未检测到 `[DB_MIGRATION]` / `[CONTRACT/PROTO]` / `[AUTH/TENANT]` 高危文件。';
  }
  return highRisk
    .map((f) => {
      const tags = f.riskTags.map((t) => `\`[${t}]\``).join(' ');
      return `- ${tags} \`[${f.repoRole}:${f.repoName}] ${f.path}\` (${f.status}, +${f.additions}/-${f.deletions})`;
    })
    .join('\n');
}

function formatChangedFilesSummary(files: PackedDiffFile[]): string {
  if (files.length === 0) {
    return '- （当前工作区相对于基准无待审代码变更）';
  }

  const grouped = new Map<string, PackedDiffFile[]>();
  for (const f of files) {
    const key = `[${f.repoRole}] ${f.repoName}`;
    const list = grouped.get(key) ?? [];
    list.push(f);
    grouped.set(key, list);
  }

  const lines: string[] = [];
  for (const [repoLabel, repoFiles] of grouped.entries()) {
    lines.push(`- **${repoLabel}** (${repoFiles.length} 个文件):`);
    for (const f of repoFiles) {
      const badges = f.riskTags.length > 0 ? ` ${f.riskTags.map((t) => `[${t}]`).join(' ')}` : '';
      const kindNote = f.kind === 'generated' ? ' _(generated summary)_' : f.kind === 'binary' ? ' _(binary)_' : '';
      lines.push(`  - \`${f.path}\` (${f.status}, +${f.additions}/-${f.deletions})${badges}${kindNote}`);
    }
  }
  return lines.join('\n');
}

function formatReviewClosureSummary(
  manifest: TaskManifest,
  codeReviewMarkdown?: string | null,
): string {
  const lines: string[] = [];
  const archCount = manifest.assumptions.filter((a) => a.impact === 'architectural').length;
  const localCount = manifest.assumptions.filter((a) => a.impact === 'local').length;

  lines.push(
    `- **当前任务阶段**: \`${manifest.stage}\` | 熔断状态: \`${manifest.fatalContradiction ? 'HALTED' : 'OK'}\``,
  );
  lines.push(
    `- **业务默认假设**: \`${archCount}\` 项 \`[架构联动]\`，\`${localCount}\` 项 \`[局部改动]\``,
  );

  if (codeReviewMarkdown) {
    const p0CrossMatches =
      codeReviewMarkdown.match(/^###\s+F-\d+\s+\[P0 跨仓契约冲突\]/gm)?.length ?? 0;
    const p0Matches =
      codeReviewMarkdown.match(/^###\s+F-\d+\s+\[P0(?:\s|\])/gm)?.length ?? 0;
    const p1Matches =
      codeReviewMarkdown.match(/^###\s+F-\d+\s+\[P1(?:\s|\])/gm)?.length ?? 0;
    lines.push(
      `- **Stage 6 代码审查产物 (\`06-code-review.md\`)**: 已生成（检测到 \`[P0 跨仓契约冲突]\` ${p0CrossMatches} 项，总 \`P0\` ${p0Matches} 项，\`P1\` ${p1Matches} 项）`,
    );
  } else {
    lines.push('- **Stage 6 代码审查产物 (`06-code-review.md`)**: 尚未生成（建议先执行 `council review-code`）');
  }

  return lines.join('\n');
}

export interface RenderChecklistSkeletonParams {
  manifest: TaskManifest;
  workspace: WorkspaceInfo;
  contextPack: ContextPack;
  codeReviewMarkdown?: string | null;
  generationMode?: string;
  homeDir?: string;
}

export function renderChecklistSkeleton(params: RenderChecklistSkeletonParams): {
  markdown: string;
  deployOrder: DeployOrderResult;
  template: TemplateLoadResult;
} {
  const template = loadTemplate(TEMPLATE_NAMES.checklist, { homeDir: params.homeDir });
  const deployOrder = computeDeployAndRollbackOrder(params.workspace, params.contextPack);

  const deployMarkdown = deployOrder.deploySteps
    .map((step, index) => `${index + 1}. ${step}`)
    .join('\n');
  const rollbackMarkdown = deployOrder.rollbackSteps
    .map((step, index) => `${index + 1}. ${step}`)
    .join('\n');

  const markdown = renderTemplate(template.content, {
    TASK_ID: params.manifest.id,
    TASK_TITLE: params.manifest.title,
    GENERATED_AT: new Date().toISOString(),
    GENERATION_MODE: params.generationMode ?? 'offline-skeleton (0 model calls)',
    WORKSPACE_MODE: params.workspace.mode,
    DIFF_BASE: params.contextPack.baseRef ?? 'HEAD (working tree + staged + untracked)',
    DEPLOY_ORDER: deployMarkdown,
    ROLLBACK_ORDER: rollbackMarkdown,
    HIGH_RISK_SUMMARY: formatHighRiskFilesSummary(params.contextPack.files),
    CHANGED_FILES_SUMMARY: formatChangedFilesSummary(params.contextPack.files),
    REVIEW_CLOSURE_SUMMARY: formatReviewClosureSummary(
      params.manifest,
      params.codeReviewMarkdown,
    ),
  });

  return { markdown, deployOrder, template };
}

export interface BuildDesignReviewPromptParams {
  role: DesignReviewRole;
  manifest: TaskManifest;
  workspace: WorkspaceInfo;
  designMarkdown: string;
  designSourceFilename: string;
  decisionsMarkdown?: string | null;
  criticMarkdown?: string | null;
  deltaFocusNote?: string;
  priorAssumptions?: TaskAssumption[];
  homeDir?: string;
}

export function buildDesignReviewPrompt(params: BuildDesignReviewPromptParams): {
  prompt: string;
  template: TemplateLoadResult;
} {
  const templateName =
    params.role === 'critic'
      ? TEMPLATE_NAMES.designCriticRubric
      : TEMPLATE_NAMES.designJudgeRubric;
  const template = loadTemplate(templateName, { homeDir: params.homeDir });

  const sections: string[] = [
    template.content.trim(),
    '',
    '---',
    '',
    `## 本次审查任务上下文（Role: \`${params.role}\`）`,
    '',
    `- **Task ID**: \`${params.manifest.id}\``,
    `- **Title**: ${redactInlineSecrets(params.manifest.title).text}`,
    `- **Current Stage**: \`${params.manifest.stage}\``,
    `- **Workspace Mode**: \`${params.workspace.mode}\``,
    `- **Input Document**: \`${params.designSourceFilename}\``,
    '',
    '### 关联仓库拓扑',
    formatReposBulletList(params.workspace.repos),
    '',
  ];

  if (params.role === 'delta') {
    sections.push('### 增量复核模式指令（`--role delta`）');
    sections.push(
      '当前为 **30 秒增量复核模式**：用户已推翻或修订了 `[架构联动]` 默认假设。请聚焦修订后的章节与受波及的跨仓契约 / DB 迁移 / 租户权限 / 回滚语义，不要重写未受影响的章节。',
    );
    if (params.deltaFocusNote?.trim()) {
      sections.push('');
      sections.push(
        `**用户修订说明 / 聚焦章节**: ${redactInlineSecrets(params.deltaFocusNote.trim()).text}`,
      );
    }
    if (params.priorAssumptions && params.priorAssumptions.length > 0) {
      sections.push('');
      sections.push('**上一轮待确认默认假设**:');
      for (const a of params.priorAssumptions) {
        const badge = a.impact === 'architectural' ? '[架构联动]' : '[局部改动]';
        sections.push(`- ${a.id} ${badge} ${a.question} -> 默认：${a.defaultChoice}`);
      }
    }
    sections.push('');
  }

  if (params.decisionsMarkdown?.trim()) {
    sections.push('### Stage 0 已拍板决策（`decisions.md`）');
    sections.push(redactInlineSecrets(params.decisionsMarkdown.trim()).text);
    sections.push('');
  }

  if (params.role !== 'critic' && params.criticMarkdown?.trim()) {
    sections.push('### Stage 2 对抗审查记录（`02-design-critic.md`）');
    sections.push(redactInlineSecrets(params.criticMarkdown.trim()).text);
    sections.push('');
  }

  sections.push(`### 待审查设计文档（\`${params.designSourceFilename}\`）`);
  sections.push(redactInlineSecrets(params.designMarkdown.trim()).text);
  sections.push('');
  sections.push(
    '请严格保持只读模式，不修改任何文件，并按上方 Rubric 规定的 JSON Schema 输出单一合法 JSON 对象。',
  );

  return { prompt: sections.join('\n'), template };
}

/**
 * Combines `stderr` and `stdout` from a failed fast-gate result so tools that emit
 * diagnostics on stdout (such as `ruff check`, `eslint`, `pytest`, `php -l`) never show blank errors.
 */
export function formatGateFailureOutput(gate: Pick<GateResult, 'stdout' | 'stderr'>): string {
  const err = gate.stderr.trim();
  const out = gate.stdout.trim();
  if (err && out) {
    return err === out ? err : `${err}\n${out}`;
  }
  return err || out;
}

export interface BuildCodeReviewPromptParams {
  manifest: TaskManifest;
  workspace: WorkspaceInfo;
  contextPack: ContextPack;
  gatesReport: FastGatesReport;
  designMarkdown?: string | null;
  decisionsMarkdown?: string | null;
  reviewerModelId?: string;
  homeDir?: string;
}

/**
 * Truncates long design specifications while preserving BOTH the head (Delta / Judge rulings / overview /
 * schema) and tail (cross-repo API contracts, file change lists, acceptance & rollback criteria),
 * preventing blind `.slice(0, N)` from discarding critical contract tables at the bottom of `04-design-final.md`.
 */
export function truncateDesignSpecPreservingEdges(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  const minBudgetForEdges = 400;
  if (maxChars < minBudgetForEdges) {
    return trimmed.slice(0, maxChars);
  }

  const markerTemplate = (omitted: number): string =>
    `\n\n... [middle ${omitted} chars omitted by council to preserve both top Judge rulings and bottom contracts/acceptance] ...\n\n`;
  const reservedForMarker = markerTemplate(trimmed.length).length;
  const available = Math.max(200, maxChars - reservedForMarker);
  const headBudget = Math.floor(available * 0.65);
  const tailBudget = available - headBudget;

  let headSlice = trimmed.slice(0, headBudget);
  const lastHeadNewline = headSlice.lastIndexOf('\n');
  if (lastHeadNewline > Math.floor(headBudget * 0.8)) {
    headSlice = headSlice.slice(0, lastHeadNewline);
  }

  let tailSlice = trimmed.slice(trimmed.length - tailBudget);
  const firstTailNewline = tailSlice.indexOf('\n');
  if (firstTailNewline > 0 && firstTailNewline < Math.floor(tailBudget * 0.2)) {
    tailSlice = tailSlice.slice(firstTailNewline + 1);
  }

  const omittedChars = Math.max(0, trimmed.length - headSlice.length - tailSlice.length);
  return `${headSlice}${markerTemplate(omittedChars)}${tailSlice}`;
}

export function buildCodeReviewPrompt(params: BuildCodeReviewPromptParams): {
  prompt: string;
  template: TemplateLoadResult;
} {
  const template = loadTemplate(TEMPLATE_NAMES.codeReviewRubric, { homeDir: params.homeDir });

  const sections: string[] = [
    template.content.trim(),
    '',
    '---',
    '',
    '## 本次代码审计任务上下文',
    '',
    `- **Task ID**: \`${params.manifest.id}\``,
    `- **Title**: ${redactInlineSecrets(params.manifest.title).text}`,
    `- **Workspace Mode**: \`${params.workspace.mode}\``,
    ...(params.reviewerModelId ? [`- **Reviewer Model Slot**: \`${params.reviewerModelId}\``] : []),
    '',
    '### 关联仓库拓扑',
    formatReposBulletList(params.workspace.repos),
    '',
    '### 增量快检结果（Fast Gates）',
    `- **Status**: ${params.gatesReport.skipped ? 'SKIPPED' : params.gatesReport.passed ? 'PASSED' : 'FAILED (continued by user flag)'}`,
    `- **Summary**: ${params.gatesReport.summary}`,
  ];

  const failedGates = params.gatesReport.results.filter((r) => r.status === 'failed');
  if (failedGates.length > 0) {
    sections.push('');
    sections.push('#### 失败的快检详情');
    for (const fg of failedGates) {
      sections.push(`- **[${fg.repoName}] ${fg.tool}**: ${fg.summary}`);
      const combinedDetail = formatGateFailureOutput(fg);
      if (combinedDetail) {
        sections.push('```text');
        sections.push(redactInlineSecrets(combinedDetail.slice(0, 2000)).text);
        sections.push('```');
      }
    }
  }
  sections.push('');

  if (params.decisionsMarkdown?.trim()) {
    sections.push('### Stage 0 已拍板决策（`decisions.md`）');
    sections.push(redactInlineSecrets(params.decisionsMarkdown.trim().slice(0, 8000)).text);
    sections.push('');
  }

  if (params.designMarkdown?.trim()) {
    sections.push('### 设计定稿 / Spec 参考（用于对齐验收）');
    sections.push(
      redactInlineSecrets(truncateDesignSpecPreservingEdges(params.designMarkdown, 36000)).text,
    );
    sections.push('');
  }

  sections.push('### Smart Context Pack（多仓联合 Diff + 高危置顶 + 关键上下文）');
  sections.push(params.contextPack.markdown);
  sections.push('');
  sections.push(
    '请严格保持只读模式，不修改任何仓库文件，并按上方 Rubric 规定的 JSON Schema 输出单一合法 JSON 对象。',
  );

  return { prompt: sections.join('\n'), template };
}

export interface BuildChecklistAiPromptParams {
  manifest: TaskManifest;
  workspace: WorkspaceInfo;
  offlineSkeleton: string;
  contextPack: ContextPack;
  designMarkdown?: string | null;
  codeReviewMarkdown?: string | null;
}

export function buildChecklistAiPrompt(params: BuildChecklistAiPromptParams): string {
  const sections: string[] = [
    '# Stage 8 可执行验证清单补全指令（只读模式）',
    '',
    '你是一名资深 SaaS 质量与发布工程师（严格只读模式，严禁修改任何仓库文件）。',
    '请基于下方的离线验证清单骨架、设计定稿、代码审查结论以及真实变更 Diff，将占位符替换为**真实接口路径、真实字段名、带租户 Token 的可执行 `curl` 命令、跨租户越权负向用例和只读核对 SQL**。',
    '',
    '## 硬性要求',
    '1. 保留完整的多仓发布顺序、回滚顺序与高危变更列表。',
    '2. 所有 SQL 必须严格为只读 `SELECT` 查询，严禁包含 `INSERT`/`UPDATE`/`DELETE`/`DROP`。',
    '3. 不要输出真实密钥或生产 Token，请使用环境变量占位符（如 `${TENANT_A_TOKEN}`）。',
    '4. 请直接输出完整的最终 Markdown（或输出仅含 `{"checklist_markdown": "..."}` 的单一 JSON 对象）。',
    '',
    '---',
    '',
    '## 离线骨架（待补全）',
    redactInlineSecrets(params.offlineSkeleton).text,
    '',
  ];

  if (params.designMarkdown?.trim()) {
    sections.push('## 设计方案参考');
    sections.push(
      redactInlineSecrets(truncateDesignSpecPreservingEdges(params.designMarkdown, 24000)).text,
    );
    sections.push('');
  }

  if (params.codeReviewMarkdown?.trim()) {
    sections.push('## 代码审查结论参考');
    sections.push(redactInlineSecrets(params.codeReviewMarkdown.trim().slice(0, 12000)).text);
    sections.push('');
  }

  sections.push('## 本次变更 Smart Context Pack');
  sections.push(params.contextPack.markdown.slice(0, 60000));

  return sections.join('\n');
}
