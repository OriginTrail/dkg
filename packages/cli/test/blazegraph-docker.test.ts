/**
 * Blazegraph Docker provisioner — unit tests with full mock injection.
 *
 * Plan: `.cursor/plans/blazegraph_v10_support_178da670.plan.md` §PR 3
 * items 1, 2.
 *
 * Locks in:
 *   - Hard fail when `docker` CLI is missing (no silent Oxigraph
 *     fallback like devnet.sh — operator opted into Docker).
 *   - Idempotent reuse when a running container with the same name
 *     exists (no re-pull, no recreate).
 *   - Stopped container restarted instead of recreated.
 *   - Stopped container that can't restart → recreated cleanly.
 *   - Port-collision auto-bump scans up to the configured range.
 *   - Port range exhaustion throws with a clear message.
 *   - `/bigdata/status` polling times out cleanly.
 *   - Namespace creation failure surfaces an actionable error.
 *   - `managedByDkg: true` always set (signals scoped-DELETE in PR 1
 *     wipe is unnecessary — DROP ALL is safe).
 *   - Namespace XML body contains the V10-required quad mode.
 *
 * No real Docker, no real fetch, no real ports. Everything's
 * injectable; tests run in <50 ms.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import blazegraphRuntimeContract from
  '@origintrail-official/dkg/blazegraph-runtime-contract';
import { BlazegraphNamespaceManager } from '@origintrail-official/dkg-storage';
import { runtimeAssetPaths } from '../src/runtime-assets.js';
import {
  provisionBlazegraphDocker,
  normaliseBlazegraphNamespace,
  isDockerAvailable,
  BLAZEGRAPH_IMAGE,
  BLAZEGRAPH_CONTAINER_PORT,
  BLAZEGRAPH_DATA_PATH,
  BLAZEGRAPH_LOG_MAX_SIZE,
  BLAZEGRAPH_LOG_MAX_FILE,
  BLAZEGRAPH_NAMESPACE_XML_TEMPLATE,
  type DockerRunner,
  type DockerCommandResult,
} from '../src/daemon/blazegraph-docker.js';
import {
  BLAZEGRAPH_MAX_HEAP_MB,
  BLAZEGRAPH_MIN_HEAP_MB,
  blazegraphHeapMbForMemory,
  blazegraphJavaOptions,
  parseBlazegraphHeapOverride,
  parseDockerMemTotal,
} from '../src/daemon/blazegraph-jvm.js';

const GiB = 2 ** 30;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function runDevnetBlazegraphSmoke(metadata: string, namespaceStatus = '201'): {
  status: number | null;
  stdout: string;
  stderr: string;
  dockerArgs: string[] | null;
} {
  const root = mkdtempSync(join(tmpdir(), 'dkg-devnet-blazegraph-'));
  const capture = join(root, 'docker-run.args');
  const parserDir = join(root, 'packages', 'cli');
  mkdirSync(parserDir, { recursive: true });
  copyFileSync(
    resolve(REPO_ROOT, 'packages/cli/blazegraph-image-metadata.cjs'),
    join(parserDir, 'blazegraph-image-metadata.cjs'),
  );
  writeFileSync(join(root, 'blazegraph-image.json'), metadata);
  try {
    const result = spawnSync('bash', [
      resolve(REPO_ROOT, 'packages/cli/test/fixtures/devnet-blazegraph-smoke.sh'),
      root,
      capture,
    ], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        DEVNET_BLAZEGRAPH_SMOKE_NAMESPACE_STATUS: namespaceStatus,
      },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      dockerArgs: existsSync(capture)
        ? readFileSync(capture, 'utf-8').trim().split('\n')
        : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

interface MockDockerScript {
  /**
   * Sequence of responses keyed by argv prefix; map iteration order
   * matters here for cases that ask the same docker subcommand more
   * than once (e.g. inspect → start → inspect).
   */
  matchers: Array<{
    when: (args: readonly string[]) => boolean;
    respond: (args: readonly string[]) => DockerCommandResult;
  }>;
}

