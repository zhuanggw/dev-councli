import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupAllChildProcesses,
  getTrackedChildPids,
  installGlobalSignalHandlers,
  registerChildProcess,
} from '../src/process-cleanup.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 40,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

describe('Milestone 1: Global Signal Forwarding & Anti-Orphan Process Tree Cleanup', () => {
  afterEach(() => {
    cleanupAllChildProcesses('SIGKILL');
  });

  it('terminates both direct child and spawned grandchild processes so zero orphans survive', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-proc-'));
    const pidFile = path.join(tmpDir, 'grandchild.pid');

    // Child script spawns a long-sleeping grandchild process and writes grandchild PID to disk
    const childScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore'
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), 'utf8');
      setInterval(() => {}, 1000);
    `;

    const child = spawn(process.execPath, ['-e', childScript], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });

    registerChildProcess(child);
    expect(child.pid).toBeDefined();
    expect(getTrackedChildPids()).toContain(child.pid!);

    const ready = await waitForCondition(() => fs.existsSync(pidFile));
    expect(ready).toBe(true);

    const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isInteger(grandchildPid)).toBe(true);
    expect(isPidAlive(child.pid!)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    const signaledCount = cleanupAllChildProcesses('SIGKILL');
    expect(signaledCount).toBe(1);
    expect(getTrackedChildPids()).toHaveLength(0);

    const bothExited = await waitForCondition(
      () => !isPidAlive(child.pid!) && !isPidAlive(grandchildPid),
    );
    expect(bothExited).toBe(true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('cleans up tracked children when SIGINT handler fires', async () => {
    let capturedExit: { code: number; signal: NodeJS.Signals } | null = null;
    const uninstall = installGlobalSignalHandlers({
      onTerminate: (code, signal) => {
        capturedExit = { code, signal };
      },
    });

    try {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: process.platform !== 'win32',
        stdio: 'ignore',
      });
      registerChildProcess(child);
      const childPid = child.pid!;
      expect(isPidAlive(childPid)).toBe(true);

      process.emit('SIGINT', 'SIGINT');

      expect(capturedExit).toEqual({ code: 130, signal: 'SIGINT' });
      const dead = await waitForCondition(() => !isPidAlive(childPid));
      expect(dead).toBe(true);
    } finally {
      uninstall();
    }
  });
});
