/**
 * A Blazegraph container that `dkg` provisions, on real Docker with the image
 * pinned in blazegraph-image.json: its JVM runs with the heap bound and the
 * exit flag, an out-of-memory error ends the container, and Docker's restart
 * policy brings it back with its journal. Without the flag, the same error left
 * the JVM running and the restart policy never fired (#2974).
 *
 * Needs Docker and the built CLI dependencies; CI runs it in the Blazegraph
 * lane (test-policy/test-routes.json). Locally, from packages/cli:
 *   pnpm exec vitest run --config vitest.blazegraph-docker.config.ts
 */
import { spawnSync } from 'node:child_process';
import { afterAll, expect, it } from 'vitest';
import { provisionBlazegraphDocker } from '../src/daemon/blazegraph-docker.js';

const HEAP_MB = 256;
const run = `${process.pid}-${Date.now().toString(36)}`;
const containerName = `dkg-ci-blazegraph-oom-${run}`;
const namespace = 'oom-restart';
const graph = `urn:dkg-ci:oom-restart:${run}`;
const TRIPLE = `GRAPH <${graph}> { <urn:dkg-ci:subject> <urn:dkg-ci:written> "before the restart" }`;

/** Seven 10-value VALUES blocks: 10^7 solutions that ORDER BY holds in memory at once. */
const OUT_OF_MEMORY_QUERY = [
  'SELECT ?a ?b ?c ?d ?e ?f ?g WHERE {',
  ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `  VALUES ?${name} { 0 1 2 3 4 5 6 7 8 9 }`),
  '} ORDER BY DESC(?a) ?b ?c ?d ?e ?f ?g LIMIT 1',
].join('\n');

/** Runs `docker args`; its stdout, or with `withStderr` its stdout and stderr together. */
function docker(args: readonly string[], { withStderr = false } = {}): string {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 2 ** 20 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  return (withStderr ? `${result.stdout}\n${result.stderr}` : result.stdout).trim();
}

function containerState(): { restarts: number; running: boolean } {
  const [restarts, running] = docker(['inspect', '--format', '{{.RestartCount}} {{.State.Running}}', containerName]).split(' ');
  return { restarts: Number(restarts), running: running === 'true' };
}

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await Promise.resolve().then(probe).catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function sparql(url: string, body: Record<string, string>, timeoutMs = 30_000): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/sparql-results+json' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

afterAll(() => {
  // Only what this run created: its container and its journal volume.
  spawnSync('docker', ['rm', '-f', containerName], { timeout: 60_000 });
  spawnSync('docker', ['volume', 'rm', '-f', `${containerName}-data`], { timeout: 60_000 });
});

it('ends a container that runs out of heap, and Docker restarts it with its journal', async () => {
  const logs: string[] = [];
  const provisioned = await provisionBlazegraphDocker({
    namespace,
    containerName,
    // Clear of the lane's own Blazegraph service on 9999.
    port: 19_990,
    portRange: 10,
    pollTimeoutMs: 120_000,
    env: { DKG_BLAZEGRAPH_HEAP_MB: String(HEAP_MB) },
    log: (message) => logs.push(message),
  });
  expect(provisioned.reused).toBe(false);
  expect(logs).toContain(`  Blazegraph heap: ${HEAP_MB} MiB (set by DKG_BLAZEGRAPH_HEAP_MB). The container restarts if it runs out.`);

  // The options reach the running JVM: its own view of its flags.
  const flags = docker(['exec', '-u', 'tomcat', containerName, 'sh', '-c',
    '"$JAVA_HOME/bin/jcmd" org.apache.catalina.startup.Bootstrap VM.flags']);
  expect(flags).toContain(`-XX:MaxHeapSize=${HEAP_MB * 2 ** 20}`);
  expect(flags).toContain('-XX:+ExitOnOutOfMemoryError');

  const written = await sparql(provisioned.url, { update: `INSERT DATA { ${TRIPLE} }` });
  expect(written.status, await written.text()).toBe(200);
  expect(containerState()).toEqual({ restarts: 0, running: true });

  const since = Math.floor(Date.now() / 1000) - 1;
  // The JVM exits while answering, so the request fails or comes back as an error.
  const answer = await sparql(provisioned.url, { query: OUT_OF_MEMORY_QUERY }, 60_000).catch((error: Error) => error);
  expect(answer instanceof Response && answer.ok).toBe(false);

  await waitFor('Docker to restart the container', 120_000, () => {
    const state = containerState();
    return state.restarts >= 1 && state.running ? state : undefined;
  });
  const exitCodes = docker(['events', '--since', String(since), '--until', String(Math.ceil(Date.now() / 1000) + 1),
    '--filter', `container=${containerName}`, '--filter', 'event=die', '--format', '{{index .Actor.Attributes "exitCode"}}']);
  // 3: the exit code of -XX:+ExitOnOutOfMemoryError.
  expect(exitCodes.split('\n')).toEqual(['3']);
  expect(docker(['logs', containerName], { withStderr: true }))
    .toContain('Terminating due to java.lang.OutOfMemoryError: Java heap space');

  // Back on the same port, with the write from before the restart.
  const ask = await waitFor('the restarted store to answer', 120_000, async () => {
    const response = await sparql(provisioned.url, { query: `ASK { ${TRIPLE} }` }, 5_000);
    return response.ok ? await response.json() as { boolean?: boolean } : undefined;
  });
  expect(ask.boolean).toBe(true);

  // Provisioning again reuses the restarted container.
  const again = await provisionBlazegraphDocker({
    namespace, containerName, port: 19_990, portRange: 10, env: {}, log: () => {},
  });
  expect(again).toMatchObject({ reused: true, port: provisioned.port, namespaceCreated: false });
}, 360_000);