function mockDocker(script: MockDockerScript): { runner: DockerRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: DockerRunner = {
    async run(args) {
      calls.push([...args]);
      for (const matcher of script.matchers) {
        if (matcher.when(args)) {
          return matcher.respond(args);
        }
      }
      // Default: pretend success so tests that don't care about a
      // particular subcommand stay short.
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
  return { runner, calls };
}

function dockerVersionOk(): DockerCommandResult {
  return { stdout: 'Docker version 24.0.6, build ed223bc', stderr: '', exitCode: 0 };
}

function dockerInspectNotFound(): DockerCommandResult {
  return {
    stdout: '',
    stderr: 'Error: No such object: dkg-blazegraph-node',
    exitCode: 1,
  };
}

/** A container's port bindings, as `docker inspect` lists them under `HostConfig.PortBindings` and `NetworkSettings.Ports`. */
type PortBinding = { HostIp: string; HostPort: string };
const loopbackBinding = (hostPort: number | string): PortBinding[] => [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }];

function dockerInspectRunning(hostPort = 9999, bindings: PortBinding[] = loopbackBinding(hostPort), networkMode?: string): DockerCommandResult {
  return {
    stdout: JSON.stringify([
      {
        State: { Running: true },
        NetworkSettings: {
          Ports: {
            [`${BLAZEGRAPH_CONTAINER_PORT}/tcp`]: bindings,
          },
        },
        Mounts: [{
          Type: 'volume',
          Name: 'dkg-blazegraph-mynode-data',
          Destination: BLAZEGRAPH_DATA_PATH,
        }],
        HostConfig: {
          ...(networkMode ? { NetworkMode: networkMode } : {}),
          PortBindings: { [`${BLAZEGRAPH_CONTAINER_PORT}/tcp`]: bindings },
          LogConfig: {
            Type: 'local',
            Config: {
              'max-size': BLAZEGRAPH_LOG_MAX_SIZE,
              'max-file': BLAZEGRAPH_LOG_MAX_FILE,
            },
          },
        },
      },
    ]),
    stderr: '',
    exitCode: 0,
  };
}

/** A stopped container: Docker lists no live ports then, only the configured ones. */
function dockerInspectStopped(bindings: PortBinding[] = loopbackBinding(9999)): DockerCommandResult {
  return {
    stdout: JSON.stringify([
      {
        State: { Running: false },
        NetworkSettings: {
          Ports: {},
        },
        Mounts: [{
          Type: 'volume',
          Name: 'dkg-blazegraph-mynode-data',
          Destination: BLAZEGRAPH_DATA_PATH,
        }],
        HostConfig: {
          PortBindings: { [`${BLAZEGRAPH_CONTAINER_PORT}/tcp`]: bindings },
          LogConfig: {
            Type: 'local',
            Config: {
              'max-size': BLAZEGRAPH_LOG_MAX_SIZE,
              'max-file': BLAZEGRAPH_LOG_MAX_FILE,
            },
          },
        },
      },
    ]),
    stderr: '',
    exitCode: 0,
  };
}

function dockerInspectLegacy(running: boolean, hostPort = 10001): DockerCommandResult {
  return {
    stdout: JSON.stringify([{
      State: { Running: running },
      NetworkSettings: {
        Ports: {
          '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }],
        },
      },
    }]),
    stderr: '',
    exitCode: 0,
  };
}

function mockFetch(handler: (url: string, init?: any) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn: typeof globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  }) as typeof globalThis.fetch;
  return { fn, calls };
}

function valuesForDockerFlag(args: readonly string[], flag: string): string[] {
  return args.flatMap((arg, index) => (
    arg === flag && typeof args[index + 1] === 'string' ? [args[index + 1]] : []
  ));
}

