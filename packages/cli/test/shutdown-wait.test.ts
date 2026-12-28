import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonShutdownCoordinator,
  daemonRuntimeState,
  reportDaemonShutdownResult,
  waitForDaemonExit,
} from '../src/daemon/shutdown-wait.js';
import { _autoUpdateIo } from '../src/daemon/manifest.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import {
  clearStopRequest, takeStopRequest, waitUntilStopRequestUsed, writeStopRequest,
} from '../src/daemon/stop-request.js';
import { stopDaemonIfRunning } from '../src/update/stop-daemon.js';

const originalDkgHome = process.env.DKG_HOME;
const originalShutdownTimeout = process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS;
const temporaryHomes: string[] = [];
const originalAtomicWriteIo = { ..._autoUpdateIo };

afterEach(async () => {
  Object.assign(_autoUpdateIo, originalAtomicWriteIo);
  if (originalDkgHome === undefined) delete process.env.DKG_HOME;
  else process.env.DKG_HOME = originalDkgHome;
  if (originalShutdownTimeout === undefined) delete process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS;
  else process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = originalShutdownTimeout;
  await Promise.all(temporaryHomes.splice(0).map((path) => rm(path, {
    recursive: true,
    force: true,
  })));
});

describe('daemon lifecycle shutdown wait', () => {
  it('rejects malformed and structurally invalid persisted policy state', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-policy-invalid-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;

    await writeFile(join(dkgHome, 'shutdown-policy.json'), '{not-json', 'utf8');
    await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toBeNull();

    await writeFile(join(dkgHome, 'shutdown-policy.json'), JSON.stringify({
      version: 2,
      pid: process.pid,
      hardTimeoutMs: 60_000,
    }), 'utf8');
    await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toBeNull();
  });

  it('rolls back policy state when the PID claim cannot be written', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-pid-claim-failure-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await mkdir(join(dkgHome, 'daemon.pid'));

    await expect(
      daemonRuntimeState.claim(process.pid, resolveShutdownPolicy('60000')),
    ).rejects.toThrow();
    await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toBeNull();
  });

  it('surfaces non-ENOENT policy cleanup failures', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-policy-cleanup-failure-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await daemonRuntimeState.claim(process.pid, resolveShutdownPolicy('60000'));

    await chmod(dkgHome, 0o500);
    try {
      await expect(daemonRuntimeState.release(process.pid)).rejects.toThrow();
    } finally {
      await chmod(dkgHome, 0o700);
      await daemonRuntimeState.release(process.pid);
    }
  });

  it('uses the default timeout, clock, and process probe for an exited PID', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-default-wait-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await expect(waitForDaemonExit(9_999_999)).resolves.toBe(true);
  });

  it('signals and waits for a real owned child through the default coordinator I/O', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-default-coordinator-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    try {
      await daemonRuntimeState.claim(child.pid!, resolveShutdownPolicy('5000'));
      await expect(stopDaemonIfRunning()).resolves.toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  it('reports a real default-coordinator timeout when a worker ignores SIGTERM', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-default-timeout-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    const child = spawn(process.execPath, [
      '-e',
      "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)",
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await daemonRuntimeState.claim(child.pid!, resolveShutdownPolicy('5000'));
      await expect(stopDaemonIfRunning()).resolves.toBe(false);
      expect(error).toHaveBeenCalledWith(
        'Daemon is still running after the configured shutdown deadline (6000ms).',
      );
    } finally {
      error.mockRestore();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await daemonRuntimeState.release(child.pid!).catch(() => undefined);
    }
  }, 20_000);

  it('classifies signal races, cleanup errors, and reporter cleanup diagnostics', async () => {
    const cleanupError = new Error('state cleanup failed');
    const cleanupFailure = createDaemonShutdownCoordinator({
      runtimeState: {
        readPid: async () => 42,
        resolveWaitTimeoutMs: async () => 1_000,
        release: async () => { throw cleanupError; },
      },
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed: async () => {} },
      isRunning: () => true,
      kill: () => {},
      waitForExit: async () => true,
    });
    const result = await cleanupFailure.stopViaSignal();
    expect(result).toEqual({
      status: 'stopped',
      pid: 42,
      timeoutMs: 1_000,
      cleanupError,
    });
    const errors: string[] = [];
    expect(reportDaemonShutdownResult(result, {
      log: () => {},
      error: (message) => errors.push(message),
    })).toBe(true);
    expect(errors).toEqual(['Daemon runtime-state cleanup error: state cleanup failed']);

    const signalRace = (code: string) => createDaemonShutdownCoordinator({
      runtimeState: {
        readPid: async () => 42,
        resolveWaitTimeoutMs: async () => 1_000,
        release: async () => {},
      },
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed: async () => {} },
      isRunning: () => true,
      kill: () => { throw Object.assign(new Error(code), { code }); },
      waitForExit: async () => true,
    });
    await expect(signalRace('ESRCH').stopViaSignal()).resolves.toMatchObject({ status: 'stopped' });
    await expect(signalRace('EACCES').stopViaSignal()).rejects.toMatchObject({ code: 'EACCES' });
  });

  /** Stops worker 42 by `how`, with what each step does replaced as given, and says which steps were taken. */
  async function stop(
    how: 'stopViaSignal' | 'stopViaRequest',
    { pid = 42, killCode, writeCode, endsMeanwhile = false }: {
      pid?: number; killCode?: string; writeCode?: string; endsMeanwhile?: boolean;
    } = {},
  ) {
    const steps: string[] = [];
    const errors: string[] = [];
    let running = true;
    let writing = () => {};
    const written = new Promise<void>((resolve) => { writing = resolve; });
    const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };
    const stopping = createDaemonShutdownCoordinator({
      runtimeState: { readPid: async () => pid, resolveWaitTimeoutMs: async () => 1_000, release: async () => {} },
      stopRequest: {
        write: async (worker) => {
          steps.push(`request ${worker}`);
          if (writeCode) fail(writeCode);
          if (endsMeanwhile) await written;
        },
        clear: async (worker) => { steps.push(`clear ${worker}`); },
        waitUntilUsed: async (worker) => { steps.push(`used ${worker}`); },
      },
      isRunning: () => running,
      kill: (worker, signal) => { steps.push(`${signal} ${worker}`); if (killCode) fail(killCode); },
      waitForExit: async () => true,
    })[how]().then(
      (result) => [result.status, reportDaemonShutdownResult(result, { log: () => {}, error: (line) => errors.push(line) })],
      (error) => error.code,
    );
    if (endsMeanwhile) {
      // The write is under way, and whatever does not wait for it has been done, when the worker ends.
      await vi.waitFor(() => expect(steps).toEqual([`request ${pid}`]));
      await new Promise((resolve) => { setImmediate(resolve); });
      running = false;
      writing();
    }
    return { outcome: await stopping, steps, errors };
  }

  it('tells the supervisor before it signals the worker, and takes that back when the signal was refused', async () => {
    const stopped = ['stopped', true];
    await expect(stop('stopViaSignal')).resolves
      .toMatchObject({ outcome: stopped, steps: ['request 42', 'SIGTERM 42', 'used 42'] });
    await expect(stop('stopViaSignal', { killCode: 'ESRCH' })).resolves
      .toMatchObject({ outcome: stopped, steps: ['request 42', 'SIGTERM 42', 'used 42'] });
    await expect(stop('stopViaSignal', { killCode: 'EPERM' })).resolves
      .toMatchObject({ outcome: 'EPERM', steps: ['request 42', 'SIGTERM 42', 'clear 42'] });
  });

  it('stops a worker by request without a signal', async () => {
    await expect(stop('stopViaRequest')).resolves.toMatchObject({ outcome: ['stopped', true], steps: ['request 42', 'used 42'] });
  });

  it.each(['stopViaSignal', 'stopViaRequest'] as const)('%s does not say "stopped" when the supervisor may not have been told', async (how) => {
    // Its supervisor would take the exit code of a signalled worker on Windows for a crash.
    await expect(stop(how, { writeCode: 'ENOSPC' })).resolves.toMatchObject({ outcome: 'ENOSPC', steps: ['request 42'] });
    // The supervisor can have seen this worker end, and decided to start another, before the request was there.
    await expect(stop(how, { endsMeanwhile: true })).resolves.toEqual({
      outcome: ['unconfirmed', false],
      steps: ['request 42'],
      errors: ['Daemon ended by itself just before it was asked to stop, and its supervisor may start it again. Check with "dkg status".'],
    });
  });

  it.each(['stopViaSignal', 'stopViaRequest'] as const)('%s does not say "stopped" before the supervisor has used the request up', async (how) => {
    // A `dkg start` that comes after "Stopped." would drop the request unread.
    let used = () => {};
    const waitUntilUsed = vi.fn(() => new Promise<void>((resolve) => { used = resolve; }));
    let outcome: string | undefined;
    const stopping = createDaemonShutdownCoordinator({
      runtimeState: { readPid: async () => 42, resolveWaitTimeoutMs: async () => 1_000, release: async () => {} },
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed },
      isRunning: () => true,
      kill: () => {},
      waitForExit: async () => true,
    })[how]().then((result) => { outcome = result.status; });
    await vi.waitFor(() => expect(waitUntilUsed).toHaveBeenCalledWith(42));
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(outcome).toBeUndefined();
    used();
    await stopping;
    expect(outcome).toBe('stopped');
  });

  it.each([0, -1, Number.NaN])('takes a recorded pid of %d, which names no single process, as no daemon', async (pid) => {
    for (const how of ['stopViaSignal', 'stopViaRequest'] as const) {
      await expect(stop(how, { pid })).resolves.toMatchObject({ outcome: ['not-running', true], steps: [] });
    }
  });

  it('waits for the supervisor to use the request up, but not forever', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-stop-request-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await writeStopRequest(42);
    let used = false;
    const waiting = waitUntilStopRequestUsed(42).then(() => { used = true; });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    expect(used).toBe(false);
    await expect(takeStopRequest(42)).resolves.toBe(true);
    await waiting;

    // Its supervisor is gone, or runs a version that does not know the request.
    await writeStopRequest(42);
    const startedAt = performance.now();
    await waitUntilStopRequestUsed(42, 200);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(190);
    await waitUntilStopRequestUsed(43);
  });

  it('takes back only the request for the worker it could not signal', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-stop-request-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await writeStopRequest(43);
    await clearStopRequest(42);
    await expect(takeStopRequest(43)).resolves.toBe(true);
    await expect(takeStopRequest(43)).resolves.toBe(false);
  });

  it('uses the worker-captured policy when the later command environment differs', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-policy-state-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = '60000';
    await daemonRuntimeState.claim(process.pid, resolveShutdownPolicy(
      process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS,
    ));

    process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = '5000';
    await expect(daemonRuntimeState.resolveWaitTimeoutMs(process.pid)).resolves.toBe(61_000);
    await expect(daemonRuntimeState.resolveWaitTimeoutMs(process.pid + 1)).resolves.toBe(301_000);
  });

  it('falls back to the maximum valid bounded policy when captured state is absent', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-policy-missing-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await expect(daemonRuntimeState.resolveWaitTimeoutMs(process.pid)).resolves.toBe(301_000);
  });

  it('lets only the owning PID consume and remove persisted policy', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-policy-owner-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await daemonRuntimeState.claim(process.pid, resolveShutdownPolicy('60000'));

    await expect(daemonRuntimeState.readPolicy(process.pid + 1)).resolves.toBeNull();
    await daemonRuntimeState.release(process.pid + 1);
    await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toEqual({
      hardTimeoutMs: 60_000,
    });

    await daemonRuntimeState.release(process.pid);
    await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toBeNull();
  });

  it('keeps the previous complete policy visible when an atomic replacement is interrupted', async () => {
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-shutdown-policy-atomic-'));
    temporaryHomes.push(dkgHome);
    process.env.DKG_HOME = dkgHome;
    await daemonRuntimeState.claim(process.pid, resolveShutdownPolicy('60000'));

    const writes: string[] = [];
    const renames: Array<[string, string]> = [];
    _autoUpdateIo.writeFile = (async (path: unknown) => {
      writes.push(String(path));
    }) as typeof _autoUpdateIo.writeFile;
    _autoUpdateIo.rename = (async (from: unknown, to: unknown) => {
      renames.push([String(from), String(to)]);
      throw new Error('interrupted before replace');
    }) as typeof _autoUpdateIo.rename;
    _autoUpdateIo.unlink = (async () => {}) as typeof _autoUpdateIo.unlink;

    await expect(
      daemonRuntimeState.claim(process.pid, resolveShutdownPolicy('5000')),
    ).rejects.toThrow('interrupted before replace');
    expect(writes[0]).toMatch(/shutdown-policy\.json\.tmp\./u);
    expect(renames[0]?.[1]).toMatch(/shutdown-policy\.json$/u);
    await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toEqual({
      hardTimeoutMs: 60_000,
    });
  });

  it('reports a shutdown longer than 10s as successful within its configured budget', async () => {
    let elapsedMs = 0;
    const stopped = await waitForDaemonExit(42, {
      timeoutMs: 61_000,
      now: () => elapsedMs,
      sleep: async (ms) => { elapsedMs += ms; },
      isRunning: () => elapsedMs < 30_000,
    });

    expect(stopped).toBe(true);
    expect(elapsedMs).toBe(30_000);
  });

  it('remains bounded when the worker does not exit', async () => {
    let elapsedMs = 0;
    const stopped = await waitForDaemonExit(42, {
      timeoutMs: 1_250,
      pollIntervalMs: 500,
      now: () => elapsedMs,
      sleep: async (ms) => { elapsedMs += ms; },
      isRunning: () => true,
    });

    expect(stopped).toBe(false);
    expect(elapsedMs).toBe(1_250);
  });
});
