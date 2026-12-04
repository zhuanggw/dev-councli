import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFileSync,
  getDevFlowDir,
  getTaskDir,
  getTaskManifestPath,
} from './paths.js';
import {
  TASK_ARTIFACTS,
  type TaskAssumption,
  type TaskManifest,
  type TaskRepoSnapshot,
  type TaskRunTelemetryEntry,
  type TaskStage,
  type WorkspaceInfo,
} from './types.js';
import { ensureWorkspaceGitExcludes } from './workspace.js';

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Normalizes a human task name into a safe directory slug under `.dev-flow/<task>/`.
 * Preserves Unicode letters/digits (including Chinese characters), `-`, and `_`,
 * while blocking path traversal (`..`), trailing dots, and Windows reserved device names.
 */
export function sanitizeTaskId(rawTaskName: string): string {
  const trimmed = rawTaskName.trim();
  if (!trimmed) {
    throw new Error('Task name cannot be empty.');
  }
  if (trimmed === '.' || /(^|[/\\])\.\.([/\\]|$)/.test(trimmed)) {
    throw new Error(`Invalid task name "${rawTaskName}": path traversal segments are not allowed.`);
  }

  const normalized = trimmed
    .replace(/[/\\:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');

  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error(`Invalid task name "${rawTaskName}".`);
  }

  if (WINDOWS_RESERVED_NAMES.test(normalized)) {
    throw new Error(`Invalid task name "${rawTaskName}": reserved system device name.`);
  }

  return normalized;
}

export interface CreateTaskOptions {
  title?: string;
  description?: string;
  scopedRepos?: string[];
}

/**
 * Initializes or loads `.dev-flow/<task>/` inside the workspace root.
 * Ensures `.git/info/exclude` is written across all repositories BEFORE creating `.dev-flow/`.
 */
export function ensureTask(
  workspace: WorkspaceInfo,
  rawTaskName: string,
  options?: CreateTaskOptions,
): TaskManifest {
  const taskId = sanitizeTaskId(rawTaskName);
  ensureWorkspaceGitExcludes(workspace);

  const existing = loadTask(workspace.rootDir, taskId);
  if (existing) {
    return existing;
  }

  const taskDir = getTaskDir(workspace.rootDir, taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  const now = new Date().toISOString();
  const manifest: TaskManifest = {
    id: taskId,
    title: options?.title?.trim() || rawTaskName.trim(),
    ...(options?.description ? { description: options.description } : {}),
    stage: 'init',
    workspaceMode: workspace.mode,
    workspaceRoot: workspace.rootDir,
    repos: workspace.repos.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      stack: r.stack,
      path: r.path,
    })),
    ...(options?.scopedRepos && options.scopedRepos.length > 0
      ? { scopedRepos: options.scopedRepos }
      : {}),
    fatalContradiction: false,
    assumptions: [],
    artifacts: {},
    createdAt: now,
    updatedAt: now,
  };

  saveTask(workspace.rootDir, manifest);
  return manifest;
}

export function loadTask(workspaceRoot: string, rawTaskName: string): TaskManifest | null {
  const taskId = sanitizeTaskId(rawTaskName);
  const manifestPath = getTaskManifestPath(workspaceRoot, taskId);
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  const content = fs.readFileSync(manifestPath, 'utf8');
  return JSON.parse(content) as TaskManifest;
}

export function saveTask(workspaceRoot: string, manifest: TaskManifest): string {
  const taskId = sanitizeTaskId(manifest.id);
  const taskDir = getTaskDir(workspaceRoot, taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  manifest.updatedAt = new Date().toISOString();
  const manifestPath = getTaskManifestPath(workspaceRoot, taskId);
  atomicWriteFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifestPath;
}

export function updateTask(
  workspaceRoot: string,
  rawTaskName: string,
  patch: {
    stage?: TaskStage;
    fatalContradiction?: boolean;
    fatalReason?: string | null;
    assumptions?: TaskAssumption[];
    artifacts?: Record<string, string>;
    title?: string;
    description?: string;
    repos?: TaskRepoSnapshot[];
    scopedRepos?: string[] | null;
  },
): TaskManifest {
  const existing = loadTask(workspaceRoot, rawTaskName);
  if (!existing) {
    throw new Error(`Task "${rawTaskName}" does not exist under ${getDevFlowDir(workspaceRoot)}.`);
  }

  const updated: TaskManifest = {
    ...existing,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.stage !== undefined ? { stage: patch.stage } : {}),
    ...(patch.repos !== undefined ? { repos: patch.repos } : {}),
    ...(patch.fatalContradiction !== undefined
      ? { fatalContradiction: patch.fatalContradiction }
      : {}),
    ...(patch.assumptions !== undefined ? { assumptions: patch.assumptions } : {}),
    artifacts: {
      ...existing.artifacts,
      ...(patch.artifacts ?? {}),
    },
    updatedAt: new Date().toISOString(),
  };

  if (patch.fatalReason === null) {
    delete updated.fatalReason;
  } else if (patch.fatalReason !== undefined) {
    updated.fatalReason = patch.fatalReason;
  }

  if (patch.scopedRepos === null) {
    delete updated.scopedRepos;
  } else if (patch.scopedRepos !== undefined) {
    if (patch.scopedRepos.length > 0) {
      updated.scopedRepos = patch.scopedRepos;
    } else {
      delete updated.scopedRepos;
    }
  }

  saveTask(workspaceRoot, updated);
  return updated;
}