describe('provisionBlazegraphDocker', () => {
  it('throws an actionable error when the docker CLI is missing', async () => {
    const docker: DockerRunner = {
      async run() {
        const err: NodeJS.ErrnoException = new Error('spawn docker ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    };
    await expect(
      provisionBlazegraphDocker({
        namespace: 'mynode',
        docker,
        log: () => {},
      }),
    ).rejects.toThrow();
  });

  it('throws when `docker --version` returns non-zero (daemon dead)', async () => {
    const { runner } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: () => ({ stdout: '', stderr: 'Cannot connect to the Docker daemon', exitCode: 1 }) },
      ],
    });
    await expect(
      provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        log: () => {},
      }),
    ).rejects.toThrow(/docker --version.*failed|Docker daemon/);
  });

  it('reuses a running container without re-creating it', async () => {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: () => dockerInspectRunning(9999) },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 200 });
      return new Response(null, { status: 200 });
    });
    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      isPortFree: async () => true,
      log: () => {},
    });
    expect(result.reused).toBe(true);
    expect(result.managedByDkg).toBe(true);
    expect(result.url).toBe('http://127.0.0.1:9999/bigdata/namespace/mynode/sparql');
    expect(calls.some((c) => c[0] === 'run')).toBe(false);
    // A reused container keeps its JVM options: no heap is chosen for it.
    expect(calls.some((c) => c[0] === 'info')).toBe(false);
    expect(httpCalls.some((c) => c.url.endsWith('/bigdata/status'))).toBe(true);
  });

  it('warns about legacy storage and logs while reusing its mapped host port', async () => {
    const legacyHostPort = 10001;
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: () => dockerInspectLegacy(true, legacyHostPort) },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch(() => new Response('ok', { status: 200 }));
    const logs: string[] = [];

    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      log: (message) => logs.push(message),
    });

    expect(result.reused).toBe(true);
    expect(result.port).toBe(legacyHostPort);
    expect(result.url).toBe(
      `http://127.0.0.1:${legacyHostPort}/bigdata/namespace/mynode/sparql`,
    );
    expect(httpCalls[0]?.url).toBe(`http://127.0.0.1:${legacyHostPort}/bigdata/status`);
    expect(calls.some((call) => call[0] === 'run')).toBe(false);
    expect(logs.some((message) => (
      message.includes('WARNING: Reused container')
      && message.includes(`is not confirmed to use the expected named Docker volume "dkg-blazegraph-mynode-data" at ${BLAZEGRAPH_DATA_PATH}`)
      && message.includes('will not recreate it automatically')
    ))).toBe(true);
    expect(logs.some((message) => (
      message.includes('WARNING: Reused container')
      && message.includes('does not use the bounded local log policy')
      && message.includes('4 GB rotation budget')
    ))).toBe(true);
  });

  it('creates the namespace when reusing a container with no existing namespace', async () => {
    const { runner } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: () => dockerInspectRunning() },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 404 });
      if (url.endsWith('/bigdata/namespace')) return new Response(null, { status: 200 });
      return new Response(null, { status: 200 });
    });
    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      isPortFree: async () => true,
      log: () => {},
    });
    expect(result.namespaceCreated).toBe(true);
    const createCall = httpCalls.find((c) => c.url.endsWith('/bigdata/namespace'));
    expect(createCall).toBeDefined();
    expect(String(createCall?.init?.body)).toContain('<entry key="com.bigdata.rdf.sail.namespace">mynode</entry>');
    expect(String(createCall?.init?.body)).toContain('quads">true');
  });

  it('returns the canonical endpoint supplied by the namespace manager', async () => {
    const canonicalSparqlUrl = 'http://namespace-manager.test/canonical/sparql';
    const ensure = vi.spyOn(BlazegraphNamespaceManager.prototype, 'ensure')
      .mockResolvedValueOnce({ created: false, sparqlUrl: canonicalSparqlUrl });
    const { runner } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: () => dockerInspectRunning() },
      ],
    });
    const { fn } = mockFetch((url) => (
      url.endsWith('/bigdata/status')
        ? new Response('ok', { status: 200 })
        : new Response(null, { status: 500 })
    ));

    try {
      const result = await provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        fetch: fn,
        isPortFree: async () => true,
        log: () => {},
      });
      expect(result.url).toBe(canonicalSparqlUrl);
      expect(result.namespaceCreated).toBe(false);
    } finally {
      ensure.mockRestore();
    }
  });

  it('starts an existing stopped container instead of recreating', async () => {
    let inspectCount = 0;
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        {
          when: (a) => a[0] === 'inspect',
          respond: () => {
            inspectCount += 1;
            // First inspect → stopped. Second inspect (after `start`) → running.
            return inspectCount === 1 ? dockerInspectStopped() : dockerInspectRunning();
          },
        },
        { when: (a) => a[0] === 'start', respond: () => ({ stdout: 'dkg-blazegraph-node', stderr: '', exitCode: 0 }) },
      ],
    });
    const { fn } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 200 });
      return new Response(null, { status: 200 });
    });
    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      isPortFree: async () => true,
      log: () => {},
    });
    expect(result.reused).toBe(true);
    expect(calls.some((c) => c[0] === 'start')).toBe(true);
    expect(calls.some((c) => c[0] === 'run')).toBe(false);
  });

  it('recreates the container when `docker start` fails on a stopped container', async () => {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: () => dockerInspectStopped() },
        { when: (a) => a[0] === 'start', respond: () => ({ stdout: '', stderr: 'config drift', exitCode: 1 }) },
        { when: (a) => a[0] === 'rm', respond: () => ({ stdout: '', stderr: '', exitCode: 0 }) },
        { when: (a) => a[0] === 'run', respond: () => ({ stdout: 'container-id', stderr: '', exitCode: 0 }) },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 200 });
      if (url.endsWith('/bigdata/namespace')) return new Response('unexpected', { status: 500 });
      return new Response(null, { status: 200 });
    });
    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      isPortFree: async () => true,
      env: {},
      totalMemoryBytes: () => 16 * GiB,
      log: () => {},
    });
    expect(result.reused).toBe(false);
    expect(result.namespaceCreated).toBe(false);
    expect(calls.some((c) => c[0] === 'rm')).toBe(true);
    expect(calls.some((c) => c[0] === 'run')).toBe(true);
    // The recreated container gets the bounded heap of a new one.
    expect(valuesForDockerFlag(calls.find((call) => call[0] === 'run') ?? [], '-e')).toEqual([
      'TOMCAT_JAVA_OPTS=-Xmx6554m -XX:+ExitOnOutOfMemoryError',
    ]);
    expect(httpCalls.some((call) => call.url.endsWith('/bigdata/namespace'))).toBe(false);
  });

  it('does not delete a stopped legacy container when `docker start` fails', async () => {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: () => dockerInspectLegacy(false) },
        { when: (a) => a[0] === 'start', respond: () => ({ stdout: '', stderr: 'legacy config drift', exitCode: 1 }) },
      ],
    });
    const logs: string[] = [];

    await expect(provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: globalThis.fetch,
      isPortFree: async () => true,
      log: (message) => logs.push(message),
    })).rejects.toThrow(
      /Cannot safely recreate stopped legacy container.*journal could not be confirmed.*Back up and migrate/s,
    );

    expect(calls.some((call) => call[0] === 'rm')).toBe(false);
    expect(calls.some((call) => call[0] === 'run')).toBe(false);
    expect(logs.some((message) => message.includes('will not recreate it automatically'))).toBe(true);
  });

  it('does not claim a journal policy when docker inspect JSON is malformed', async () => {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        {
          when: (a) => a[0] === 'inspect',
          respond: () => ({ stdout: '{not-json', stderr: '', exitCode: 0 }),
        },
        {
          when: (a) => a[0] === 'start',
          respond: () => ({ stdout: '', stderr: 'inspect unavailable', exitCode: 1 }),
        },
      ],
    });
    const logs: string[] = [];

    await expect(provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: globalThis.fetch,
      isPortFree: async () => true,
      log: (message) => logs.push(message),
    })).rejects.toThrow(/journal could not be confirmed in the expected named volume/s);

    expect(calls.some((call) => call[0] === 'rm')).toBe(false);
    expect(logs.some((message) => (
      message.includes('is not confirmed to use the expected named Docker volume')
      && !message.includes('does not use the expected named Docker volume')
    ))).toBe(true);
  });

  it('reattaches a persisted volume without recreating its existing namespace', async () => {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
        { when: (a) => a[0] === 'run', respond: () => ({ stdout: 'container-id', stderr: '', exitCode: 0 }) },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 200 });
      if (url.endsWith('/bigdata/namespace')) return new Response('unexpected', { status: 500 });
      return new Response(null, { status: 200 });
    });

    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      isPortFree: async () => true,
      log: () => {},
    });

    expect(result.reused).toBe(false);
    expect(result.namespaceCreated).toBe(false);
    expect(valuesForDockerFlag(calls.find((call) => call[0] === 'run') ?? [], '--mount')).toEqual([
      `type=volume,source=dkg-blazegraph-mynode-data,target=${BLAZEGRAPH_DATA_PATH}`,
    ]);
    expect(httpCalls.some((call) => call.url.endsWith('/bigdata/namespace'))).toBe(false);
  });

  it('auto-bumps the port and provisions durable data with bounded local-driver logs', async () => {
    const takenPorts = new Set([9999, 10000]);
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
      ],
    });
    const { fn } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 404 });
      if (url.endsWith('/bigdata/namespace')) return new Response(null, { status: 200 });
      return new Response(null, { status: 200 });
    });
    const result = await provisionBlazegraphDocker({
      namespace: 'mynode',
      docker: runner,
      fetch: fn,
      isPortFree: async (p) => !takenPorts.has(p),
      log: () => {},
    });
    expect(result.port).toBe(10001);
    expect(result.namespaceCreated).toBe(true);
    const runCall = calls.find((c) => c[0] === 'run');
    expect(BLAZEGRAPH_LOG_MAX_SIZE).toBe('200m');
    expect(BLAZEGRAPH_LOG_MAX_FILE).toBe('20');
    expect(runCall).toBeDefined();
    const runArgs = runCall ?? [];
    expect(valuesForDockerFlag(runArgs, '-p')).toEqual([
      `127.0.0.1:10001:${BLAZEGRAPH_CONTAINER_PORT}`,
    ]);
    expect(valuesForDockerFlag(runArgs, '--mount')).toEqual([
      `type=volume,source=dkg-blazegraph-mynode-data,target=${BLAZEGRAPH_DATA_PATH}`,
    ]);
    expect(valuesForDockerFlag(runArgs, '--log-driver')).toEqual(['local']);
    expect(valuesForDockerFlag(runArgs, '--log-opt')).toEqual([
      `max-size=${BLAZEGRAPH_LOG_MAX_SIZE}`,
      `max-file=${BLAZEGRAPH_LOG_MAX_FILE}`,
    ]);
    expect(runArgs.at(-1)).toBe(BLAZEGRAPH_IMAGE);
    const metadata = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'blazegraph-image.json'), 'utf-8'),
    ) as { image: string; containerPort: number; dataPath: string };
    expect(BLAZEGRAPH_IMAGE).toBe(metadata.image);
    expect(BLAZEGRAPH_CONTAINER_PORT).toBe(metadata.containerPort);
    expect(BLAZEGRAPH_DATA_PATH).toBe(metadata.dataPath);
    expect(runtimeAssetPaths('blazegraph-image.json')[0]).toBe(
      resolve(REPO_ROOT, 'blazegraph-image.json'),
    );
  });

  describe('the JVM heap of a new container', () => {
    const DOCKER_MEMORY = 8 * GiB;
    /** Provision a new container; `info` answers `docker info`, and every HTTP probe succeeds. */
    async function provisionNew(opts: {
      info?: (args: readonly string[]) => DockerCommandResult;
      env?: NodeJS.ProcessEnv;
      totalMemoryBytes?: () => number;
    }) {
      const { runner, calls } = mockDocker({
        matchers: [
          { when: (a) => a[0] === '--version', respond: dockerVersionOk },
          { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
          ...(opts.info ? [{ when: (a: readonly string[]) => a[0] === 'info', respond: opts.info }] : []),
          { when: (a) => a[0] === 'run', respond: () => ({ stdout: 'id', stderr: '', exitCode: 0 }) },
        ],
      });
      const { fn } = mockFetch((url) => (url.includes('/sparql/properties')
        ? new Response(null, { status: 404 }) : new Response('ok', { status: 200 })));
      const logs: string[] = [];
      await provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        fetch: fn,
        isPortFree: async () => true,
        env: opts.env ?? {},
        totalMemoryBytes: opts.totalMemoryBytes ?? (() => 64 * GiB),
        log: (message) => logs.push(message),
      });
      const runArgs = calls.find((call) => call[0] === 'run') ?? [];
      return { calls, logs, javaOptions: valuesForDockerFlag(runArgs, '-e') };
    }

    it('bounds the heap at 40% of the memory Docker reports and exits on running out of it', async () => {
      const { calls, logs, javaOptions } = await provisionNew({
        info: () => ({ stdout: `${DOCKER_MEMORY}\n`, stderr: '', exitCode: 0 }),
      });
      expect(calls.find((call) => call[0] === 'info')).toEqual(['info', '--format', '{{json .MemTotal}}']);
      expect(javaOptions).toEqual(['TOMCAT_JAVA_OPTS=-Xmx3277m -XX:+ExitOnOutOfMemoryError']);
      expect(logs).toContain(
        '  Blazegraph heap: 3277 MiB (40% of the 8.0 GiB Docker reports, kept within 2–8 GiB). '
        + 'The container restarts if it runs out.',
      );
    });

    it.each([
      ['fails', () => ({ stdout: '', stderr: 'Cannot connect to the Docker daemon', exitCode: 1 })],
      ['prints no byte count', () => ({ stdout: '<no value>\n', stderr: '', exitCode: 0 })],
      ['cannot run', () => { throw new Error('docker info timed out'); }],
    ])('sizes the heap from this host\'s memory when docker info %s', async (_how, info) => {
      const { logs, javaOptions } = await provisionNew({ info, totalMemoryBytes: () => 10 * GiB });
      expect(javaOptions).toEqual(['TOMCAT_JAVA_OPTS=-Xmx4096m -XX:+ExitOnOutOfMemoryError']);
      expect(logs.some((message) => message.includes('(40% of the 10.0 GiB this host has, kept within 2–8 GiB)'))).toBe(true);
    });

    it('takes DKG_BLAZEGRAPH_HEAP_MB as given, without asking Docker', async () => {
      const { calls, logs, javaOptions } = await provisionNew({
        info: () => ({ stdout: `${DOCKER_MEMORY}`, stderr: '', exitCode: 0 }),
        env: { DKG_BLAZEGRAPH_HEAP_MB: '12000' },
      });
      expect(calls.some((call) => call[0] === 'info')).toBe(false);
      expect(javaOptions).toEqual(['TOMCAT_JAVA_OPTS=-Xmx12000m -XX:+ExitOnOutOfMemoryError']);
      expect(logs.some((message) => message.includes('Blazegraph heap: 12000 MiB (set by DKG_BLAZEGRAPH_HEAP_MB)'))).toBe(true);
    });

    it('refuses an invalid DKG_BLAZEGRAPH_HEAP_MB before it starts, removes or creates a container', async () => {
      // A stopped container whose start fails would otherwise be removed and recreated.
      const { runner, calls } = mockDocker({
        matchers: [
          { when: (a) => a[0] === '--version', respond: dockerVersionOk },
          { when: (a) => a[0] === 'inspect', respond: () => dockerInspectStopped() },
          { when: (a) => a[0] === 'start', respond: () => ({ stdout: '', stderr: 'config drift', exitCode: 1 }) },
        ],
      });
      await expect(provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        fetch: globalThis.fetch,
        isPortFree: async () => true,
        env: { DKG_BLAZEGRAPH_HEAP_MB: '6g' },
        log: () => {},
      })).rejects.toThrow('DKG_BLAZEGRAPH_HEAP_MB must be a whole number of MiB above 0, such as 4096; got "6g".');
      expect(calls).toEqual([]);
    });
  });

  it('executes the devnet Docker path with the shared image, bounded logs, and loopback port', () => {
    const image = 'example/blazegraph@sha256:smoke';
    const result = runDevnetBlazegraphSmoke(JSON.stringify({
      image,
      containerPort: 80,
      dataPath: '/data',
    }));

    expect(result.status, result.stderr).toBe(0);
    expect(result.dockerArgs).toEqual([
      'run',
      '-d',
      '--name',
      'devnet-blazegraph-smoke',
      '--log-driver',
      'local',
      '--log-opt',
      'max-size=200m',
      '--log-opt',
      'max-file=20',
      '-p',
      '127.0.0.1:19099:80',
      image,
    ]);
    expect(result.stdout).toContain('Created Blazegraph namespace: node3');
    expect(result.stdout).toContain('Created Blazegraph namespace: node4');
  });

  it('treats an existing devnet Blazegraph namespace as an idempotent success', () => {
    const result = runDevnetBlazegraphSmoke(JSON.stringify({
      image: 'example/blazegraph@sha256:smoke',
      containerPort: 80,
      dataPath: '/data',
    }), '409');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Blazegraph namespace already exists: node3');
    expect(result.stdout).not.toContain('Created Blazegraph namespace: node3');
  });

  it('warns instead of claiming a failed devnet namespace creation succeeded', () => {
    const result = runDevnetBlazegraphSmoke(JSON.stringify({
      image: 'example/blazegraph@sha256:smoke',
      containerPort: 80,
      dataPath: '/data',
    }), '500');

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('WARNING: Failed to create Blazegraph namespace: node3 (HTTP 500)');
    expect(result.stdout).not.toContain('Created Blazegraph namespace: node3');
  });

  it('fails closed before docker run when devnet image metadata is invalid', () => {
    const result = runDevnetBlazegraphSmoke(JSON.stringify({ image: 'example/blazegraph' }));

    expect(result.status).toBe(42);
    expect(result.dockerArgs).toBeNull();
  });

  it('throws when every port in the scan range is taken', async () => {
    const { runner } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
      ],
    });
    await expect(
      provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        fetch: globalThis.fetch,
        isPortFree: async () => false,
        portRange: 3,
        log: () => {},
      }),
    ).rejects.toThrow(/No free port found in the range 9999\.\.10001/);
  });

  it('times out cleanly when /bigdata/status never responds', async () => {
    const { runner } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
        { when: (a) => a[0] === 'run', respond: () => ({ stdout: 'id', stderr: '', exitCode: 0 }) },
      ],
    });
    const { fn } = mockFetch(() => {
      throw new Error('ECONNREFUSED');
    });
    await expect(
      provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        fetch: fn,
        isPortFree: async () => true,
        pollIntervalMs: 5,
        pollTimeoutMs: 30,
        log: () => {},
      }),
    ).rejects.toThrow(/did not become ready within 30ms/);
  });

  it('surfaces a clear error when namespace POST returns non-2xx', async () => {
    const { runner } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
        { when: (a) => a[0] === 'run', respond: () => ({ stdout: 'id', stderr: '', exitCode: 0 }) },
      ],
    });
    const { fn } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 404 });
      if (url.endsWith('/bigdata/namespace')) return new Response('namespace exists already', { status: 409 });
      return new Response(null, { status: 200 });
    });
    await expect(
      provisionBlazegraphDocker({
        namespace: 'mynode',
        docker: runner,
        fetch: fn,
        isPortFree: async () => true,
        log: () => {},
      }),
    ).rejects.toThrow(/Failed to create Blazegraph namespace "mynode" — HTTP 409/);
  });

  it('sanitises the container name for tricky namespaces', async () => {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: dockerInspectNotFound },
        { when: (a) => a[0] === 'run', respond: () => ({ stdout: 'id', stderr: '', exitCode: 0 }) },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch((url) => {
      if (url.endsWith('/bigdata/status')) return new Response('ok', { status: 200 });
      if (url.includes('/sparql/properties')) return new Response(null, { status: 404 });
      if (url.endsWith('/bigdata/namespace')) return new Response(null, { status: 200 });
      return new Response(null, { status: 200 });
    });
    const result = await provisionBlazegraphDocker({
      // Embedded spaces + apostrophes + uppercase and path/query-sensitive
      // characters get slugified down once before Docker, XML, and URL use.
      namespace: "Bob's Node / Main & Co",
      docker: runner,
      fetch: fn,
      isPortFree: async () => true,
      log: () => {},
    });
    const inspectCall = calls.find((c) => c[0] === 'inspect');
    expect(inspectCall?.[1]).toMatch(/^dkg-blazegraph-/);
    expect(inspectCall?.[1]).not.toMatch(/['\s]/);
    expect(result.url).toBe(
      'http://127.0.0.1:9999/bigdata/namespace/bob-s-node-main-co/sparql',
    );
    const createCall = httpCalls.find((c) => c.url.endsWith('/bigdata/namespace'));
    expect(String(createCall?.init?.body)).toContain(
      '<entry key="com.bigdata.rdf.sail.namespace">bob-s-node-main-co</entry>',
    );
  });

  it('normalises operator node names into safe Blazegraph namespace names', () => {
    expect(normaliseBlazegraphNamespace("Bob's Node / Main & Co")).toBe(
      'bob-s-node-main-co',
    );
    expect(normaliseBlazegraphNamespace('dkg.node_01')).toBe('dkg.node_01');
    expect(normaliseBlazegraphNamespace('   ')).toBe('dkg-node');
    expect(normaliseBlazegraphNamespace('.')).toBe('dkg-node');
    expect(normaliseBlazegraphNamespace('..')).toBe('dkg-node');
    const longNamespace = normaliseBlazegraphNamespace('a'.repeat(129));
    expect(longNamespace).toHaveLength(128);
    expect(longNamespace).toMatch(/^a{115}-[0-9a-f]{12}$/u);
    expect(() => blazegraphRuntimeContract.assertBlazegraphNamespace(longNamespace)).not.toThrow();
    const commonPrefix = 'a'.repeat(160);
    const first = normaliseBlazegraphNamespace(`${commonPrefix}-first-tail`);
    const second = normaliseBlazegraphNamespace(`${commonPrefix}-second-tail`);
    expect(first).toHaveLength(128);
    expect(second).toHaveLength(128);
    expect(first).not.toBe(second);
    expect(normaliseBlazegraphNamespace(`${commonPrefix}-first-tail`)).toBe(first);
  });
});

