/**
 * `dkg store blazegraph-heap` on real Docker with the image pinned in
 * blazegraph-image.json: a container created the way `dkg init` created one
 * before 10.2.2 (a journal volume, no JVM options), and connected to another
 * network with an alias and an address it asked for, comes back as it was, with
 * its statements readable, when a check fails after the new container answers;
 * of three --apply runs that start together, one moves it onto the bounded heap
 * with its statements, its volume, its port, its networks and all its other
 * settings, and the other two change nothing; a run after that finds nothing to
 * do; and a container that keeps its journal inside itself is refused and left
 * as it was (#2974). The settings are compared as `docker container inspect`
 * shows them, field by field, apart from the fields listed in MAY_DIFFER: not
 * with the move's own comparison.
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
import {
  BLAZEGRAPH_IMAGE,
  createBlazegraphContainerSpec,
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
const networkName = `${containerName}-net`;
const ALIAS = 'heap-move-metrics';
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
  Config: Record<string, unknown> & { Image: string; Env: string[] };
  HostConfig: Record<string, unknown>;
  Mounts: { Type: string; Name?: string; Destination: string }[];
  NetworkSettings: { Networks: Record<string, Record<string, unknown>> };
}

/**
 * Fields of `docker container inspect` that may differ between the container `docker run -d` made and the one the move
 * creates in its place, each with the reason. Every other field of Config and HostConfig must be as Docker shows it for
 * the old container.
 */
const MAY_DIFFER: Readonly<Record<string, string>> = {
  'Config.Hostname': 'Docker names the host after the container\'s short id; checked in sameAsBefore',
  'Config.Env': 'the new container has the Java options, and Docker lists the variables a container sets before the image\'s; checked in sameAsBefore',
  'Config.AttachStdout': '`docker run -d` turns it off and `docker create` on, for a later `docker start --attach`',
  'Config.AttachStderr': '`docker run -d` turns it off and `docker create` on, for a later `docker start --attach`',
};

/** Fields of a network endpoint that may differ, each with the reason. Every other field must be as before. */
const ENDPOINT_MAY_DIFFER: Readonly<Record<string, string>> = {
  EndpointID: 'each container has its own endpoint on the network',
  MacAddress: 'Docker gives the container one when it starts',
  Aliases: 'Docker before 26 adds the container\'s short id; checked in sameAsBefore',
  DNSNames: 'Docker 26 and later list the container\'s short id; checked in sameAsBefore',
};

/** On Docker's default network the container gets its address when it starts too, as it asks for none. */
const BRIDGE_MAY_DIFFER: Readonly<Record<string, string>> = { ...ENDPOINT_MAY_DIFFER, IPAddress: 'Docker gives the container one when it starts' };

/** Expects `after` to have every setting of `before`, compared as Docker shows them, apart from MAY_DIFFER. */
function sameAsBefore(before: ContainerInfo, after: ContainerInfo): void {
  for (const section of ['Config', 'HostConfig'] as const) {
    for (const field of new Set([...Object.keys(before[section]), ...Object.keys(after[section])])) {
      if (`${section}.${field}` in MAY_DIFFER) continue;
      expect(after[section][field], `${section}.${field}`).toEqual(before[section][field]);
    }
  }
  for (const info of [before, after]) expect(info.Config.Hostname).toBe(info.Id.slice(0, 12));
  const otherVariables = (info: ContainerInfo) => info.Config.Env.filter((entry) => !entry.startsWith('TOMCAT_JAVA_OPTS=')).sort();
  expect(otherVariables(after)).toEqual(otherVariables(before));
  const [was, is] = [before.NetworkSettings.Networks, after.NetworkSettings.Networks];
  expect(Object.keys(is).sort()).toEqual(Object.keys(was).sort());
  for (const network of Object.keys(was)) {
    const mayDiffer = network === 'bridge' ? BRIDGE_MAY_DIFFER : ENDPOINT_MAY_DIFFER;
    for (const field of new Set([...Object.keys(was[network]), ...Object.keys(is[network])])) {
      if (field in mayDiffer) continue;
      expect(is[network][field], `NetworkSettings.Networks.${network}.${field}`).toEqual(was[network][field]);
    }
    // Names without each container's own short id.
    const names = (info: ContainerInfo, endpoint: Record<string, unknown>, field: string) => {
      const list = endpoint[field];
      return Array.isArray(list) ? list.filter((name) => name !== info.Id.slice(0, 12)) : list;
    };
    for (const field of ['Aliases', 'DNSNames']) {
      expect(names(after, is[network], field), `NetworkSettings.Networks.${network}.${field}`).toEqual(names(before, was[network], field));
    }
  }
}