/**
 * Discovers conventional task artifacts written directly on disk (for example `03-design-v2.md`
 * authored by an IDE agent) and backfills any missing entries into `task.json.artifacts`.
 * Call only from write commands so read-only commands (`status`, `doctor`) never mutate disk state.
 */
export function syncTaskArtifactsFromDisk(
  workspaceRoot: string,
  rawTaskName: string,
): TaskManifest | null {
  const existing = loadTask(workspaceRoot, rawTaskName);
  if (!existing) {
    return null;
  }
  const missingArtifacts: Record<string, string> = {};
  for (const [key, filename] of Object.entries(TASK_ARTIFACTS)) {
    if (existing.artifacts[key]) continue;
    const fullPath = getTaskArtifactPath(workspaceRoot, existing.id, filename);
    if (fs.existsSync(fullPath)) {
      try {
        if (fs.statSync(fullPath).isFile() && fs.statSync(fullPath).size > 0) {
          missingArtifacts[key] = filename;
        }
      } catch {
        // Ignore stat error
      }
    }
  }
  if (Object.keys(missingArtifacts).length === 0) {
    return existing;
  }
  return updateTask(workspaceRoot, existing.id, { artifacts: missingArtifacts });
}

export function getTaskArtifactPath(
  workspaceRoot: string,
  rawTaskName: string,
  artifactFilename: string,
): string {
  const taskId = sanitizeTaskId(rawTaskName);
  const trimmedArtifact = artifactFilename.trim();
  if (
    !trimmedArtifact ||
    trimmedArtifact === '.' ||
    trimmedArtifact.includes('..') ||
    trimmedArtifact.includes('/') ||
    trimmedArtifact.includes('\\') ||
    path.isAbsolute(trimmedArtifact)
  ) {
    throw new Error(`Invalid artifact filename "${artifactFilename}".`);
  }
  return path.join(getTaskDir(workspaceRoot, taskId), trimmedArtifact);
}

export function readTaskArtifact(
  workspaceRoot: string,
  rawTaskName: string,
  artifactFilename: string,
): string | null {
  const filePath = getTaskArtifactPath(workspaceRoot, rawTaskName, artifactFilename);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return fs.readFileSync(filePath, 'utf8');
}

export function writeTaskArtifact(
  workspaceRoot: string,
  rawTaskName: string,
  artifactFilename: string,
  markdownContent: string,
): string {
  const filePath = getTaskArtifactPath(workspaceRoot, rawTaskName, artifactFilename);
  atomicWriteFileSync(
    filePath,
    markdownContent.endsWith('\n') ? markdownContent : `${markdownContent}\n`,
  );
  return filePath;
}

export function getCodeReviewRunsDir(workspaceRoot: string, rawTaskName: string): string {
  const taskId = sanitizeTaskId(rawTaskName);
  return path.join(getTaskDir(workspaceRoot, taskId), '.code-review-runs');
}

export function getTaskTelemetryPath(workspaceRoot: string, rawTaskName: string): string {
  const taskId = sanitizeTaskId(rawTaskName);
  return path.join(getTaskDir(workspaceRoot, taskId), '.runs-telemetry.jsonl');
}

/**
 * Appends a single NDJSON telemetry record (model timing, token usage, turns, deniedActions,
 * parse strategy, or failure reason) under `.dev-flow/<task>/.runs-telemetry.jsonl`.
 * Best-effort: telemetry I/O errors never abort the primary workflow command.
 */
