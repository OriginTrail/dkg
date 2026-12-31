import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HEALTHY_WORKER_UPTIME_MS,
  MAX_CRASH_RESTARTS,
  decideWorkerExit,
  describeWorkerExit,
  maybeStartSupervisorLivenessWatcher,
  runDaemonSupervisor,
  runForegroundSupervisor,
  runWorkerIteration,
} from '../src/cli-supervisor.js';
import { executeStopCommand } from '../src/commands/lifecycle.js';
import { stopDaemonIfRunning } from '../src/update/stop-daemon.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import {
  LIVENESS_CONSECUTIVE_FAILURES_TO_KILL,
  LIVENESS_PROBE_INTERVAL_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
  resolveLivenessShutdownGraceMs,
} from '../src/daemon/supervisor-liveness.js';

const execFileAsync = promisify(execFile);

const GIVING_UP = 'giving up after 5 crashes with no worker running 10 min between them: '
  + 'no new worker will start, and the node stays down until it is started again; the supervisor exits with code';

/** The line a supervisor logs for one worker's exit, from the decision it takes. */
function exitLine(
  code: number | null,
  crashes: number,
  options: { signal?: NodeJS.Signals; uptimeMs?: number; stopping?: boolean; pid?: number } = {},
): string {
  const decision = decideWorkerExit({ code, uptimeMs: options.uptimeMs ?? 1_000 }, crashes, { stopping: options.stopping });
  return describeWorkerExit({ pid: 'pid' in options ? options.pid : 7, code, signal: options.signal ?? null }, decision);
}

interface PlannedRun {
  /** How long the worker runs on the fake clock before it ends. */
  readonly upMs: number;
  readonly code?: number | null;
  readonly signal?: NodeJS.Signals;
  /** The worker cannot start: its spawn emits `error` instead of `exit`. */
  readonly spawnError?: true;
}

/**
 * Workers that run on a fake clock: each one ends as `plan` says once the clock
 * has moved on by its `upMs`, and a supervisor's sleep moves the clock too.
 */
function plannedWorkers(plan: readonly PlannedRun[]) {
  let clockMs = 0;
  let started = 0;
  const sleeps: number[] = [];
  return {
    now: () => clockMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clockMs += ms;
    },
    spawnWorker: () => {
      const run = plan[started];
      started += 1;
      if (run === undefined) throw new Error(`worker ${started} was not planned`);
      const child = Object.assign(new EventEmitter(), { pid: 100 + started, kill: () => true });
      setImmediate(() => {
        clockMs += run.upMs;
        if (run.spawnError) child.emit('error', new Error('spawn ENOENT'));
        else child.emit('exit', run.code ?? null, run.signal ?? null);
      });
      return child as unknown as ReturnType<typeof spawn>;
    },
    started: () => started,
    sleeps,
  };
}

class SupervisorExit extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

/** Run a supervisor over `plan` and resolve with the code its process would end with. */
type PlannedSupervisor = (workers: ReturnType<typeof plannedWorkers>) => Promise<number | undefined>;

const plannedSupervisors: ReadonlyArray<{ name: string; run: PlannedSupervisor }> = [
  {
    name: 'a detached supervisor',
    run: (workers) => runDaemonSupervisor({ now: workers.now, sleep: workers.sleep, spawnWorker: workers.spawnWorker }),
  },
  {
    name: 'a foreground supervisor',
    run: async (workers) => {
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new SupervisorExit(code);
      }) as typeof process.exit);
      try {
        await runForegroundSupervisor(process.env, {
          now: workers.now,
          sleep: workers.sleep,
          spawnWorker: workers.spawnWorker,
          clearApiPort: async () => {},
          startWorkerLiveness: async () => () => {},
        });
      } catch (error) {
        if (error instanceof SupervisorExit) return error.code;
        throw error;
      }
      throw new Error('the foreground supervisor returned without exiting');
    },
  },
];

/**
 * A home whose active release is `workerCode`, a stand-in for the worker, which
 * sees its own start count (first run: 1). Returns what the supervisor logged
 * about its workers. The environment is put back afterwards.
 */