/** Creates the test's network on a /28 of 192.0.2.0/24 that no other network here uses, and returns an address on it. */
function createNetwork(): string {
  const first = Math.floor(Math.random() * 16);
  for (let index = 0; index < 16; index += 1) {
    const base = ((first + index) % 16) * 16;
    const result = spawnSync('docker', ['network', 'create', '--subnet', `192.0.2.${base}/28`, networkName], { encoding: 'utf8', timeout: 60_000 });
    if (result.status === 0) return `192.0.2.${base + 10}`;
    if (!/overlap/iu.test(result.stderr)) throw new Error(`docker network create exited ${result.status}: ${result.stderr.trim()}`);
  }
  throw new Error('every /28 of 192.0.2.0/24 is in use by another network');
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
  spawnSync('docker', ['network', 'rm', networkName], { timeout: 60_000 });
});

it('reports a healthy empty namespace using the managed Docker probe', async () => {
  const ns = `ci-probe-${run}`;
  const name = `dkg-blazegraph-${ns}`;
  const port = PORT + 2;
  const base = `http://127.0.0.1:${port}`;
  const spec = createBlazegraphContainerSpec(name, ns);
  try {
    docker(spec.dockerRunArgs(port, '-Xmx384m -XX:+ExitOnOutOfMemoryError'));
    await waitFor('the managed container to answer', 180_000, async () =>
      (await fetch(`${base}/bigdata/status`, { signal: AbortSignal.timeout(5000) })).ok ? true : undefined);
    const health = () => JSON.parse(docker(['inspect', '--format', '{{json .State.Health}}', name]));
    // Only count a Docker probe started after /status was already reachable.
    const readyAt = Date.now();
    await waitFor('a failed probe for the missing namespace', 100_000, async () => {
      const log = health()?.Log as Array<{ Start: string; ExitCode: number }> | undefined;
      return log?.some(row => Date.parse(row.Start) >= readyAt && row.ExitCode !== 0) ? true : undefined;
    });
    expect(health()?.Status).not.toBe('healthy');
    const { sparqlUrl } = await new BlazegraphNamespaceManager({
      namespaceApiUrl: blazegraphNamespaceApiUrlFromBaseUrl(base),
    }).ensure(ns);
    try {
      await waitFor('a healthy namespace probe', 100_000, async () => health()?.Status === 'healthy' ? true : undefined);
      expect(await statementCount(sparqlUrl)).toBe(0);
    } catch (error) {
      throw new Error(`${error}; health log: ${JSON.stringify(health()?.Log)}`);
    }
  } finally {
    spawnSync('docker', ['rm', '-f', name], { timeout: 60_000 });
    spawnSync('docker', ['volume', 'rm', name + '-data'], { timeout: 60_000 });
  }
}, 360_000);

it('puts the old container back when a check fails, then moves it onto the bounded heap with its statements and settings', async () => {
  // The run arguments the provisioner used before 10.2.2: no TOMCAT_JAVA_OPTS.
  docker(['run', '-d', '--restart', 'unless-stopped', '--name', containerName, '-p', `127.0.0.1:${PORT}:8080`,
    '--mount', `type=volume,source=${volumeName},target=/data`, '--log-driver', 'local',
    '--log-opt', `max-size=${BLAZEGRAPH_LOG_MAX_SIZE}`, '--log-opt', `max-file=${BLAZEGRAPH_LOG_MAX_FILE}`, BLAZEGRAPH_IMAGE]);
  // Another network, where it has an alias and asked for its address: the move connects the new container the same way.
  const address = createNetwork();
  docker(['network', 'connect', '--alias', ALIAS, '--ip', address, networkName, containerName]);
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
  expect(dryRun.stdout.join('\n')).toContain(`; docker network connect --alias ${ALIAS} --ip ${address} ${networkName} ${containerName}`);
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
  // Back on its address, which the new container had while it ran.
  expect(restored.NetworkSettings.Networks[networkName]).toMatchObject({ IPAddress: address, IPAMConfig: { IPv4Address: address } });
  expect(restored.NetworkSettings.Networks[networkName].Aliases).toContain(ALIAS);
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
  expect(after.Mounts.map((mount) => [mount.Type, mount.Name, mount.Destination])).toEqual(before.Mounts.map((mount) => [mount.Type, mount.Name, mount.Destination]));
  // Every other setting as before, as Docker shows it: image, port, restart and log policy included, and the network
  // with its alias and the address it asked for, which the new container now runs on.
  sameAsBefore(before, after);
  expect(after.NetworkSettings.Networks[networkName]).toMatchObject({ IPAddress: address, IPAMConfig: { IPv4Address: address } });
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
