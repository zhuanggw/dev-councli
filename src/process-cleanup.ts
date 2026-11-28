import { execFileSync, type ChildProcess } from 'node:child_process';

const activeChildren = new Set<ChildProcess>();
let defaultHandlersUninstall: (() => void) | null = null;

/**
 * Registers a spawned child process so that `Ctrl+C` (`SIGINT`), `SIGTERM`,
 * or unexpected process exit cleans up the entire subprocess tree and prevents
 * orphaned CLI processes from burning subscription quota in the background.
 *
 * Tip: Spawn CLI adapters with `detached: process.platform !== 'win32'` so POSIX
 * process-group signaling (`-pid`) terminates grandchildren cleanly as well.
 */
export function registerChildProcess(child: ChildProcess): () => void {
  activeChildren.add(child);
  const unregister = (): void => {
    activeChildren.delete(child);
  };
  child.once('exit', unregister);
  child.once('close', unregister);
  child.once('error', unregister);
  return unregister;
}

export function getTrackedChildPids(): number[] {
  const pids: number[] = [];
  for (const child of activeChildren) {
    if (typeof child.pid === 'number' && child.exitCode === null) {
      pids.push(child.pid);
    }
  }
  return pids;
}

/**
 * Terminates a process and its entire descendant tree cross-platform.
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // Process already exited
      }
    }
    return;
  }

  // On POSIX: discover descendants first (before signaling changes parent links),
  // signal the process group (-pid), and also signal individual descendants + root PID.
  const descendantPids = findPosixDescendantPids(pid);

  try {
    process.kill(-pid, signal);
  } catch {
    // Not a process group leader; fall through to individual PID kills
  }

  for (const childPid of descendantPids) {
    try {
      process.kill(childPid, signal);
    } catch {
      // Already exited
    }
  }

  try {
    process.kill(pid, signal);
  } catch {
    // Already exited
  }
}

function findPosixDescendantPids(rootPid: number): number[] {
  const collected: number[] = [];
  const queue: number[] = [rootPid];
  const visited = new Set<number>([rootPid]);

  while (queue.length > 0) {
    const current = queue.shift()!;
    try {
      const stdout = execFileSync('pgrep', ['-P', String(current)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const children = stdout
        .split(/\s+/)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);
      for (const childPid of children) {
        if (!visited.has(childPid)) {
          visited.add(childPid);
          collected.push(childPid);
          queue.push(childPid);
        }
      }
    } catch {
      // pgrep exits with code 1 when a process has no children, or if pgrep is unavailable
    }
  }

  // Kill deepest descendants first
  return collected.reverse();
}

/**
 * Terminates all currently tracked child process trees.
 * Keeps still-running processes registered on graceful signals (`SIGTERM`) so a follow-up
 * `SIGKILL` (second `Ctrl+C` or `process.on('exit')`) can force-kill stubborn children
 * that trap and ignore `SIGTERM`.
 */
export function cleanupAllChildProcesses(signal: NodeJS.Signals = 'SIGTERM'): number {
  const snapshot = Array.from(activeChildren);

  let count = 0;
  for (const child of snapshot) {
    if (child.exitCode !== null) {
      activeChildren.delete(child);
      continue;
    }

    if (typeof child.pid === 'number') {
      killProcessTree(child.pid, signal);
      count += 1;
    } else {
      try {
        child.kill(signal);
      } catch {
        // Ignore already-dead child
      }
    }

    if (signal === 'SIGKILL') {
      activeChildren.delete(child);
    }
  }
  return count;
}

export interface SignalHandlerOptions {
  /** Custom exit callback (primarily for unit tests so process.exit is not invoked directly). */
  onTerminate?: (exitCode: number, signal: NodeJS.Signals) => void;
}

/**
 * Installs global `SIGINT`, `SIGTERM`, `SIGHUP`, and `exit` cleanup hooks.
 * Returns an idempotent uninstall function for clean test teardown.
 */
export function installGlobalSignalHandlers(options?: SignalHandlerOptions): () => void {
  const isCustomHandler = Boolean(options?.onTerminate);
  if (!isCustomHandler && defaultHandlersUninstall) {
    return defaultHandlersUninstall;
  }

  let terminationSignaled = false;

  const handleSignal = (signal: NodeJS.Signals, exitCode: number): void => {
    if (terminationSignaled) {
      // Second signal escalates immediately to SIGKILL
      cleanupAllChildProcesses('SIGKILL');
    } else {
      terminationSignaled = true;
      cleanupAllChildProcesses('SIGTERM');
    }

    if (options?.onTerminate) {
      options.onTerminate(exitCode, signal);
      return;
    }
    process.exit(exitCode);
  };

  const onSigInt = (): void => handleSignal('SIGINT', 130);
  const onSigTerm = (): void => handleSignal('SIGTERM', 143);
  const onSigHup = (): void => handleSignal('SIGHUP', 129);
  const onExit = (): void => {
    cleanupAllChildProcesses('SIGKILL');
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  if (process.platform !== 'win32') {
    process.on('SIGHUP', onSigHup);
  }
  process.on('exit', onExit);

  const uninstall = (): void => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    if (process.platform !== 'win32') {
      process.off('SIGHUP', onSigHup);
    }
    process.off('exit', onExit);
    if (!isCustomHandler && defaultHandlersUninstall === uninstall) {
      defaultHandlersUninstall = null;
    }
  };

  if (!isCustomHandler) {
    defaultHandlersUninstall = uninstall;
  }

  return uninstall;
}