async function withStandInWorker<T>(
  workerCode: string,
  run: (home: string, supervisorLines: () => Promise<string[]>) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'dkg-supervisor-worker-exit-'));
  const saved = { home: process.env.DKG_HOME, probe: process.env.DKG_SUPERVISOR_LIVENESS_PROBE };
  try {
    const slotEntry = join(home, 'releases', 'a', 'packages', 'cli', 'dist', 'cli.js');
    await mkdir(dirname(slotEntry), { recursive: true });
    await writeFile(join(home, 'config.json'), JSON.stringify({ nodeRole: 'core' }));
    await writeFile(slotEntry, [
      "const { existsSync, readFileSync, writeFileSync } = require('node:fs');",
      `const counter = ${JSON.stringify(join(home, 'starts'))};`,
      "const start = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;",
      'writeFileSync(counter, String(start));',
      workerCode,
    ].join('\n'));
    await symlink('a', join(home, 'releases', 'current'));
    process.env.DKG_HOME = home;
    process.env.DKG_SUPERVISOR_LIVENESS_PROBE = 'off';
    return await run(home, async () => (await readFile(join(home, 'daemon.log'), 'utf8'))
      .split('\n')
      .filter((line) => line.includes('[supervisor] worker'))
      .map((line) => line.replace(/^\S+ /u, '').replace(/worker \d+/u, 'worker N')));
  } finally {
    if (saved.home === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = saved.home;
    if (saved.probe === undefined) delete process.env.DKG_SUPERVISOR_LIVENESS_PROBE;
    else process.env.DKG_SUPERVISOR_LIVENESS_PROBE = saved.probe;
    await rm(home, { recursive: true, force: true });
  }
}

