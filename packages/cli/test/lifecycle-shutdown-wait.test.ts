import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { stopDaemonIfRunning } from '../src/cli-helpers.js';
import { executeStopCommand, registerLifecycleCommands } from '../src/commands/lifecycle.js';
import {
  createDaemonShutdownCoordinator,
  daemonRuntimeState,
  daemonShutdownCoordinator,
  waitForDaemonExit,
  type DaemonShutdownResult,
} from '../src/daemon/shutdown-wait.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';

function simulatedExitWait(exitAfterMs: number | null): {
  elapsed: () => number;
  wait(pid: number, timeoutMs: number): Promise<boolean>;
} {
  let elapsedMs = 0;
  return {
    elapsed: () => elapsedMs,
    wait: (pid, timeoutMs) => waitForDaemonExit(pid, {
      timeoutMs,
      now: () => elapsedMs,
      sleep: async (ms) => { elapsedMs += ms; },
      isRunning: () => exitAfterMs === null || elapsedMs < exitAfterMs,
    }),
  };
}

/** A home of a running daemon (this process), with an API port only when `apiPort` is given. */
async function withDaemonHome(apiPort: string | undefined, run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'dkg-stop-command-'));
  vi.stubEnv('DKG_HOME', home);
  vi.stubEnv('DKG_API_PORT', undefined);
  try {
    await writeFile(join(home, 'daemon.pid'), String(process.pid));
    if (apiPort !== undefined) await writeFile(join(home, 'api.port'), apiPort);
    await run(home);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  }
}

describe('dkg stop while the API cannot take the request', () => {
  const unreachable = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const bootstrapping = Object.assign(new Error('HTTP 503'), {
    httpStatus: 503, responseBody: { ready: false, state: 'public-bootstrap-starting' },
  });

  function stopCommand(shutdownError: Error, signalled: DaemonShutdownResult) {
    const stopViaSignal = vi.fn(async () => signalled);
    const messages: string[] = [];
    const command = executeStopCommand({
      connectApi: async () => ({ shutdown: async () => { throw shutdownError; } }),
      coordinator: {
        stopViaApi: async (requestShutdown) => { await requestShutdown(); throw new Error('the request must have failed'); },
        stopViaSignal,
      },
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
    });
    return { command, stopViaSignal, messages };
  }

  it.each([
    ['no API port yet, and DKG_API_PORT names one nothing listens on', undefined, unreachable],
    ['a public bootstrap answers in place of the API', '9200', bootstrapping],
  ])('signals the worker: %s', async (_label, apiPort, error) => {
    await withDaemonHome(apiPort, async () => {
      const stopped = stopCommand(error, { status: 'stopped', pid: 42 });
      await expect(stopped.command).resolves.toBe(true);
      expect(stopped.stopViaSignal).toHaveBeenCalledTimes(1);
      expect(stopped.messages.at(-1)).toBe('Stopped.');
    });
  });

  it.each([
    ['a rejected token', undefined, Object.assign(new Error('Unauthorized'), { httpStatus: 401 })],
    ['an overloaded API', '9200', Object.assign(new Error('Too many requests in flight'), { httpStatus: 503 })],
    ['an API port of this home that does not answer', '9200', unreachable],
  ])('does not signal the worker over %s', async (_label, apiPort, error) => {
    await withDaemonHome(apiPort, async () => {
      const refused = stopCommand(error, { status: 'stopped', pid: 42 });
      await expect(refused.command).rejects.toBe(error);
      expect(refused.stopViaSignal).not.toHaveBeenCalled();
    });
  });

  it('reports the failed request when no daemon runs', async () => {
    await withDaemonHome(undefined, async () => {
      const notRunning = stopCommand(unreachable, { status: 'not-running', pid: null });
      await expect(notRunning.command).rejects.toBe(unreachable);
      expect(notRunning.messages).toEqual([]);
    });
  });

  it.each([
    ['exits 1 and says the node still runs after a timeout', { status: 'timed-out', pid: 42, timeoutMs: 1_250 }, [1],
      'Daemon is still running after the configured shutdown deadline (1250ms).'],
    ['exits 0 once the node stopped', { status: 'stopped', pid: 42 }, [], undefined],
  ] as const)('%s', async (_label, result, exitCodes, message) => {
    await withDaemonHome(undefined, async () => {
      vi.spyOn(daemonShutdownCoordinator, 'stopViaSignal').mockResolvedValue(result);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const program = new Command();
      registerLifecycleCommands(program);

      await program.parseAsync(['node', 'dkg', 'stop']);

      expect(exit.mock.calls.flat()).toEqual(exitCodes);
      expect(error.mock.calls.flat()).toEqual(message === undefined ? [] : [message]);
    });
  });
});