describe('isDockerAvailable', () => {
  it('returns true when docker --version succeeds', async () => {
    const { runner } = mockDocker({
      matchers: [{ when: (a) => a[0] === '--version', respond: dockerVersionOk }],
    });
    await expect(isDockerAvailable(runner)).resolves.toBe(true);
  });

  it('returns false when docker --version fails', async () => {
    const { runner } = mockDocker({
      matchers: [{ when: (a) => a[0] === '--version', respond: () => ({ stdout: '', stderr: '', exitCode: 1 }) }],
    });
    await expect(isDockerAvailable(runner)).resolves.toBe(false);
  });

  it('returns false when the runner throws', async () => {
    const runner: DockerRunner = {
      async run() { throw new Error('ENOENT'); },
    };
    await expect(isDockerAvailable(runner)).resolves.toBe(false);
  });
});

describe('BLAZEGRAPH_NAMESPACE_XML_TEMPLATE', () => {
  it('parameterises the namespace and locks in DKG V10 settings', () => {
    const body = BLAZEGRAPH_NAMESPACE_XML_TEMPLATE.replace('{namespace}', 'mynode');
    expect(body).toContain('<entry key="com.bigdata.rdf.sail.namespace">mynode</entry>');
    // Quads MUST be true for DKG V10 (named-graph scoping). Any
    // change to false would break scoped DELETE wipe.
    expect(body).toContain('com.bigdata.rdf.store.AbstractTripleStore.quads">true');
    expect(body).toContain('truthMaintenance">false');
    expect(body).toContain('statementIdentifiers">false');
    // Blazegraph requires the Java properties DOCTYPE for XML parsing.
    expect(body).toContain('<!DOCTYPE properties SYSTEM "http://java.sun.com/dtd/properties.dtd">');
    // Quads mode requires inference disabled via NoAxioms.
    expect(body).toContain('axiomsClass">com.bigdata.rdf.axioms.NoAxioms');
  });
});

