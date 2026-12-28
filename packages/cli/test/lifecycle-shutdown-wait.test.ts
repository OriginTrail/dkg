import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/api-client.js';
import { stopDaemonIfRunning } from '../src/cli-helpers.js';
import { executeStopCommand, registerLifecycleCommands } from '../src/commands/lifecycle.js';
import { isProcessRunning } from '../src/config.js';
import { startCheckpointStartupStatus } from '../src/daemon/public-checkpoint-status.js';
import {
  createDaemonShutdownCoordinator,
  daemonRuntimeState,
  daemonShutdownCoordinator,
  waitForDaemonExit,
} from '../src/daemon/shutdown-wait.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import { clearStopRequest, STOP_REQUEST_FILE, waitUntilStopRequestUsed, writeStopRequest } from '../src/daemon/stop-request.js';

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

/** A home whose `daemon.pid` names `pid`, by default this process: a daemon that is up. */
async function withDaemonHome(run: (home: string) => Promise<void>, pid: number = process.pid): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'dkg-stop-command-'));
  vi.stubEnv('DKG_HOME', home);
  vi.stubEnv('DKG_API_PORT', undefined);
  try {
    await writeFile(join(home, 'daemon.pid'), String(pid));
    await run(home);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  }
}

/** The port of a server that gives every request this answer, for as long as `run` takes. */
async function withApiAnswering(status: number, body: unknown, run: (port: string) => Promise<void>): Promise<void> {
  const server = createServer((_request, response) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    await run(String((server.address() as AddressInfo).port));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
}

async function unusedPort(): Promise<string> {
  let port = '';
  await withApiAnswering(200, {}, async (used) => { port = used; });
  return port;
}

describe('dkg stop while the API cannot take the request', () => {
  /** `dkg stop` with its real API client and files. A signal is only recorded, and `exits` is what the wait finds. */
  async function stopNode(home: string, { exits = true } = {}) {
    const signals: Array<[number, string]> = [];
    const messages: string[] = [];
    const outcome = await executeStopCommand({
      connectApi: () => ApiClient.connect(),
      coordinator: createDaemonShutdownCoordinator({
        runtimeState: daemonRuntimeState,
        stopRequest: { write: writeStopRequest, clear: clearStopRequest, waitUntilUsed: waitUntilStopRequestUsed },
        isRunning: isProcessRunning,
        kill: (pid, signal) => { signals.push([pid, signal]); },
        waitForExit: async () => exits,
      }),
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
    }).catch((error: Error) => error);
    const requested = await readFile(join(home, STOP_REQUEST_FILE), 'utf8').catch(() => null);
    return { outcome, signals, messages, requested };
  }

  it('leaves the worker a request, and no signal, while it has no API port yet', async () => {
    await withDaemonHome(async (home) => {
      const stopped = await stopNode(home);
      expect(stopped).toMatchObject({ outcome: true, signals: [], requested: String(process.pid) });
      expect(stopped.messages.at(-1)).toBe('Stopped.');
    });
  });

  it('leaves the worker a request while its public bootstrap answers in place of the API', async () => {
    const bootstrap = await startCheckpointStartupStatus(0);
    try {
      await withDaemonHome(async (home) => {
        await writeFile(join(home, 'api.port'), String(bootstrap.port));
        await expect(stopNode(home)).resolves.toMatchObject({ outcome: true, signals: [], requested: String(process.pid) });
      });
    } finally {
      await bootstrap.close();
    }
  });

  it('does nothing to a process that only has the pid a dead daemon left behind', async () => {
    await withDaemonHome(async (home) => {
      const stopped = await stopNode(home, { exits: false });
      expect(stopped).toMatchObject({ outcome: false, signals: [] });
      expect(stopped.messages.at(-1)).toMatch(/^Daemon is still running/);
    });
  });

  it.each([0, -1])('takes a daemon.pid of %i, which stands for a group of processes, as no daemon', async (pid) => {
    await withDaemonHome(async (home) => {
      const stopped = await stopNode(home);
      expect(stopped).toMatchObject({ outcome: expect.any(Error), signals: [], requested: null });
    }, pid);
  });

  it('leaves the node of this home alone when DKG_API_PORT names another one', async () => {
    const other = await startCheckpointStartupStatus(0);
    try {
      await withDaemonHome(async (home) => {
        vi.stubEnv('DKG_API_PORT', String(other.port));
        await expect(stopNode(home)).resolves.toMatchObject({ outcome: { httpStatus: 503 }, signals: [], requested: null });
        vi.stubEnv('DKG_API_PORT', await unusedPort());
        await expect(stopNode(home)).resolves.toMatchObject({ outcome: { message: 'fetch failed' }, signals: [], requested: null });
      });
    } finally {
      await other.close();
    }
  });

  it.each([
    ['a rejected token', 401, { error: 'Unauthorized' }],
    ['an overloaded API', 503, { error: 'Too many requests in flight' }],
  ])('leaves no request over %s', async (_label, status, body) => {
    await withApiAnswering(status, body, async (port) => {
      await withDaemonHome(async (home) => {
        await writeFile(join(home, 'api.port'), port);
        await expect(stopNode(home)).resolves
          .toMatchObject({ outcome: { httpStatus: status }, signals: [], requested: null });
      });
    });
  });

  it('leaves no request over an API port of this home that does not answer', async () => {
    await withDaemonHome(async (home) => {
      await writeFile(join(home, 'api.port'), await unusedPort());
      await expect(stopNode(home)).resolves
        .toMatchObject({ outcome: { message: 'fetch failed' }, signals: [], requested: null });
    });
  });

  it.each([
    ['exits 1 and says the node still runs after a timeout', { status: 'timed-out', pid: 42, timeoutMs: 1_250 }, [1],
      'Daemon is still running after the configured shutdown deadline (1250ms).'],
    ['exits 0 once the node stopped', { status: 'stopped', pid: 42 }, [], undefined],
  ] as const)('%s', async (_label, result, exitCodes, message) => {
    await withDaemonHome(async () => {
      vi.spyOn(daemonShutdownCoordinator, 'stopViaRequest').mockResolvedValue(result);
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
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed: async () => {} },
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
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed: async () => {} },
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
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed: async () => {} },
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
      stopRequest: { write: async () => {}, clear: async () => {}, waitUntilUsed: async () => {} },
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