describe('a supervisor says how its worker ended', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('names the exit code or signal, and what happens next', () => {
    expect(exitLine(null, 0, { signal: 'SIGKILL' }))
      .toBe('[supervisor] worker 7 ended with signal SIGKILL; crash 1 of 5, starting a new worker');
    expect(exitLine(3, 3))
      .toBe('[supervisor] worker 7 ended with exit code 3; crash 4 of 5, starting a new worker');
    expect(exitLine(3, 4))
      .toBe(`[supervisor] worker 7 ended with exit code 3; ${GIVING_UP} 3`);
    expect(exitLine(null, 4, { signal: 'SIGTRAP' }))
      .toBe(`[supervisor] worker 7 ended with signal SIGTRAP; ${GIVING_UP} 1`);
    expect(exitLine(75, 4))
      .toBe('[supervisor] worker 7 ended with exit code 75; restart requested, starting a new worker');
    expect(exitLine(0, 4))
      .toBe('[supervisor] worker 7 ended with exit code 0; clean stop, the supervisor stops too');
    expect(exitLine(1, 0, { stopping: true, pid: undefined }))
      .toBe('[supervisor] worker unknown ended with exit code 1; the supervisor was asked to stop');
  });

  it('says when a healthy run made the crashes before it stop counting', () => {
    expect(exitLine(3, 4, { uptimeMs: HEALTHY_WORKER_UPTIME_MS }))
      .toBe('[supervisor] worker 7 ended with exit code 3; crash 1 of 5 (it ran 10 min or more, so the 4 crashes before it no longer count), starting a new worker');
    expect(exitLine(null, 1, { signal: 'SIGTRAP', uptimeMs: 3 * 3_600_000 }))
      .toBe('[supervisor] worker 7 ended with signal SIGTRAP; crash 1 of 5 (it ran 10 min or more, so the crash before it no longer counts), starting a new worker');
    expect(exitLine(3, 0, { uptimeMs: HEALTHY_WORKER_UPTIME_MS }))
      .toBe('[supervisor] worker 7 ended with exit code 3; crash 1 of 5, starting a new worker');
  });

  it('marks a forced exit, whichever the worker meant to do', () => {
    expect(exitLine(175, 0))
      .toBe('[supervisor] worker 7 ended with exit code 175 (forced: its shutdown did not finish); restart requested, starting a new worker');
    expect(exitLine(100, 0))
      .toBe('[supervisor] worker 7 ended with exit code 100 (forced: its shutdown did not finish); clean stop, the supervisor stops too');
  });

  it('decides what follows an exit: only crashes close together count, and giving up is a failure', () => {
    const quick = HEALTHY_WORKER_UPTIME_MS - 1;
    expect(MAX_CRASH_RESTARTS).toBe(5);
    expect(decideWorkerExit({ code: 3, uptimeMs: quick }, 3))
      .toEqual({ reason: 'crashed', next: 'restart', crashes: 4, delayMs: 1_000, forgiven: 0 });
    expect(decideWorkerExit({ code: 3, uptimeMs: quick }, 4))
      .toEqual({ reason: 'gave-up', next: 'stop', exitCode: 3, crashes: 5 });
    expect(decideWorkerExit({ code: null, uptimeMs: 0 }, 4))
      .toEqual({ reason: 'gave-up', next: 'stop', exitCode: 1, crashes: 5 });
    expect(decideWorkerExit({ code: 3, uptimeMs: HEALTHY_WORKER_UPTIME_MS }, 4))
      .toEqual({ reason: 'crashed', next: 'restart', crashes: 1, delayMs: 1_000, forgiven: 4 });
    expect(decideWorkerExit({ code: 175, uptimeMs: 0 }, 4))
      .toEqual({ reason: 'restart-requested', next: 'restart', crashes: 0, delayMs: 250 });
    expect(decideWorkerExit({ code: 100, uptimeMs: 0 }, 4))
      .toEqual({ reason: 'clean-stop', next: 'stop', exitCode: 0 });
    expect(decideWorkerExit({ code: null, uptimeMs: 0 }, 4, { stopping: true }))
      .toEqual({ reason: 'asked-to-stop', next: 'stop', exitCode: 0 });
    expect(decideWorkerExit({ code: 3, uptimeMs: 0 }, 4, { stopping: true }))
      .toEqual({ reason: 'asked-to-stop', next: 'stop', exitCode: 3 });
  });

  it('a healthy run is longer than the liveness watchdog takes to kill a worker, also one that is shutting down', () => {
    const watchdogKillMs = LIVENESS_CONSECUTIVE_FAILURES_TO_KILL * LIVENESS_PROBE_INTERVAL_MS + LIVENESS_PROBE_TIMEOUT_MS;
    expect(HEALTHY_WORKER_UPTIME_MS).toBeGreaterThan(watchdogKillMs);
    expect(HEALTHY_WORKER_UPTIME_MS).toBeGreaterThan(
      resolveLivenessShutdownGraceMs(resolveShutdownPolicy(undefined).hardTimeoutMs) + watchdogKillMs,
    );
  });

  describe.each(plannedSupervisors)('$name, on a fake clock', ({ run }) => {
    it('keeps restarting workers that crash after a healthy run, however many', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const workers = plannedWorkers([
        ...Array.from({ length: 7 }, () => ({ upMs: HEALTHY_WORKER_UPTIME_MS, signal: 'SIGTRAP' as const })),
        { upMs: 1_000, code: 0 },
      ]);
      await withStandInWorker('', async (_home, supervisorLines) => {
        await expect(run(workers)).resolves.toBe(0);
        expect(workers.started()).toBe(8);
        expect(workers.sleeps).toEqual(Array.from({ length: 7 }, () => 1_000));
        const lines = await supervisorLines();
        expect(lines).toEqual([
          '[supervisor] worker N ended with signal SIGTRAP; crash 1 of 5, starting a new worker',
          ...Array.from({ length: 6 }, () => '[supervisor] worker N ended with signal SIGTRAP; crash 1 of 5 (it ran 10 min or more, so the crash before it no longer counts), starting a new worker'),
          '[supervisor] worker N ended with exit code 0; clean stop, the supervisor stops too',
        ]);
      });
    });

    it('counts quick crashes again after a healthy run, and gives up after 5 quick ones with a non-zero exit', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const quick = { upMs: HEALTHY_WORKER_UPTIME_MS - 1, code: 3 };
      const workers = plannedWorkers([quick, quick, quick, quick, { upMs: HEALTHY_WORKER_UPTIME_MS, code: 3 }, quick, quick, quick, quick]);
      await withStandInWorker('', async (_home, supervisorLines) => {
        await expect(run(workers)).resolves.toBe(3);
        expect(workers.started()).toBe(9);
        expect(await supervisorLines()).toEqual([
          ...[1, 2, 3, 4].map((crash) => `[supervisor] worker N ended with exit code 3; crash ${crash} of 5, starting a new worker`),
          '[supervisor] worker N ended with exit code 3; crash 1 of 5 (it ran 10 min or more, so the 4 crashes before it no longer count), starting a new worker',
          ...[2, 3, 4].map((crash) => `[supervisor] worker N ended with exit code 3; crash ${crash} of 5, starting a new worker`),
          `[supervisor] worker N ended with exit code 3; ${GIVING_UP} 3`,
        ]);
      });
    });

    it('gives up with exit code 1 after 5 quick crashes by signal', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const workers = plannedWorkers(Array.from({ length: 5 }, () => ({ upMs: 60_000, signal: 'SIGKILL' as const })));
      await withStandInWorker('', async (_home, supervisorLines) => {
        await expect(run(workers)).resolves.toBe(1);
        expect(workers.started()).toBe(5);
        expect((await supervisorLines()).at(-1)).toBe(`[supervisor] worker N ended with signal SIGKILL; ${GIVING_UP} 1`);
      });
    });

    it('starts no new worker once its worker was asked to stop, and ends with code 0 however the worker ended', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (const [code, how] of [[1, 'exit code 1'], [75, 'exit code 75'], [null, 'signal SIGKILL']] as const) {
        const workers = plannedWorkers([{ upMs: 1_000, code, signal: code === null ? 'SIGKILL' : undefined }]);
        await withStandInWorker('', async (home, supervisorLines) => {
          const spawnWorker = () => {
            const child = workers.spawnWorker();
            writeFileSync(join(home, 'stop-request'), String(child.pid));
            return child;
          };
          await expect(run({ ...workers, spawnWorker })).resolves.toBe(0);
          expect(await supervisorLines())
            .toEqual([`[supervisor] worker N ended with ${how}; the node was asked to stop, the supervisor stops too`]);
          expect(existsSync(join(home, 'stop-request'))).toBe(false);
        });
      }
    });

    it('restarts a crashed worker when the stop request is an old one or names another process', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const workers = plannedWorkers([{ upMs: 1_000, code: 3 }, { upMs: 1_000, code: 3 }, { upMs: 1_000, code: 0 }]);
      await withStandInWorker('', async (home, supervisorLines) => {
        // Left by a stop whose supervisor was gone too; in a container the next worker can get the same pid.
        await writeFile(join(home, 'stop-request'), '101');
        const spawnWorker = () => {
          const child = workers.spawnWorker();
          if (child.pid === 102) writeFileSync(join(home, 'stop-request'), '7');
          return child;
        };
        await expect(run({ ...workers, spawnWorker })).resolves.toBe(0);
        expect(await supervisorLines()).toEqual([
          '[supervisor] worker N ended with exit code 3; crash 1 of 5, starting a new worker',
          '[supervisor] worker N ended with exit code 3; crash 2 of 5, starting a new worker',
          '[supervisor] worker N ended with exit code 0; clean stop, the supervisor stops too',
        ]);
      });
    });

    it('counts a worker that cannot start as a crash with exit code 1', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const workers = plannedWorkers([{ upMs: 0, spawnError: true }, { upMs: 1_000, code: 0 }]);
      await withStandInWorker('', async (_home, supervisorLines) => {
        await expect(run(workers)).resolves.toBe(0);
        expect(await supervisorLines()).toEqual([
          '[supervisor] worker N ended with exit code 1; crash 1 of 5, starting a new worker',
          '[supervisor] worker N ended with exit code 0; clean stop, the supervisor stops too',
        ]);
      });
    });
  });

  it('a detached supervisor logs each worker that ended, in order, and keeps its restart policy', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withStandInWorker(
      [
        "if (start === 1) process.kill(process.pid, 'SIGKILL');",
        'else if (start === 2) process.exit(3);',
        'else if (start === 3) process.exit(75);',
        'else process.exit(0);',
      ].join('\n'),
      async (home, supervisorLines) => {
        await expect(runDaemonSupervisor()).resolves.toBe(0);
        expect(await readFile(join(home, 'starts'), 'utf8')).toBe('4');
        expect(await supervisorLines()).toEqual([
          '[supervisor] worker N ended with signal SIGKILL; crash 1 of 5, starting a new worker',
          '[supervisor] worker N ended with exit code 3; crash 2 of 5, starting a new worker',
          '[supervisor] worker N ended with exit code 75; restart requested, starting a new worker',
          '[supervisor] worker N ended with exit code 0; clean stop, the supervisor stops too',
        ]);
      },
    );
  }, 30_000);

  it('a detached supervisor says so when it gives up after 5 quick crashes, and ends with a non-zero code', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withStandInWorker('process.exit(1);', async (home, supervisorLines) => {
      await expect(runDaemonSupervisor()).resolves.toBe(1);
      expect(await readFile(join(home, 'starts'), 'utf8')).toBe('5');
      const lines = await supervisorLines();
      expect(lines).toHaveLength(5);
      expect(lines[3]).toBe('[supervisor] worker N ended with exit code 1; crash 4 of 5, starting a new worker');
      expect(lines[4]).toBe(`[supervisor] worker N ended with exit code 1; ${GIVING_UP} 1`);
    });
  }, 30_000);

  /**
   * A supervisor with a stand-in worker that, like the daemon, claims its pid
   * long before it has an API port to publish. Both have ended when this
   * returns, whatever `run` did: nothing may write to a home that is gone.
   */
  const withStartingWorker = (
    reacts: string,
    run: (home: string, supervisor: Promise<number>, supervisorLines: () => Promise<string[]>) => Promise<void>,
  ) => withStandInWorker(
    [
      // Only a supervisor that did not stop starts a second worker.
      'if (start > 1) process.exit(0);',
      "const { join } = require('node:path');",
      'const home = process.env.DKG_HOME;',
      "const says = (file, text) => existsSync(join(home, file)) && readFileSync(join(home, file), 'utf8') === text;",
      "setInterval(() => { if (says('test-over', '')) process.exit(0); }, 50);",
      'setTimeout(() => process.exit(0), 25_000);',
      reacts,
      // Last: a command can stop the worker as soon as it has this.
      "writeFileSync(join(home, 'daemon.pid'), String(process.pid));",
    ].join('\n'),
    async (home, supervisorLines) => {
      const supervisor = runDaemonSupervisor();
      try {
        await vi.waitFor(async () => expect(await readFile(join(home, 'daemon.pid'), 'utf8')).toMatch(/^\d+$/), 10_000);
        await run(home, supervisor, supervisorLines);
      } finally {
        await writeFile(join(home, 'test-over'), '');
        await supervisor;
      }
    },
  );

  it.each([
    {
      command: 'dkg stop, as the worker is about to restart', stop: () => executeStopCommand(), ending: 'exit code 75',
      reacts: "setInterval(() => { if (says('stop-request', String(process.pid))) process.exit(75); }, 50);",
    },
    {
      // Windows ends a signalled process at once, with exit code 1.
      command: 'the stop of dkg update', stop: () => stopDaemonIfRunning(), ending: 'exit code 1',
      reacts: "process.on('SIGTERM', () => process.exit(1));",
    },
  ])('$command ends a starting worker and its supervisor for good', async ({ stop, ending, reacts }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('DKG_API_PORT', undefined);
    await withStartingWorker(reacts, async (home, supervisor, supervisorLines) => {
      await expect(stop()).resolves.toBe(true);
      expect(logged).toHaveBeenLastCalledWith('Stopped.');
      // Used up by now, so the supervisor of a `dkg start` that comes next cannot drop it unread.
      expect(existsSync(join(home, 'stop-request'))).toBe(false);
      await expect(supervisor).resolves.toBe(0);
      expect(await readFile(join(home, 'starts'), 'utf8')).toBe('1');
      expect(await supervisorLines())
        .toEqual([`[supervisor] worker N ended with ${ending}; the node was asked to stop, the supervisor stops too`]);
    });
  }, 30_000);

  it('starts no new worker when the one that was asked to stop ends only after dkg stop gave up waiting', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('DKG_API_PORT', undefined);
    const lateExit = "setInterval(() => { if (says('late', '')) process.exit(75); }, 50);";
    await withStartingWorker(lateExit, async (home, supervisor, supervisorLines) => {
      const pid = Number(await readFile(join(home, 'daemon.pid'), 'utf8'));
      await writeFile(join(home, 'shutdown-policy.json'), JSON.stringify({ version: 1, pid, hardTimeoutMs: 5_000 }));

      await expect(executeStopCommand()).resolves.toBe(false);
      expect(failed).toHaveBeenLastCalledWith('Daemon is still running after the configured shutdown deadline (6000ms).');
      await writeFile(join(home, 'late'), '');
      await expect(supervisor).resolves.toBe(0);
      expect(await readFile(join(home, 'starts'), 'utf8')).toBe('1');
      expect(await supervisorLines())
        .toEqual(['[supervisor] worker N ended with exit code 75; the node was asked to stop, the supervisor stops too']);
    });
  }, 30_000);

  it('a log that cannot be written does not stop the supervisor', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withStandInWorker('process.exit(start === 1 ? 75 : 0);', async (home) => {
      await mkdir(join(home, 'daemon.log'));
      await expect(runDaemonSupervisor()).resolves.toBe(0);
      expect(await readFile(join(home, 'starts'), 'utf8')).toBe('2');
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('ended with exit code 0'));
    });
  }, 30_000);

  it('a foreground supervisor logs it too, before it exits', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new SupervisorExit(code);
    }) as typeof process.exit);
    await withStandInWorker('process.exit(start === 1 ? 3 : 0);', async (_home, supervisorLines) => {
      await expect(runForegroundSupervisor(process.env)).rejects.toMatchObject({ code: 0 });
      expect(await supervisorLines()).toEqual([
        '[supervisor] worker N ended with exit code 3; crash 1 of 5, starting a new worker',
        '[supervisor] worker N ended with exit code 0; clean stop, the supervisor stops too',
      ]);
    });
  }, 30_000);

  it('a foreground worker iteration reports its pid and signal, and a worker that cannot start as exit code 1', async () => {
    await withStandInWorker("process.kill(process.pid, 'SIGKILL');", async () => {
      const killed = await runWorkerIteration({ childEnv: process.env, livenessConfig: { enabled: false, shutdownGraceMs: 0 } });
      expect(killed).toMatchObject({ rawExitCode: null, signal: 'SIGKILL', forced: false, originalExitCode: null });
      expect(killed.pid).toEqual(expect.any(Number));
    });
    await expect(runWorkerIteration({
      childEnv: process.env,
      livenessConfig: { enabled: false, shutdownGraceMs: 0 },
      dependencies: {
        clearApiPort: async () => {},
        spawnWorker: () => spawn('/nonexistent/dkg-worker', [], { stdio: 'ignore' }),
      },
    })).resolves.toMatchObject({ rawExitCode: 1, signal: null, originalExitCode: 1 });
  }, 30_000);
});