describe('provisionBlazegraphDocker with a container published beyond loopback', () => {
  /** Provision against a container `inspect` describes; every HTTP probe would succeed. */
  function provision(inspect: () => DockerCommandResult) {
    const { runner, calls } = mockDocker({
      matchers: [
        { when: (a) => a[0] === '--version', respond: dockerVersionOk },
        { when: (a) => a[0] === 'inspect', respond: inspect },
      ],
    });
    const { fn, calls: httpCalls } = mockFetch(() => new Response('ok', { status: 200 }));
    const result = provisionBlazegraphDocker({
      namespace: 'mynode', docker: runner, fetch: fn, isPortFree: async () => true, log: () => {},
    });
    return { result, calls, httpCalls };
  }

  it.each([
    ['every IPv4 interface', [{ HostIp: '0.0.0.0', HostPort: '9999' }], '0.0.0.0:9999'],
    ['every interface (an empty HostIp)', [{ HostIp: '', HostPort: '9999' }], '0.0.0.0:9999'],
    ['every IPv6 interface, beside loopback', [{ HostIp: '127.0.0.1', HostPort: '9999' }, { HostIp: '::', HostPort: '9999' }], '[::]:9999'],
    ['a LAN address', [{ HostIp: '192.168.1.20', HostPort: '9999' }], '192.168.1.20:9999'],
  ])('refuses a running container published on %s, and uses none of it', async (_where, bindings, listed) => {
    const { result, calls, httpCalls } = provision(() => dockerInspectRunning(9999, bindings));
    await expect(result).rejects.toThrow(`beyond this host's loopback interface (${listed})`);
    expect(httpCalls).toEqual([]);
    expect(calls.some((call) => ['run', 'rm', 'start', 'stop'].includes(call[0]!))).toBe(false);
  });

  it('refuses a running container on the host\'s network', async () => {
    const { result, httpCalls } = provision(() => dockerInspectRunning(9999, [], 'host'));
    await expect(result).rejects.toThrow("beyond this host's loopback interface (the host's network)");
    expect(httpCalls).toEqual([]);
  });

  it('refuses a stopped container whose configured ports are beyond loopback, before starting it', async () => {
    const { result, calls } = provision(() => dockerInspectStopped([{ HostIp: '0.0.0.0', HostPort: '9999' }]));
    await expect(result).rejects.toThrow("beyond this host's loopback interface (0.0.0.0:9999)");
    expect(calls.some((call) => call[0] === 'start')).toBe(false);
  });

  it('says how to recreate a container whose journal is in the named volume, and to back up one it cannot confirm', async () => {
    await expect(provision(() => dockerInspectRunning(9999, [{ HostIp: '0.0.0.0', HostPort: '9999' }])).result)
      .rejects.toThrow(/named volume "dkg-blazegraph-mynode-data".*docker rm -f dkg-blazegraph-mynode" and this setup again/s);
    const legacy = (): DockerCommandResult => ({
      stdout: JSON.stringify([{
        State: { Running: true },
        NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '9999' }] } },
      }]),
      stderr: '',
      exitCode: 0,
    });
    const { result, calls } = provision(legacy);
    await expect(result).rejects.toThrow(/Back up its Blazegraph journal first/);
    expect(calls.some((call) => call[0] === 'rm')).toBe(false);
  });

  it('still reuses a container published on loopback only, IPv6 included', async () => {
    const bindings = [{ HostIp: '127.0.0.1', HostPort: '9999' }, { HostIp: '::1', HostPort: '9999' }];
    const { result } = provision(() => dockerInspectRunning(9999, bindings));
    await expect(result).resolves.toMatchObject({ reused: true, port: 9999 });
  });
});

