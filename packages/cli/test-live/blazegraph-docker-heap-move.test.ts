/**
 * `dkg store blazegraph-heap` on real Docker with the image pinned in
 * blazegraph-image.json: a container created the way `dkg init` created one
 * before 10.2.2 (a journal volume, no JVM options) comes back as it was, with
 * its statements readable, when a check fails after the new container answers;
 * of three --apply runs that start together, one moves it onto the bounded heap
 * with its statements, its volume, its port and all its other settings, and the
 * other two change nothing; a run after that finds nothing to do; and a
 * container that keeps its journal inside itself is refused and left as it was
 * (#2974).
 *
 * Needs Docker and the built CLI dependencies; CI runs it in the Blazegraph
 * lane (test-policy/test-routes.json). Locally, from packages/cli:
 *   pnpm exec vitest run --config vitest.blazegraph-docker.config.ts test-live/blazegraph-docker-heap-move.test.ts
 */
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import { afterAll, expect, it } from 'vitest';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromBaseUrl } from '@origintrail-official/dkg-storage';
import { runBlazegraphHeapCommand, type BlazegraphHeapCommandIo } from '../src/commands/blazegraph-heap.js';
import { containerSettings, settingDifferences } from '../src/daemon/blazegraph-container-settings.js';
import {
  BLAZEGRAPH_IMAGE,
  BLAZEGRAPH_LOG_MAX_FILE,
  BLAZEGRAPH_LOG_MAX_SIZE,
  defaultDockerRunner,
  type DockerRunner,
} from '../src/daemon/blazegraph-docker.js';
import { blazegraphHeapMoveBackupName } from '../src/daemon/blazegraph-heap-move.js';

const HEAP_MB = 301;
// Clear of the lane's own Blazegraph on 9999 and of the out-of-memory test's 19990-19999.
const PORT = 19_980;
const run = `${process.pid}-${Date.now().toString(36)}`;
const namespace = `ci-heap-move-${run}`;
const containerName = `dkg-blazegraph-${namespace}`;
const volumeName = `${containerName}-data`;
const insideNamespace = `ci-heap-move-inside-${run}`;
const insideName = `dkg-blazegraph-${insideNamespace}`;
const STATEMENTS = 2000;

function docker(args: readonly string[]): string {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 2 ** 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

interface ContainerInfo {
  Id: string;
  State: { Running: boolean; Status: string };
  Config: { Image: string; Env: string[] };
  HostConfig: { PortBindings: unknown; RestartPolicy: unknown; LogConfig: unknown };
  Mounts: { Type: string; Name?: string; Destination: string }[];
}

function inspect(name: string): ContainerInfo {
  return (JSON.parse(docker(['container', 'inspect', name])) as ContainerInfo[])[0];
}

function exists(name: string): boolean {
  return spawnSync('docker', ['container', 'inspect', name], { timeout: 60_000 }).status === 0;
}

function commandIo(ns: string, port = PORT): BlazegraphHeapCommandIo & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    home: '/not-a-node-home',
    loadStore: async () => ({
      backend: 'blazegraph',
      options: { url: `http://127.0.0.1:${port}/bigdata/namespace/${ns}/sparql`, managedByDkg: true },
    }),
    runningNodePid: async () => null,
    docker: defaultDockerRunner(),
    fetch: globalThis.fetch,
    env: { DKG_BLAZEGRAPH_HEAP_MB: String(HEAP_MB) },
    totalMemoryBytes: os.totalmem,
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    readyTimeoutMs: 180_000,
    pollIntervalMs: 1000,
    stdout,
    stderr,
  };
}

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function statementCount(sparqlUrl: string): Promise<number> {
  const body = await (await fetch(`${sparqlUrl}?ESTCARD&exact=true`, { signal: AbortSignal.timeout(30_000) })).text();
  return Number(/rangeCount="(\d+)"/u.exec(body)?.[1]);
}

async function holds1999(sparqlUrl: string): Promise<boolean | undefined> {
  const ask = await fetch(sparqlUrl, {
    method: 'POST',
    headers: { Accept: 'application/sparql-results+json' },
    body: new URLSearchParams({ query: 'ASK { GRAPH <urn:dkg-ci:heap-move:g3> { <urn:dkg-ci:s1999> <urn:dkg-ci:p> "1999" } }' }),
  });
  return ((await ask.json()) as { boolean?: boolean }).boolean;
}

/**
 * One Docker for `runs` runs: each run's rename of the old container waits until every run has sent one (or two
 * minutes have passed), so all of them pass their checks first and Docker gets the renames together.
 */