describe('foreground supervisor restart command', () => {
  it('exercises the default port, host, and shutdown probes against the selected home', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-supervisor-default-probes-'));
    const savedDkgHome = process.env.DKG_HOME;
    const savedApiPort = process.env.DKG_API_PORT;
    let captured: Parameters<Parameters<typeof maybeStartSupervisorLivenessWatcher>[2]['startWatcher']>[0]
      | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    try {
      process.env.DKG_HOME = root;
      delete process.env.DKG_API_PORT;
      await writeFile(join(root, 'api.port'), '7878\n');
      await writeFile(join(root, 'config.json'), JSON.stringify({ apiHost: '0.0.0.0' }));
      const stop = await maybeStartSupervisorLivenessWatcher(
        { kill: () => true },
        { enabled: true, shutdownGraceMs: 6_000 },
        {
          startWatcher: (options) => {
            captured = options;
            markStarted();
            return { stop: () => undefined };
          },
        },
      );
      await started;
      expect(captured).toMatchObject({ port: 7878, host: '127.0.0.1', shutdownGraceMs: 6_000 });
      expect(captured!.isShuttingDown()).toBe(false);
      await rm(join(root, 'api.port'));
      expect(captured!.isShuttingDown()).toBe(true);
      stop();
    } finally {
      if (savedDkgHome === undefined) delete process.env.DKG_HOME;
      else process.env.DKG_HOME = savedDkgHome;
      if (savedApiPort === undefined) delete process.env.DKG_API_PORT;
      else process.env.DKG_API_PORT = savedApiPort;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('polls for a late port and wires failure and forced-kill reporting', async () => {
    let reads = 0;
    let killCalls = 0;
    const warnings: string[] = [];
    let captured: Parameters<Parameters<typeof maybeStartSupervisorLivenessWatcher>[2]['startWatcher']>[0]
      | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const stop = await maybeStartSupervisorLivenessWatcher(
      {
        kill: () => {
          killCalls += 1;
          if (killCalls === 2) throw new Error('already exited');
          return true;
        },
      },
      { enabled: true, shutdownGraceMs: 6_000 },
      {
        readPort: async () => (++reads === 1 ? null : 7878),
        loadApiHost: async () => undefined,
        apiPortExists: () => true,
        startWatcher: (options) => {
          captured = options;
          markStarted();
          return { stop: () => undefined };
        },
        wait: async () => undefined,
        warn: (message) => warnings.push(message),
      },
    );
    await started;
    const observation = {
      generation: 'test-generation',
      probe: { outcome: 'deadline' as const, elapsedMs: 5000, connected: true, headersReceived: false },
      consecutiveFailures: 5,
      shutdownGrace: { state: 'not_observed' as const, elapsedMs: 0, budgetMs: 6000 },
    };
    const summary = { generation: observation.generation, threshold: 5, recent: [observation] };
    captured!.onObservation?.(observation);
    captured!.onUnresponsive(summary);
    captured!.onUnresponsive(summary);
    expect(reads).toBe(2);
    expect(killCalls).toBe(1);
    expect(warnings).toEqual([
      `[supervisor] liveness probe ${JSON.stringify(observation)}`,
      `[supervisor] liveness restart ${JSON.stringify(summary)}`,
    ]);
    stop();
  });

  it('runs the daemon supervisor loop around a cleanly exiting selected-slot worker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-daemon-supervisor-loop-'));
    const savedDkgHome = process.env.DKG_HOME;
    const savedProbe = process.env.DKG_SUPERVISOR_LIVENESS_PROBE;
    try {
      const releasesDir = join(root, 'releases');
      const slotEntry = join(releasesDir, 'a', 'packages', 'cli', 'dist', 'cli.js');
      await mkdir(dirname(slotEntry), { recursive: true });
      await writeFile(join(root, 'config.json'), JSON.stringify({ nodeRole: 'core' }));
      await writeFile(slotEntry, 'process.exit(0);\n');
      await symlink('a', join(releasesDir, 'current'));
      process.env.DKG_HOME = root;
      process.env.DKG_SUPERVISOR_LIVENESS_PROBE = 'off';

      await expect(runDaemonSupervisor()).resolves.toBe(0);
    } finally {
      if (savedDkgHome === undefined) delete process.env.DKG_HOME;
      else process.env.DKG_HOME = savedDkgHome;
      if (savedProbe === undefined) delete process.env.DKG_SUPERVISOR_LIVENESS_PROBE;
      else process.env.DKG_SUPERVISOR_LIVENESS_PROBE = savedProbe;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('hands the 300s worker shutdown policy to the real watcher constructor as 306s', async () => {
    let observedGraceMs: number | undefined;
    let stopCalls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const shutdownGraceMs = resolveLivenessShutdownGraceMs(
      resolveShutdownPolicy('300000').hardTimeoutMs,
    );
    const stop = await maybeStartSupervisorLivenessWatcher(
      { kill: () => true },
      { enabled: true, shutdownGraceMs },
      {
        readPort: async () => 7878,
        loadApiHost: async () => '127.0.0.1',
        apiPortExists: () => true,
        startWatcher: (options) => {
          observedGraceMs = options.shutdownGraceMs;
          markStarted();
          return { stop: () => { stopCalls += 1; } };
        },
        wait: async () => {},
        warn: () => {},
      },
    );

    await started;
    expect(observedGraceMs).toBe(306_000);
    stop();
    expect(stopCalls).toBe(1);
  });

  it('passes the startup-captured shutdown policy to the real watcher boundary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-foreground-shutdown-policy-'));
    const savedDkgHome = process.env.DKG_HOME;
    const observedGrace: number[] = [];
    const warnings: string[] = [];
    try {
      const dkgHome = join(root, 'home');
      const slotEntry = join(
        dkgHome,
        'releases',
        'a',
        'packages',
        'cli',
        'dist',
        'cli.js',
      );
      await mkdir(dirname(slotEntry), { recursive: true });
      await writeFile(join(dkgHome, 'config.json'), JSON.stringify({ nodeRole: 'core' }));
      await writeFile(slotEntry, 'process.exit(0);\n');
      await symlink('a', join(dkgHome, 'releases', 'current'));
      process.env.DKG_HOME = dkgHome;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DKG_HOME: dkgHome,
        DKG_SHUTDOWN_HARD_TIMEOUT_MS: '60000',
      };

      await expect(runWorkerIteration({
        childEnv: env,
        dependencies: {
          clearApiPort: async () => { throw new Error('stale port cleanup failed'); },
          startWorkerLiveness: async (_child, config) => {
            observedGrace.push(config.shutdownGraceMs);
            env.DKG_SHUTDOWN_HARD_TIMEOUT_MS = '5000';
            return () => undefined;
          },
          warn: (message) => warnings.push(message),
        },
      })).resolves.toMatchObject({ originalExitCode: 0 });
      expect(observedGrace).toEqual([66_000]);
      expect(warnings).toEqual([
        '[supervisor] could not clear stale api.port before foreground spawn: stale port cleanup failed',
      ]);
    } finally {
      if (savedDkgHome === undefined) delete process.env.DKG_HOME;
      else process.env.DKG_HOME = savedDkgHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects an invalid shutdown budget at `dkg start` before detached startup polling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-start-shutdown-policy-'));
    try {
      await writeFile(join(root, 'config.json'), '{}');
      const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
      const startedAt = Date.now();
      let failure: unknown;
      try {
        await execFileAsync(process.execPath, [cliPath, 'start'], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: {
            ...process.env,
            DKG_HOME: root,
            DKG_NO_BLUE_GREEN: '1',
            DKG_SHUTDOWN_HARD_TIMEOUT_MS: 'invalid',
          },
          timeout: 20_000,
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error & { code?: number }).code).not.toBe(0);
      expect((failure as Error & { stderr?: string }).stderr).toMatch(
        /DKG_SHUTDOWN_HARD_TIMEOUT_MS must be an integer/u,
      );
      expect(Date.now() - startedAt).toBeLessThan(20_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('spawns the active entrypoint with Node exec argv and the foreground worker argument', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dkg-foreground-command-'));
    try {
      const dkgHome = join(root, 'home');
      const releasesDir = join(dkgHome, 'releases');
      const slotEntry = join(releasesDir, 'a', 'packages', 'cli', 'dist', 'cli.js');
      const capturePath = join(root, 'spawn.json');
      const harnessPath = join(root, 'run-supervisor.mjs');

      await mkdir(dirname(slotEntry), { recursive: true });
      await writeFile(join(dkgHome, 'config.json'), JSON.stringify({ nodeRole: 'core' }));
      await writeFile(
        slotEntry,
        [
          "const { writeFileSync } = require('node:fs');",
          'writeFileSync(process.env.FOREGROUND_CAPTURE, JSON.stringify({',
          '  execPath: process.execPath,',
          '  execArgv: process.execArgv,',
          '  argv: process.argv,',
          '}));',
        ].join('\n'),
      );
      await symlink('a', join(releasesDir, 'current'));

      const supervisorUrl = new URL('../src/cli-supervisor.ts', import.meta.url).href;
      await writeFile(
        harnessPath,
        `import { runForegroundSupervisor } from ${JSON.stringify(supervisorUrl)};\n` +
          'await runForegroundSupervisor(process.env);\n',
      );

      const env = { ...process.env };
      delete env.DKG_NO_BLUE_GREEN;
      env.DKG_HOME = dkgHome;
      env.DKG_SUPERVISOR_LIVENESS_PROBE = 'off';
      env.FOREGROUND_CAPTURE = capturePath;

      await execFileAsync(
        process.execPath,
        ['--import', 'tsx', harnessPath],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env,
          timeout: 20_000,
        },
      );

      const captured = JSON.parse(await readFile(capturePath, 'utf-8')) as {
        execPath: string;
        execArgv: string[];
        argv: string[];
      };
      expect(captured.execPath).toBe(process.execPath);
      expect(captured.execArgv).toEqual(['--import', 'tsx']);
      expect(captured.argv.slice(1)).toEqual([
        join(releasesDir, 'current', 'packages', 'cli', 'dist', 'cli.js'),
        'daemon-foreground-worker',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