describe('Blazegraph JVM heap rule', () => {
  it('gives the heap 40% of the memory, kept within 2–8 GiB', () => {
    expect(blazegraphHeapMbForMemory(7.5 * GiB)).toBe(3072);
    expect(blazegraphHeapMbForMemory(8 * GiB)).toBe(3277);
    expect(blazegraphHeapMbForMemory(5 * GiB)).toBe(2048);
    expect(blazegraphHeapMbForMemory(4 * GiB)).toBe(BLAZEGRAPH_MIN_HEAP_MB);
    expect(blazegraphHeapMbForMemory(20 * GiB)).toBe(8192);
    expect(blazegraphHeapMbForMemory(32 * GiB)).toBe(BLAZEGRAPH_MAX_HEAP_MB);
    expect([BLAZEGRAPH_MIN_HEAP_MB, BLAZEGRAPH_MAX_HEAP_MB]).toEqual([2048, 8192]);
  });

  it('falls back to the minimum when the memory is unknown', () => {
    for (const bytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(blazegraphHeapMbForMemory(bytes)).toBe(BLAZEGRAPH_MIN_HEAP_MB);
    }
  });

  it('takes DKG_BLAZEGRAPH_HEAP_MB as given, outside 2–8 GiB too', () => {
    expect(parseBlazegraphHeapOverride('6000')).toBe(6000);
    expect(parseBlazegraphHeapOverride('12000')).toBe(12000);
    expect(parseBlazegraphHeapOverride('256')).toBe(256);
    expect(parseBlazegraphHeapOverride(' 4096 ')).toBe(4096);
  });

  it('treats an unset or blank DKG_BLAZEGRAPH_HEAP_MB as not set', () => {
    expect(parseBlazegraphHeapOverride(undefined)).toBeUndefined();
    expect(parseBlazegraphHeapOverride('')).toBeUndefined();
    expect(parseBlazegraphHeapOverride('   ')).toBeUndefined();
  });

  it.each(['6g', '6e3', '0x10', '3.5', '-4', '+4096', '0', '000', 'lots', '9007199254740993'])(
    'refuses DKG_BLAZEGRAPH_HEAP_MB=%s instead of turning it into another heap',
    (value) => {
      expect(() => parseBlazegraphHeapOverride(value)).toThrow(
        `DKG_BLAZEGRAPH_HEAP_MB must be a whole number of MiB above 0, such as 4096; got "${value}".`,
      );
    },
  );

  it('reads the memory Docker reports as a byte count only', () => {
    expect(parseDockerMemTotal('8588804096\n')).toBe(8588804096);
    for (const stdout of ['', 'null', '"8588804096"', '0', '-1', '8.5e9', '<no value>']) {
      expect(parseDockerMemTotal(stdout)).toBeUndefined();
    }
  });

  it('bounds the heap and ends the JVM at its first out-of-memory error', () => {
    expect(blazegraphJavaOptions(3072)).toBe('-Xmx3072m -XX:+ExitOnOutOfMemoryError');
  });
});