function renamesAtOnce(runs: number, to: string): DockerRunner {
  const real = defaultDockerRunner();
  let arrived = 0;
  let open!: () => void;
  const all = new Promise<void>((resolve) => { open = resolve; });
  setTimeout(() => open(), 120_000).unref();
  return {
    run: async (args, options) => {
      if (args[0] === 'rename' && args[2] === to) {
        if (++arrived === runs) open();
        await all;
      }
      return real.run(args, options);
    },
  };
}

function jvmFlags(name: string): string {
  return docker(['exec', '-u', 'tomcat', name, 'sh', '-c', '"$JAVA_HOME/bin/jcmd" org.apache.catalina.startup.Bootstrap VM.flags']);
}

afterAll(() => {
  // Only what this run created: its containers and its journal volume.
  for (const name of [containerName, blazegraphHeapMoveBackupName(containerName), insideName]) {
    spawnSync('docker', ['rm', '-f', name], { timeout: 60_000 });
  }
  spawnSync('docker', ['volume', 'rm', '-f', volumeName], { timeout: 60_000 });
});

it('puts the old container back when a check fails, then moves it onto the bounded heap with its statements and settings', async () => {
  // The run arguments the provisioner used before 10.2.2: no TOMCAT_JAVA_OPTS.
  docker(['run', '-d', '--restart', 'unless-stopped', '--name', containerName, '-p', `127.0.0.1:${PORT}:8080`,
    '--mount', `type=volume,source=${volumeName},target=/data`, '--log-driver', 'local',
    '--log-opt', `max-size=${BLAZEGRAPH_LOG_MAX_SIZE}`, '--log-opt', `max-file=${BLAZEGRAPH_LOG_MAX_FILE}`, BLAZEGRAPH_IMAGE]);
  const base = `http://127.0.0.1:${PORT}`;
  await waitFor('the legacy container to answer', 180_000, async () => ((await fetch(`${base}/bigdata/status`)).ok ? true : undefined));
  const { sparqlUrl } = await new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromBaseUrl(base) }).ensure(namespace);
  const quads = Array.from({ length: STATEMENTS }, (_, i) => `GRAPH <urn:dkg-ci:heap-move:g${i % 4}> { <urn:dkg-ci:s${i}> <urn:dkg-ci:p> "${i}" }`);
  const written = await fetch(sparqlUrl, { method: 'POST', body: new URLSearchParams({ update: `INSERT DATA { ${quads.join(' ')} }` }) });
  expect(written.status, await written.text()).toBe(200);
  expect(await statementCount(sparqlUrl)).toBe(STATEMENTS);
  const before = inspect(containerName);
  // The legacy JVM keeps running after an out-of-memory error.
  expect(jvmFlags(containerName)).not.toContain('-XX:+ExitOnOutOfMemoryError');

  const dryRun = commandIo(namespace);
  expect(await runBlazegraphHeapCommand({}, dryRun)).toBe(1);
  expect(dryRun.stderr).toEqual([]);
  expect(dryRun.stdout).toContain(`  statements: ${STATEMENTS}`);
  expect(dryRun.stdout).toContain(`New heap: ${HEAP_MB} MiB (set by DKG_BLAZEGRAPH_HEAP_MB), and the container restarts if Blazegraph runs out of it.`);
  expect(inspect(containerName)).toMatchObject({ Id: before.Id, State: { Running: true } });

  // A check that fails once the new container answers: the old container runs again on the journal, as it was.
  const failing = commandIo(namespace);
  const realDocker = defaultDockerRunner();
  const failingCheck: BlazegraphHeapCommandIo = {
    ...failing,
    docker: {
      run: (args, opts) => (args[0] === 'exec'
        ? Promise.resolve({ stdout: '', stderr: 'jcmd fails on purpose', exitCode: 1 })
        : realDocker.run(args, opts)),
    },
  };
  expect(await runBlazegraphHeapCommand({ apply: true }, failingCheck)).toBe(1);
  expect(failing.stdout).toContain('The move did not finish: docker exec exited 1: jcmd fails on purpose. Putting the old container back.');
  expect(failing.stdout.at(-1)).toBe(`The old container runs again as "${containerName}", with ${STATEMENTS} statements and its old Java options.`);
  expect(failing.stderr).toEqual(['The container was not moved; the node can start on the old one as before.']);
  const restored = inspect(containerName);
  expect(restored).toMatchObject({ Id: before.Id, State: { Running: true }, HostConfig: { RestartPolicy: { Name: 'unless-stopped' } } });
  expect(restored.Config.Env).toEqual(before.Config.Env);
  expect(exists(blazegraphHeapMoveBackupName(containerName))).toBe(false);
  expect(await statementCount(sparqlUrl)).toBe(STATEMENTS);
  expect(await holds1999(sparqlUrl)).toBe(true);

  // Three runs at once: Docker renames the old container for one of them, and the other two change nothing.
  const shared = renamesAtOnce(3, blazegraphHeapMoveBackupName(containerName));
  const runs = [1, 2, 3].map(() => commandIo(namespace));
  const codes = await Promise.all(runs.map((io) => runBlazegraphHeapCommand({ apply: true }, { ...io, docker: shared })));
  expect([...codes].sort(), runs.map((io) => [...io.stdout, ...io.stderr].join('\n')).join('\n---\n')).toEqual([0, 1, 1]);
  const applied = runs[codes.indexOf(0)];
  expect(applied.stdout).toContain('The new container has all the old one\'s settings but the Java options.');
  expect(applied.stdout).toContain(`The new container holds ${STATEMENTS} statements, as the old one did.`);
  for (const other of runs.filter((_, index) => codes[index] === 1)) {
    expect(other.stdout.at(-1)).toMatch(/^Nothing was changed: docker rename exited 1: .*(same name as its current name|already in use|No such container)/u);
    expect(other.stdout.at(-1)).toContain(`Another "dkg store blazegraph-heap --apply" may be moving "${containerName}"`);
  }
  expect(exists(blazegraphHeapMoveBackupName(containerName))).toBe(false);

  const after = inspect(containerName);
  expect(after.Id).not.toBe(before.Id);
  expect(after.State.Running).toBe(true);
  expect(after.Config.Env).toContain(`TOMCAT_JAVA_OPTS=-Xmx${HEAP_MB}m -XX:+ExitOnOutOfMemoryError`);
  // Everything else as before: image, volume, port, restart policy and log policy.
  for (const read of [
    (info: ContainerInfo) => info.Config.Image,
    (info: ContainerInfo) => info.Mounts.map((mount) => [mount.Type, mount.Name, mount.Destination]),
    (info: ContainerInfo) => info.HostConfig.PortBindings,
    (info: ContainerInfo) => info.HostConfig.RestartPolicy,
    (info: ContainerInfo) => info.HostConfig.LogConfig,
    (info: ContainerInfo) => info.Config.Env.filter((entry) => !entry.startsWith('TOMCAT_JAVA_OPTS=')),
  ]) expect(read(after)).toEqual(read(before));
  // And every other field of the two containers' settings.
  expect(settingDifferences(containerSettings(before as unknown as Record<string, unknown>), containerSettings(after as unknown as Record<string, unknown>))).toEqual([]);
  // The JVM's own view: the heap, rounded up to its 2 MiB alignment, and the exit flag.
  const flags = jvmFlags(containerName);
  expect(flags).toContain('-XX:+ExitOnOutOfMemoryError');
  const maxHeap = Number(/-XX:MaxHeapSize=(\d+)/u.exec(flags)?.[1]);
  expect(maxHeap).toBeGreaterThanOrEqual(HEAP_MB * 2 ** 20);
  expect(maxHeap).toBeLessThan((HEAP_MB + 32) * 2 ** 20);
  // The statements, counted and read.
  expect(await statementCount(sparqlUrl)).toBe(STATEMENTS);
  expect(await holds1999(sparqlUrl)).toBe(true);

  const again = commandIo(namespace);
  expect(await runBlazegraphHeapCommand({ apply: true }, again)).toBe(0);
  expect(again.stdout[0]).toBe(`"${containerName}" already runs with a ${HEAP_MB} MiB heap and restarts if Blazegraph runs out of it. Nothing to do.`);
  expect(inspect(containerName).Id).toBe(after.Id);
}, 600_000);

it('refuses a container that keeps its journal inside itself, and leaves it as it was', async () => {
  // A container created before 10.0.13: no journal volume. It need not run to be refused.
  docker(['create', '--restart', 'unless-stopped', '--name', insideName, '-p', `127.0.0.1:${PORT + 1}:8080`, BLAZEGRAPH_IMAGE]);
  const before = inspect(insideName);
  const io = commandIo(insideNamespace, PORT + 1);
  expect(await runBlazegraphHeapCommand({ apply: true }, io)).toBe(1);
  expect(io.stderr[0]).toContain(`"${insideName}" does not keep its journal in the "${insideName}-data" volume at /data`);
  expect(io.stderr.join('\n')).toContain(`docker cp ${insideName}:<journal path> <backup folder>`);
  const after = inspect(insideName);
  expect(after.Id).toBe(before.Id);
  expect(after.State.Status).toBe('created');
  expect(after.Mounts).toEqual([]);
}, 120_000);
