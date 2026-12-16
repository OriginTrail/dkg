/**
 * `dkg store blazegraph-heap` (commands/blazegraph-heap.ts): what it prints
 * and its exit code for a dry run, an applied move, a refusal, a running node
 * and three --apply runs at once; and the Docker runner it uses, which must
 * report a command it killed as failed.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import {
  blazegraphHeapCommandIo,
  processIsAlive,
  registerBlazegraphHeapCommand,
  runBlazegraphHeapCommand,
  type BlazegraphHeapCommandIo,
} from '../src/commands/blazegraph-heap.js';
import { DkgHomeFiles } from '../src/config.js';
import { defaultDockerRunner } from '../src/daemon/blazegraph-docker.js';
import { blazegraphHeapMoveBackupName } from '../src/daemon/blazegraph-heap-move.js';
import { FakeDocker, legacyContainer, renamesAtOnce } from './_helpers/fake-blazegraph-docker.js';

const NAME = 'dkg-blazegraph-node-one';
const STORE = { backend: 'blazegraph', options: { url: 'http://127.0.0.1:9999/bigdata/namespace/node-one/sparql', managedByDkg: true } };

function io(docker: FakeDocker, overrides: Partial<BlazegraphHeapCommandIo> = {}): BlazegraphHeapCommandIo & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    home: '/srv/dkg-home',
    loadStore: async () => STORE,
    runningNodePid: async () => null,
    docker,
    fetch: docker.fetch,
    env: {},
    totalMemoryBytes: () => 8 * 2 ** 30,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    readyTimeoutMs: 50,
    pollIntervalMs: 1,
    stdout,
    stderr,
    ...overrides,
  };
}

describe('dkg store blazegraph-heap', () => {
  it('is registered under dkg store, beside a store command that is already there', () => {
    const program = new Command();
    program.command('store').command('read-graphs');
    registerBlazegraphHeapCommand(program);
    const store = program.commands.filter((command) => command.name() === 'store');
    expect(store).toHaveLength(1);
    const command = store[0].commands.find((child) => child.name() === 'blazegraph-heap');
    expect(command?.options.map((option) => option.long)).toEqual(['--apply']);
    const alone = new Command();
    registerBlazegraphHeapCommand(alone);
    expect(alone.commands.map((child) => child.name())).toEqual(['store']);
  });

  it('shows the plan without --apply, changes nothing, and exits 1', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, 9999));
    const out = io(docker);
    expect(await runBlazegraphHeapCommand({}, out)).toBe(1);
    expect(out.stdout[0]).toBe(`Blazegraph container "${NAME}" (namespace "node-one", http://127.0.0.1:9999):`);
    expect(out.stdout.at(-1)).toBe('Nothing was changed. To move it, run: dkg store blazegraph-heap --apply');
    expect(out.stderr).toEqual([]);
    expect(docker.changes).toEqual([]);
    const running = io(docker, { runningNodePid: async () => 77 });
    expect(await runBlazegraphHeapCommand({}, running)).toBe(1);
    expect(running.stdout.at(-1)).toBe('Nothing was changed. The node is running (PID 77): stop it, then run: dkg store blazegraph-heap --apply');
  });

  it('refuses --apply while the node runs', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, 9999));
    const out = io(docker, { runningNodePid: async () => 77 });
    expect(await runBlazegraphHeapCommand({ apply: true }, out)).toBe(1);
    expect(out.stderr).toEqual([
      'The node is running (PID 77). Stop it first ("dkg stop", or stop the service that runs it), then run this again. '
        + 'If no node runs, remove the stale /srv/dkg-home/daemon.pid.',
      'Nothing was changed.',
    ]);
    expect(docker.changes).toEqual([]);
  });

  it('moves the container with --apply and exits 0, then finds nothing to do', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, 9999));
    const out = io(docker);
    expect(await runBlazegraphHeapCommand({ apply: true }, out)).toBe(0);
    expect(out.stdout.at(-1)).toBe('Done. Start the node again ("dkg start", or start the service that runs it).');
    expect(docker.containers.map((container) => container.name)).toEqual([NAME]);
    const again = io(docker);
    expect(await runBlazegraphHeapCommand({ apply: true }, again)).toBe(0);
    expect(again.stdout[0]).toContain('already runs with a 3277 MiB heap');
  });

  it('exits 1 and says so when the old container was put back, or could not be', async () => {
    const restoredDocker = new FakeDocker(legacyContainer(NAME, 9999));
    restoredDocker.newContainerStatements = 5;
    const restored = io(restoredDocker);
    expect(await runBlazegraphHeapCommand({ apply: true }, restored)).toBe(1);
    expect(restored.stderr).toEqual(['The container was not moved; the node can start on the old one as before.']);
    const failedDocker = new FakeDocker(legacyContainer(NAME, 9999));
    failedDocker.newContainerStatements = 5;
    failedDocker.fail((args) => (args[0] === 'rename' && args[2] === NAME ? { stdout: '', stderr: 'no', exitCode: 1 } : undefined));
    const failed = io(failedDocker);
    expect(await runBlazegraphHeapCommand({ apply: true }, failed)).toBe(1);
    expect(failed.stderr).toEqual([
      'The container was not moved, and the old one could not be put back: see above before you start the node.',
    ]);
    // It runs again, under the other name, which it gets back last.
    expect(failedDocker.find(blazegraphHeapMoveBackupName(NAME))?.running).toBe(true);
  });

  it('exits 1 when the move stops before it changes anything', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, 9999));
    let checks = 0;
    // The node is stopped when the command checks, and runs when the move checks again.
    const out = io(docker, { runningNodePid: async () => (++checks > 1 ? 88 : null) });
    expect(await runBlazegraphHeapCommand({ apply: true }, out)).toBe(1);
    expect(out.stdout.at(-1)).toBe('Nothing was changed: the node is running (PID 88); stop it first.');
    expect(docker.changes).toEqual([]);
  });

  it('moves the container once when three --apply runs start together, and the other two change nothing', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, 9999));
    const shared = renamesAtOnce(docker, 3, blazegraphHeapMoveBackupName(NAME));
    const runs = [1, 2, 3].map(() => io(docker, { docker: shared }));
    const codes = await Promise.all(runs.map((run) => runBlazegraphHeapCommand({ apply: true }, run)));
    expect([...codes].sort()).toEqual([0, 1, 1]);
    for (const other of runs.filter((_, index) => codes[index] === 1)) {
      expect(other.stdout.at(-1)).toBe('Nothing was changed: docker rename exited 1: Error response from daemon: Renaming a container with the same '
        + `name as its current name. Another "dkg store blazegraph-heap --apply" may be moving "${NAME}"; run "dkg store blazegraph-heap" to see where it stands.`);
      expect(other.stderr).toEqual([]);
    }
    expect(runs[codes.indexOf(0)].stdout.at(-1)).toBe('Done. Start the node again ("dkg start", or start the service that runs it).');
    expect(docker.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
    expect(docker.containers.map((container) => [container.name, container.running])).toEqual([[NAME, true]]);
    const after = io(docker);
    expect(await runBlazegraphHeapCommand({}, after)).toBe(0);
    expect(after.stdout[0]).toContain('already runs with a 3277 MiB heap');
  });

  it('refuses a store it does not manage, naming the node home it read', async () => {
    const docker = new FakeDocker();
    const out = io(docker, { loadStore: async () => ({ backend: 'oxigraph-worker' }) });
    expect(await runBlazegraphHeapCommand({ apply: true }, out)).toBe(1);
    expect(out.stderr).toEqual([
      expect.stringContaining('The node\'s store is not a Blazegraph container that DKG created (store.backend is "oxigraph-worker")'),
      'Nothing was changed. (Node home: /srv/dkg-home. If the node runs as a service with DKG_HOME set, set the same DKG_HOME here.)',
    ]);
    expect(docker.calls).toEqual([]);
  });
});

describe('the Docker runner', () => {
  it('reports a command it killed at its timeout as failed, and passes exit codes through', async () => {
    // A stand-in for docker first on PATH: "docker hang" never ends, anything else writes x and exits 3.
    const bin = await mkdtemp(join(tmpdir(), 'dkg-docker-stand-in-'));
    const path = process.env.PATH;
    try {
      await writeFile(join(bin, 'docker'), '#!/bin/sh\ncase "$1" in hang) exec sleep 30 ;; *) printf x >&2; exit 3 ;; esac\n', { mode: 0o755 });
      process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
      const runner = defaultDockerRunner();
      const killed = await runner.run(['hang'], { timeoutMs: 200 });
      expect(killed.exitCode).not.toBe(0);
      expect(killed.stderr).toContain('docker hang was killed (SIGKILL)');
      expect(await runner.run(['version'])).toEqual({ stdout: '', stderr: 'x', exitCode: 3 });
    } finally {
      process.env.PATH = path;
      await rm(bin, { recursive: true, force: true });
    }
  });
});

describe('blazegraphHeapCommandIo', () => {
  it('reads the store from the node home\'s config and the node from its pid file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dkg-blazegraph-heap-io-'));
    try {
      const files = new DkgHomeFiles(home);
      const io = blazegraphHeapCommandIo(files);
      expect(io.home).toBe(home);
      expect(await io.runningNodePid()).toBeNull();
      await writeFile(files.configPath, JSON.stringify({ name: 'n', store: STORE }));
      expect(await io.loadStore()).toEqual(STORE);
      await files.writePid(process.pid);
      expect(await io.runningNodePid()).toBe(process.pid);
      await files.writePid(2 ** 22 + 12_345);
      expect(await io.runningNodePid()).toBeNull();
      await writeFile(files.pidPath, 'not a pid');
      expect(await io.runningNodePid()).toBeNull();
      expect(io.totalMemoryBytes()).toBeGreaterThan(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('processIsAlive', () => {
  it('counts this process and one owned by another user as alive, and an unused pid as not', () => {
    expect(processIsAlive(process.pid)).toBe(true);
    // Pid 1 belongs to the system: signal 0 answers EPERM unless we are root, and succeeds if we are.
    expect(processIsAlive(1)).toBe(true);
    expect(processIsAlive(2 ** 22 + 12_345)).toBe(false);
  });
});