export function appendTaskTelemetry(
  workspaceRoot: string,
  rawTaskName: string,
  entry: TaskRunTelemetryEntry,
): void {
  try {
    const filePath = getTaskTelemetryPath(workspaceRoot, rawTaskName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Telemetry is strictly diagnostic and must never fail a review command
  }
}

export function readTaskTelemetry(
  workspaceRoot: string,
  rawTaskName: string,
): TaskRunTelemetryEntry[] {
  const filePath = getTaskTelemetryPath(workspaceRoot, rawTaskName);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    const records: TaskRunTelemetryEntry[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<TaskRunTelemetryEntry>;
        if (parsed && parsed.version === 1 && typeof parsed.modelId === 'string') {
          records.push(parsed as TaskRunTelemetryEntry);
        }
      } catch {
        // Ignore malformed telemetry line
      }
    }
    return records;
  } catch {
    return [];
  }
}

export function isFallbackCorruptedDesignArtifact(markdown: string): boolean {
  return markdown.includes('[JSON_PARSE_FALLBACK]') && markdown.includes('原始模型输出（JSON 解析降级保留）');
}

/**
 * Loads the effective design specification for downstream Stage 6 (`review-code`) and Stage 8 (`checklist`):
 * - When `04-design-delta.md` exists (and is not a JSON fallback dump), pins it above the base design artifact.
 * - When `04-design-final.md` suffered `[JSON_PARSE_FALLBACK]` and a clean `03-design-v2.md` / `01-design-v1.md`
 *   exists, prefers the clean design document instead of feeding 20KB+ of escaped raw JSON into downstream prompts.
 */
export function loadEffectiveDesignSpec(
  workspaceRoot: string,
  rawTaskName: string,
): string | null {
  const rawDelta = readTaskArtifact(workspaceRoot, rawTaskName, TASK_ARTIFACTS.designDelta);
  const deltaContent =
    rawDelta && !isFallbackCorruptedDesignArtifact(rawDelta) ? rawDelta : null;
  let baseContent: string | null = null;
  let baseFilename: string | null = null;
  let fallbackFinalContent: string | null = null;

  for (const artifact of [
    TASK_ARTIFACTS.designFinal,
    TASK_ARTIFACTS.designV2,
    TASK_ARTIFACTS.designV1,
  ]) {
    const candidate = readTaskArtifact(workspaceRoot, rawTaskName, artifact);
    if (candidate && candidate.trim().length > 0) {
      if (artifact === TASK_ARTIFACTS.designFinal && isFallbackCorruptedDesignArtifact(candidate)) {
        fallbackFinalContent = candidate.trim();
        continue;
      }
      baseContent = candidate.trim();
      baseFilename = artifact;
      break;
    }
  }

  if (!baseContent && fallbackFinalContent) {
    baseContent = fallbackFinalContent;
    baseFilename = TASK_ARTIFACTS.designFinal;
  }

  const trimmedDelta = deltaContent?.trim() ?? '';
  if (trimmedDelta && baseContent) {
    return [
      `> **增量复核最新修订（\`${TASK_ARTIFACTS.designDelta}\`，若与下方基线冲突以此为准）**:`,
      '',
      trimmedDelta,
      '',
      '---',
      '',
      `> **基线设计文档（\`${baseFilename}\`）**:`,
      '',
      baseContent,
    ].join('\n');
  }

  return trimmedDelta || baseContent || null;
}

/**
 * Writes Stage 0 clarification decisions to `.dev-flow/<task>/decisions.md`
 * and updates `task.json` metadata.
 */
export function writeDecisions(
  workspace: WorkspaceInfo,
  rawTaskName: string,
  markdownContent: string,
): { filePath: string; manifest: TaskManifest } {
  const manifest = ensureTask(workspace, rawTaskName);
  const filePath = getTaskArtifactPath(workspace.rootDir, manifest.id, TASK_ARTIFACTS.decisions);
  atomicWriteFileSync(
    filePath,
    markdownContent.endsWith('\n') ? markdownContent : `${markdownContent}\n`,
  );

  const updated = updateTask(workspace.rootDir, manifest.id, {
    stage: manifest.stage === 'init' ? 'decisions' : manifest.stage,
    artifacts: {
      decisions: TASK_ARTIFACTS.decisions,
    },
  });

  return { filePath, manifest: updated };
}

export function readDecisions(workspaceRoot: string, rawTaskName: string): string | null {
  const filePath = getTaskArtifactPath(workspaceRoot, rawTaskName, TASK_ARTIFACTS.decisions);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return fs.readFileSync(filePath, 'utf8');
}

export function listTasks(workspaceRoot: string): TaskManifest[] {
  const devFlowDir = getDevFlowDir(workspaceRoot);
  if (!fs.existsSync(devFlowDir)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(devFlowDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const manifests: TaskManifest[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(devFlowDir, entry.name, 'task.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as TaskManifest;
      manifests.push(parsed);
    } catch {
      // Skip malformed task folders
    }
  }

  return manifests.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
