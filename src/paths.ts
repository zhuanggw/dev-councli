import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEV_COUNCIL_DIR_NAME = '.dev-council';
export const DEV_FLOW_DIR_NAME = '.dev-flow';
export const CONFIG_FILE_NAME = 'config.yaml';
export const WORKSPACES_FILE_NAME = 'workspaces.yaml';
export const PROMPTS_DIR_NAME = 'prompts';
export const TASK_MANIFEST_FILE = 'task.json';

/**
 * Resolves the global `~/.dev-council` home directory.
 * Respects `DEV_COUNCIL_HOME` environment variable for isolated tests and custom setups.
 */
export function getCouncilHomeDir(overrideHomeDir?: string): string {
  if (overrideHomeDir) {
    return path.resolve(overrideHomeDir);
  }
  const envHome = process.env.DEV_COUNCIL_HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), DEV_COUNCIL_DIR_NAME);
}

export function getConfigFilePath(overrideHomeDir?: string): string {
  return path.join(getCouncilHomeDir(overrideHomeDir), CONFIG_FILE_NAME);
}

export function getWorkspacesRegistryPath(overrideHomeDir?: string): string {
  return path.join(getCouncilHomeDir(overrideHomeDir), WORKSPACES_FILE_NAME);
}

export function getUserPromptsDir(overrideHomeDir?: string): string {
  return path.join(getCouncilHomeDir(overrideHomeDir), PROMPTS_DIR_NAME);
}

export function getDevFlowDir(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), DEV_FLOW_DIR_NAME);
}

export function getTaskDir(workspaceRoot: string, taskId: string): string {
  return path.join(getDevFlowDir(workspaceRoot), taskId);
}

export function getTaskManifestPath(workspaceRoot: string, taskId: string): string {
  return path.join(getTaskDir(workspaceRoot, taskId), TASK_MANIFEST_FILE);
}

/**
 * Resolves real canonical filesystem path when the target exists, falling back to `path.resolve`.
 * Normalizes trailing slashes and drive-letter casing on Windows for reliable map lookups.
 */
export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    return normalizeComparablePath(real);
  } catch {
    return normalizeComparablePath(resolved);
  }
}

export function normalizeComparablePath(p: string): string {
  const normalized = path.normalize(p);
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(normalized)) {
    return normalized[0]!.toUpperCase() + normalized.slice(1);
  }
  return normalized;
}
