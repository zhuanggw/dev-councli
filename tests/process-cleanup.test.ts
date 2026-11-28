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

  it('retains stubborn SIGTERM-ignoring children so second SIGINT / exit SIGKILL still kills them', async () => {
    if (process.platform === 'win32') {
      // On Windows, taskkill /T /F already force-terminates on the first cleanup call
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-council-sigterm-'));
    const readyFile = path.join(tmpDir, 'ready');

    const stubbornScript = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      fs.writeFileSync(${JSON.stringify(readyFile)}, 'ok', 'utf8');
      setInterval(() => {}, 1000);
    `;

    const events: Array<{ code: number; signal: NodeJS.Signals }> = [];
    const uninstall = installGlobalSignalHandlers({
      onTerminate: (code, signal) => {
        events.push({ code, signal });
      },
    });

    try {
      const child = spawn(process.execPath, ['-e', stubbornScript], {
        detached: true,
        stdio: 'ignore',
      });
      registerChildProcess(child);
      const pid = child.pid!;

      expect(await waitForCondition(() => fs.existsSync(readyFile))).toBe(true);

      // First SIGINT sends SIGTERM; child ignores SIGTERM, so it MUST remain tracked!
      process.emit('SIGINT', 'SIGINT');
      expect(events).toHaveLength(1);
      expect(getTrackedChildPids()).toContain(pid);

      // Second SIGINT escalates to SIGKILL and kills the stubborn child
      process.emit('SIGINT', 'SIGINT');
      expect(events).toHaveLength(2);
      expect(await waitForCondition(() => !isPidAlive(pid))).toBe(true);
    } finally {
      uninstall();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
