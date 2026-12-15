import * as os from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { DkgHomeFiles } from '../config.js';
import { defaultDockerRunner, type DockerRunner } from '../daemon/blazegraph-docker.js';
import {
  applyBlazegraphHeapMove,
  managedBlazegraphStore,
  planBlazegraphHeapMove,
  processIsAlive,
  takeBlazegraphHeapMoveLock,
  type BlazegraphHeapMoveDeps,
  type BlazegraphHeapMoveLock,
} from '../daemon/blazegraph-heap-move.js';

/** What the command reads and where it writes; tests pass their own. */
export interface BlazegraphHeapCommandIo {
  /** The node home whose config and pid file are read. */
  readonly home: string;
  readonly loadStore: () => Promise<unknown>;
  readonly runningNodePid: () => Promise<number | null>;
  /** Takes the lock that lets one `--apply` at a time move the named container. */
  readonly lockMove: (containerName: string) => Promise<BlazegraphHeapMoveLock>;
  readonly docker: DockerRunner;
  readonly fetch: typeof globalThis.fetch;
  readonly env: NodeJS.ProcessEnv;
  readonly totalMemoryBytes: () => number;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly readyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

/**
 * `dkg store blazegraph-heap [--apply]`: moves the Blazegraph container DKG
 * created onto a bounded heap that restarts it when Blazegraph runs out
 * (daemon/blazegraph-heap-move.ts). Without `--apply` it only shows what it
 * would do. Exits 0 when the container runs with the bounded heap, at the end
 * or already; 1 otherwise.
 */
export function registerBlazegraphHeapCommand(program: Command): void {
  const store = program.commands.find((command) => command.name() === 'store')
    ?? program.command('store').description('The node\'s triple store');
  store.command('blazegraph-heap')
    .description('Move the Blazegraph container that DKG created onto a bounded heap, so that it restarts when Blazegraph '
      + 'runs out of it. Shows what it would do unless --apply is given. DKG_BLAZEGRAPH_HEAP_MB sets the heap in MiB. '
      + 'Exits 0 when the container runs with a bounded heap')
    .option('--apply', 'Recreate the container on its journal volume; the node must be stopped')
    .action(async (options: { apply?: boolean }) => {
      process.exitCode = await runBlazegraphHeapCommand(options, blazegraphHeapCommandIo());
    });
}

export async function runBlazegraphHeapCommand(options: { apply?: boolean }, io: BlazegraphHeapCommandIo): Promise<number> {
  const store = await io.loadStore();
  const resolved = managedBlazegraphStore(store);
  if (!options.apply || 'refusal' in resolved) return await planAndMove(store, options, io);
  // One --apply at a time moves a container, from its plan to its end.
  let lock: BlazegraphHeapMoveLock;
  try {
    lock = await io.lockMove(resolved.containerName);
  } catch (error) {
    io.err(`Could not take the lock for moving "${resolved.containerName}" in ${io.home}: ${error instanceof Error ? error.message : String(error)}.`);
    io.err('Nothing was changed.');
    return 1;
  }
  if (!lock.taken) {
    const { holderPid, path } = lock;
    io.err(holderPid === undefined
      ? `Another "dkg store blazegraph-heap --apply" is moving "${resolved.containerName}". Run this again once it has finished.`
      : `Another "dkg store blazegraph-heap --apply" (PID ${holderPid}) is moving "${resolved.containerName}". `
        + `Run this again once it has finished. If PID ${holderPid} is some other program, remove ${path} first.`);
    io.err('Nothing was changed.');
    return 1;
  }
  try {
    return await planAndMove(store, options, io);
  } finally {
    // A lock left behind names this run, which has exited by then, so the next run takes it over.
    await lock.release().catch((error: unknown) => {
      io.err(`Could not remove the lock ${lock.path} (${error instanceof Error ? error.message : String(error)}); the next run takes it over.`);
    });
  }
}

async function planAndMove(store: unknown, options: { apply?: boolean }, io: BlazegraphHeapCommandIo): Promise<number> {
  const deps: BlazegraphHeapMoveDeps = {
    docker: io.docker,
    fetch: io.fetch,
    env: io.env,
    totalMemoryBytes: io.totalMemoryBytes,
    log: io.out,
    readyTimeoutMs: io.readyTimeoutMs ?? 300_000,
    pollIntervalMs: io.pollIntervalMs ?? 1000,
    runningNodePid: io.runningNodePid,
  };
  const plan = await planBlazegraphHeapMove(store, deps);
  if (plan.outcome === 'refused') {
    for (const line of plan.lines) io.err(line);
    io.err(`Nothing was changed. (Node home: ${io.home}. If the node runs as a service with DKG_HOME set, set the same DKG_HOME here.)`);
    return 1;
  }
  for (const line of plan.lines) io.out(line);
  if (plan.outcome === 'bounded') return 0;
  const pid = await io.runningNodePid();
  if (!options.apply) {
    io.out(pid === null
      ? 'Nothing was changed. To move it, run: dkg store blazegraph-heap --apply'
      : `Nothing was changed. The node is running (PID ${pid}): stop it, then run: dkg store blazegraph-heap --apply`);
    return 1;
  }
  if (pid !== null) {
    io.err(`The node is running (PID ${pid}). Stop it first ("dkg stop", or stop the service that runs it), then run this again. `
      + `If no node runs, remove the stale ${new DkgHomeFiles(io.home).pidPath}.`);
    io.err('Nothing was changed.');
    return 1;
  }
  const outcome = await applyBlazegraphHeapMove(plan.move, deps);
  if (outcome === 'moved') {
    io.out('Done. Start the node again ("dkg start", or start the service that runs it).');
    return 0;
  }
  if (outcome === 'restored') io.err('The container was not moved; the node can start on the old one as before.');
  if (outcome === 'failed') io.err('The container was not moved, and the old one could not be put back: see above before you start the node.');
  return 1;
}

/** The command's IO on this host: the node home's config and pid file, the docker CLI and the console. */
export function blazegraphHeapCommandIo(files = new DkgHomeFiles()): BlazegraphHeapCommandIo {
  return {
    home: files.home,
    loadStore: async () => (await files.loadConfig()).store,
    runningNodePid: async () => {
      const pid = await files.readPid();
      return pid !== null && Number.isInteger(pid) && pid > 0 && processIsAlive(pid) ? pid : null;
    },
    lockMove: (containerName) => takeBlazegraphHeapMoveLock(join(files.home, `${containerName}.heap-move.lock`)),
    docker: defaultDockerRunner(),
    fetch: globalThis.fetch,
    env: process.env,
    totalMemoryBytes: os.totalmem,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