describe('lifecycle command shutdown waits', () => {
  it('lets dkg stop complete after a simulated 30s drain under the captured 60s policy', async () => {
    const savedDkgHome = process.env.DKG_HOME;
    const savedTimeout = process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS;
    const dkgHome = await mkdtemp(join(tmpdir(), 'dkg-stop-captured-policy-'));
    const simulation = simulatedExitWait(30_000);
    const logs: string[] = [];
    let shutdownRequests = 0;
    try {
      process.env.DKG_HOME = dkgHome;
      process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = '60000';
      await daemonRuntimeState.claim(process.pid, resolveShutdownPolicy(
        process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS,
      ));
      process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = '5000';
      const coordinator = createDaemonShutdownCoordinator({
        runtimeState: daemonRuntimeState,
        isRunning: () => true,
        kill: () => {},
        waitForExit: simulation.wait,
      });

      await expect(executeStopCommand({
        connectApi: async () => ({
          shutdown: async () => { shutdownRequests += 1; },
        }),
        coordinator,
        log: (message) => logs.push(message),
        error: (message) => logs.push(message),
      })).resolves.toBe(true);
      await expect(daemonRuntimeState.readPolicy(process.pid)).resolves.toBeNull();
    } finally {
      if (savedDkgHome === undefined) delete process.env.DKG_HOME;
      else process.env.DKG_HOME = savedDkgHome;
      if (savedTimeout === undefined) delete process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS;
      else process.env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = savedTimeout;
      await rm(dkgHome, { recursive: true, force: true });
    }

    expect(shutdownRequests).toBe(1);
    expect(simulation.elapsed()).toBe(30_000);
    expect(logs).toContain('Stopped.');
  });

  it('lets the update/rollback stop helper complete after the same 30s drain', async () => {
    const simulation = simulatedExitWait(30_000);
    const signals: NodeJS.Signals[] = [];
    const coordinator = createDaemonShutdownCoordinator({
      runtimeState: {
        readPid: async () => 42,
        resolveWaitTimeoutMs: async () => 61_000,
        release: async () => {},
      },
      stopRequest: { write: async () => {}, clear: async () => {} },
      isRunning: () => true,
      kill: (_pid, signal) => { signals.push(signal); },
      waitForExit: simulation.wait,
    });
    await expect(stopDaemonIfRunning({
      coordinator,
      log: () => {},
      error: () => {},
    })).resolves.toBe(true);

    expect(signals).toEqual(['SIGTERM']);
    expect(simulation.elapsed()).toBe(30_000);
  });

  it('reports the configured deadline when the shared stop helper never observes exit', async () => {
    const simulation = simulatedExitWait(null);
    const errors: string[] = [];
    const coordinator = createDaemonShutdownCoordinator({
      runtimeState: {
        readPid: async () => 42,
        resolveWaitTimeoutMs: async () => 1_250,
        release: async () => {},
      },
      stopRequest: { write: async () => {}, clear: async () => {} },
      isRunning: () => true,
      kill: () => {},
      waitForExit: simulation.wait,
    });
    await expect(stopDaemonIfRunning({
      coordinator,
      log: () => {},
      error: (message) => errors.push(message),
    })).resolves.toBe(false);

    expect(simulation.elapsed()).toBe(1_250);
    expect(errors).toEqual([
      'Daemon is still running after the configured shutdown deadline (1250ms).',
    ]);
  });

  it('fails dkg stop promptly on an auth rejection without entering completion wait', async () => {
    let waitCalls = 0;
    const coordinator = createDaemonShutdownCoordinator({
      runtimeState: {
        readPid: async () => 42,
        resolveWaitTimeoutMs: async () => 61_000,
        release: async () => {},
      },
      stopRequest: { write: async () => {}, clear: async () => {} },
      isRunning: () => true,
      kill: () => {},
      waitForExit: async () => { waitCalls += 1; return true; },
    });
    const unauthorized = Object.assign(new Error('Unauthorized'), { httpStatus: 401 });

    await expect(executeStopCommand({
      connectApi: async () => ({ shutdown: async () => { throw unauthorized; } }),
      coordinator,
      log: () => {},
      error: () => {},
    })).rejects.toBe(unauthorized);
    expect(waitCalls).toBe(0);
  });

  it('waits for a replacement worker that claims runtime state during the API request', async () => {
    let runtimePid = 42;
    const waitedPids: number[] = [];
    const errors: string[] = [];
    const coordinator = createDaemonShutdownCoordinator({
      runtimeState: {
        readPid: async () => runtimePid,
        resolveWaitTimeoutMs: async () => 1_250,
        release: async () => {},
      },
      stopRequest: { write: async () => {}, clear: async () => {} },
      isRunning: () => true,
      kill: () => {},
      waitForExit: async (pid) => {
        waitedPids.push(pid);
        return false;
      },
    });

    await expect(executeStopCommand({
      connectApi: async () => ({ shutdown: async () => { runtimePid = 43; } }),
      coordinator,
      log: () => {},
      error: (message) => errors.push(message),
    })).resolves.toBe(false);

    expect(waitedPids).toEqual([43]);
    expect(errors).toEqual([
      'Daemon is still running after the configured shutdown deadline (1250ms).',
    ]);
  });
});
