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

  saveTask(workspaceRoot, updated);
  return updated;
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

/**
 * Loads the effective design specification for downstream Stage 6 (`review-code`) and Stage 8 (`checklist`):
 * When `04-design-delta.md` exists, pins it above the base design artifact (`04-design-final.md` / `03-design-v2.md` / `01-design-v1.md`)
 * so overridden `[架构联动]` assumptions take highest precedence during code review and checklist generation.
 */
export function loadEffectiveDesignSpec(
  workspaceRoot: string,
  rawTaskName: string,
): string | null {
  const deltaContent = readTaskArtifact(workspaceRoot, rawTaskName, TASK_ARTIFACTS.designDelta);
  let baseContent: string | null = null;
  let baseFilename: string | null = null;

  for (const artifact of [
    TASK_ARTIFACTS.designFinal,
    TASK_ARTIFACTS.designV2,
    TASK_ARTIFACTS.designV1,
  ]) {
    const candidate = readTaskArtifact(workspaceRoot, rawTaskName, artifact);
    if (candidate && candidate.trim().length > 0) {
      baseContent = candidate.trim();
      baseFilename = artifact;
      break;
    }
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
