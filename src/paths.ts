import crypto from 'node:crypto';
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
 * Uses `fs.realpathSync.native` so Windows 8.3 short paths (`RUNNER~1`) expand consistently.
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

/**
 * Writes UTF-8 text atomically via a sibling temporary file + `renameSync`
 * so interrupted CLI invocations never leave half-written YAML/JSON files.
 */
export function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);

  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      fs.writeFileSync(targetPath, content, 'utf8');
      fs.rmSync(tmpPath, { force: true });
      return;
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * Looks up an environment variable key, matching case-insensitively on Windows
 * (preferring an exact key match first, then the last matching case-insensitive entry).
 */
export function lookupEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    let matched: string | undefined;
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && v !== undefined) {
        matched = v;
      }
    }
    return matched;
  }
  return undefined;
}

/**
 * Expands a leading `~` or `~/...` (`~\...`) against `userHome`.
 */
export function expandHomeTilde(rawPath: string, userHome: string = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') {
    return path.resolve(userHome);
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(userHome, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

