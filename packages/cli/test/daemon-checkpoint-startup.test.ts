import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DkgConfig } from '../src/config.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import { createFakeDaemonAgent, createFakeDaemonHttpServer } from './_helpers/daemon-boot-doubles.js';

const checkpoint = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('../src/daemon/public-checkpoint-agent.js', () => ({ openDaemonCheckpointAgent: checkpoint.open }));
vi.mock('../src/vector-store.js', async original => ({
  ...await original<typeof import('../src/vector-store.js')>(), VectorStore: class {},
}));
import { daemonWiringMocks as mocks, installDaemonLifecycleWiringFixture,
  closeDashboardDbFromAgentCreateArg, runDaemon, runDaemonInner } from './helpers/daemon-lifecycle-wiring.js';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

installDaemonLifecycleWiringFixture();
let agent: ReturnType<typeof createFakeDaemonAgent>;
let session: { agent: typeof agent; complete: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let completion: ReturnType<typeof deferred<{ current: true; assets: number; committed: number }>>;
let graph: ReturnType<typeof deferred<void>>;
let originalSignals: Map<string, Function[]>;
let bootError: unknown;
let boot: Promise<void> | undefined;
let bootSettled: Promise<unknown> | undefined;
let api: ReturnType<typeof createFakeDaemonHttpServer>;
const coverage = { current: true as const, assets: 3, committed: 3 };
const installed = (signal = 'SIGTERM') => process.listeners(signal).filter(fn => !originalSignals.get(signal)!.includes(fn));

beforeEach(async () => {
  originalSignals = new Map(['SIGTERM', 'SIGINT'].map(signal => [signal, process.listeners(signal)]));
  agent = createFakeDaemonAgent(); completion = deferred(); graph = deferred();
  api = createFakeDaemonHttpServer();
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  mocks.createServer.mockImplementation(() => api).mockImplementationOnce(http.createServer);
  mocks.agentCreate.mockResolvedValue(agent);
  mocks.loadNetworkConfig.mockResolvedValue({ networkName: 'Checkpoint startup test', genesisId: 'gnosis-mainnet',
    genesisVersion: 1, relays: [], defaultNodeRole: 'edge' });
  session = { agent, complete: vi.fn(() => completion.promise), dispose: vi.fn(),
    close: vi.fn(async () => { try { await agent.stop(); } finally { await agent.store.close(); } }) };
  checkpoint.open.mockResolvedValue(session);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  boot = undefined; bootSettled = undefined; bootError = undefined;
});

afterEach(async () => {
  completion.resolve(coverage); graph.resolve();
  await bootSettled;
  const stop = installed().at(-1) as (() => Promise<void>) | undefined;
  await stop?.();
  closeDashboardDbFromAgentCreateArg(checkpoint.open.mock.calls[0]?.[0]);
});

const checkpointConfig = (): DkgConfig => ({
    name: 'checkpoint-startup-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
    contextGraphs: ['native-graph'], localBootstrapContextGraphs: ['native-graph'],
    auth: { enabled: false }, promoteQueue: { enabled: false }, publisher: { enabled: false },
    telemetry: { enabled: false, metrics: { collectionEnabled: false } }, autoUpdate: { enabled: false, source: 'monorepo' },
    chain: { type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100', hubAddress: '0x1111111111111111111111111111111111111111' },
    publicSnapshotBootstrap: { version: 1, runtime: { java: process.execPath, jar: '/tmp/checkpoint-fixture.jar', jarSha256: 'a'.repeat(64) },
      source: { contextGraphId: 'native-graph', onChainId: '14', mode: 'core-cache', sourcePolicy: 'DKG_Core_chain_cache', trustedCorePeerIds: [] } },
} as DkgConfig);

function start(foreground = true) {
  return track(runDaemonInner(foreground, checkpointConfig(), Date.now(), resolveShutdownPolicy(undefined)));
}

/** The whole worker, which claims its pid before it boots, from the config in its home. */
async function startWorker(config: DkgConfig) {
  await writeFile(join(process.env.DKG_HOME!, 'config.json'), JSON.stringify(config));
  track(runDaemon(false));
}

function track(booting: Promise<void>) {
  boot = booting;
  bootSettled = boot.catch(error => { bootError = error; });
  return boot;
}

it('keeps the real daemon at HTTP 503 until coverage, then hands the same port to its API', async () => {
  start();
  await expect.poll(() => { if (bootError) throw bootError; return session.complete.mock.calls.length; }).toBe(1);
  const port = Number(await readFile(join(process.env.DKG_HOME!, 'api.port'), 'utf8'));
  const response = await fetch(`http://127.0.0.1:${port}/api/status`);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ ready: false, state: 'public-bootstrap-starting' });
  expect(api.listen).not.toHaveBeenCalled();
  completion.resolve(coverage); await boot;
  expect(api.listen).toHaveBeenCalledWith(port, '127.0.0.1', expect.any(Function));
  expect(installed('SIGINT')).toHaveLength(1); expect(installed()).toHaveLength(1);
  expect(session.close).not.toHaveBeenCalled();
});

it('rejects failed coverage and closes the startup listener and owned agent before returning', async () => {
  start(); await expect.poll(() => { if (bootError) throw bootError; return session.complete.mock.calls.length; }).toBe(1);
  const port = Number(await readFile(join(process.env.DKG_HOME!, 'api.port'), 'utf8'));
  completion.reject(new Error('coverage failed'));
  await expect(boot).rejects.toThrow('coverage failed');
  expect(agent.store.close).toHaveBeenCalled(); expect(session.dispose).toHaveBeenCalled();
  await expect(fetch(`http://127.0.0.1:${port}/api/status`)).rejects.toThrow();
  expect(api.listen).not.toHaveBeenCalled(); expect(installed()).toHaveLength(0);
});

it('closes the owned checkpoint session when daemon network startup fails', async () => {
  agent.start.mockRejectedValueOnce(new Error('network startup failed'));
  await expect(start()).rejects.toThrow('network startup failed');
  expect(session.close).toHaveBeenCalledTimes(1);
  expect(api.listen).not.toHaveBeenCalled(); expect(installed()).toHaveLength(0);
});

it('persists preparation failure before retiring the detached daemon log writer', async () => {
  const failure = new Error('No compatible public checkpoint core; use incremental recovery');
  checkpoint.open.mockRejectedValueOnce(failure);
  await expect(start(false)).rejects.toBe(failure);
  const log = await readFile(join(process.env.DKG_HOME!, 'daemon.log'), 'utf8');
  expect(log).toContain('[startup] Failed: No compatible public checkpoint core; use incremental recovery');
  expect(api.listen).not.toHaveBeenCalled();
  expect(installed()).toHaveLength(0);
});

it('waits for a session acquired during interruption and closes it exactly once', async () => {
  const acquired = deferred<typeof session>();
  checkpoint.open.mockReturnValueOnce(acquired.promise);
  start();
  await expect.poll(() => checkpoint.open.mock.calls.length).toBe(1);
  const handler = installed()[0] as () => Promise<void>;
  const interrupt = handler();
  expect(handler()).toBe(interrupt);
  expect(process.exit).not.toHaveBeenCalled();
  acquired.resolve(session);
  await interrupt; await expect(boot).rejects.toThrow('Checkpoint startup interrupted');
  expect(session.close).toHaveBeenCalledTimes(1);
  expect(vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(api.listen).not.toHaveBeenCalled();
});

it.each(['SIGTERM', 'SIGINT'])('owns %s after checkpoint completion while later daemon startup is blocked', async signal => {
  agent.ensureContextGraphLocal.mockImplementation(() => graph.promise);
  completion.resolve(coverage); start();
  await expect.poll(() => { if (bootError) throw bootError; return agent.ensureContextGraphLocal.mock.calls.length; }).toBe(1);
  const handlers = installed(signal);
  expect(handlers).toHaveLength(1);
  await (handlers[0] as () => Promise<void>)();
  expect(agent.store.close).toHaveBeenCalled();
  expect(vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  graph.resolve(); await expect(boot).rejects.toThrow('Checkpoint startup interrupted');
  expect(api.listen).not.toHaveBeenCalled();
});

it.each(['SIGTERM', 'SIGINT'])('ends a worker that is still starting with exit code 0 on %s, and not as a crash', async signal => {
  const creating = deferred<typeof agent>();
  mocks.agentCreate.mockReturnValueOnce(creating.promise);
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  const pid = join(process.env.DKG_HOME!, 'daemon.pid');
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return mocks.agentCreate.mock.calls.length; }).toBe(1);
  expect(existsSync(pid)).toBe(true);
  const handlers = installed(signal);
  expect(handlers).toHaveLength(1);
  handlers[0]();
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(existsSync(pid)).toBe(false);
  creating.reject(new Error('the process would have ended'));
  await bootSettled;
  expect(installed(signal)).toHaveLength(0);
});

it('hands the signals to the graceful shutdown once the worker has started', async () => {
  mocks.agentCreate.mockResolvedValueOnce(agent);
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await boot;
  expect(installed('SIGINT')).toHaveLength(1);
  const handlers = installed();
  expect(handlers).toHaveLength(1);
  await handlers[0]();
  expect(agent.stop).toHaveBeenCalled();
  expect(vi.mocked(process.exit).mock.calls).toEqual([[0]]);
});

it('shuts down in process, without a signal to itself, when the API is asked to stop the node', async () => {
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  mocks.createServer.mockReset().mockImplementation(http.createServer);
  Object.assign(agent, { resolveAgentAddress: () => '0x00000000000000000000000000000000000000a1' });
  const kill = vi.spyOn(process, 'kill');
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await boot;
  const port = Number(await readFile(join(process.env.DKG_HOME!, 'api.port'), 'utf8'));
  const response = await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST' });
  expect(response.status).toBe(200);
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(agent.stop).toHaveBeenCalled();
  expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
});

/** What `dkg stop` leaves for a worker that has no API to ask. Nothing here signals the process. */
const requestStop = (pid = process.pid) => writeFile(join(process.env.DKG_HOME!, 'stop-request'), String(pid));

it('ends a worker that finds a stop request for it while it is starting', async () => {
  const creating = deferred<typeof agent>();
  mocks.agentCreate.mockReturnValueOnce(creating.promise);
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return mocks.agentCreate.mock.calls.length; }).toBe(1);
  await requestStop(process.pid + 1);
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect(process.exit).not.toHaveBeenCalled();

  await requestStop();
  await expect.poll(() => vi.mocked(process.exit).mock.calls, { timeout: 5_000 }).toEqual([[0]]);
  // The supervisor has to find it too: a worker that was about to restart does not end with 0.
  expect(existsSync(join(process.env.DKG_HOME!, 'stop-request'))).toBe(true);
  creating.reject(new Error('the process would have ended'));
  await bootSettled;
});

/** A worker whose agent is up and may hold writes that its store has not saved, but whose start is not over. */
async function startUntilAgentStarts() {
  const starting = deferred<undefined>();
  agent.start.mockReturnValueOnce(starting.promise);
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return agent.start.mock.calls.length; }).toBe(1);
  return starting;
}

it('stops the agent of a worker that is still starting, and closes its store, before the worker ends', async () => {
  const starting = await startUntilAgentStarts();
  const stopping = deferred<undefined>();
  agent.stop.mockReturnValueOnce(stopping.promise);
  installed()[0]();
  await expect.poll(() => agent.stop.mock.calls.length).toBe(1);

  // A start that fails because its agent stops must not end the process first, and with exit code 1.
  starting.reject(new Error('the agent was stopped'));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(bootError).toBeUndefined();
  expect(process.exit).not.toHaveBeenCalled();

  stopping.resolve(undefined);
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  // `stop` does nothing for an agent that has not started, so the store is closed on its own.
  expect(agent.store.close).toHaveBeenCalledTimes(1);
});

it('ends a worker that is still starting at the shutdown deadline when its agent does not stop', async () => {
  vi.stubEnv('DKG_SHUTDOWN_HARD_TIMEOUT_MS', '5000');
  try {
    const starting = await startUntilAgentStarts();
    const stopping = deferred<undefined>();
    agent.stop.mockReturnValueOnce(stopping.promise);
    installed()[0]();
    // 100: stopped, but its shutdown did not finish. The supervisor starts no other worker.
    await expect.poll(() => vi.mocked(process.exit).mock.calls, { timeout: 8_000 }).toEqual([[100]]);
    expect(existsSync(join(process.env.DKG_HOME!, 'daemon.pid'))).toBe(false);
    stopping.resolve(undefined); starting.reject(new Error('the process would have ended'));
  } finally {
    vi.unstubAllEnvs();
  }
}, 15_000);

it.each([
  ['removes the API port that an interrupted checkpoint start had published', undefined, false],
  ['leaves an API port alone that belongs to another worker by then', String(process.pid + 1), true],
])('%s', async (_label, otherOwner, remains) => {
  await startWorker(checkpointConfig());
  await expect.poll(() => { if (bootError) throw bootError; return session.complete.mock.calls.length; }).toBe(1);
  const port = join(process.env.DKG_HOME!, 'api.port');
  expect(existsSync(port)).toBe(true);
  if (otherOwner !== undefined) await writeFile(join(process.env.DKG_HOME!, 'daemon.pid'), otherOwner);
  for (const handler of installed()) handler();
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(session.close).toHaveBeenCalledTimes(1);
  expect(existsSync(port)).toBe(remains);
  completion.reject(new Error('the process would have ended'));
});

it('interrupts a checkpoint start on a stop request, and closes its session first', async () => {
  const acquired = deferred<typeof session>();
  checkpoint.open.mockReturnValueOnce(acquired.promise);
  await startWorker(checkpointConfig());
  await expect.poll(() => { if (bootError) throw bootError; return checkpoint.open.mock.calls.length; }).toBe(1);
  await requestStop();
  await expect.poll(() => checkpoint.open.mock.calls[0][3].aborted, { timeout: 5_000 }).toBe(true);
  expect(process.exit).not.toHaveBeenCalled();
  acquired.resolve(session);
  await bootSettled;
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(session.close).toHaveBeenCalledTimes(1);
});

it('finishes the shutdown it is in when another stop request comes', async () => {
  const stopping = deferred<void>();
  agent.stop.mockReturnValueOnce(stopping.promise);
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await boot;
  const shutdown = installed()[0]();
  await expect.poll(() => agent.stop.mock.calls.length).toBe(1);
  expect(existsSync(join(process.env.DKG_HOME!, 'api.port'))).toBe(false);

  await requestStop();
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect(process.exit).not.toHaveBeenCalled();
  expect(agent.stop).toHaveBeenCalledTimes(1);

  stopping.resolve();
  await shutdown;
  expect(vi.mocked(process.exit).mock.calls).toEqual([[0]]);
});

it('shuts down gracefully on a stop request that was left just before the worker was up', async () => {
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await boot;
  await requestStop();
  await expect.poll(() => vi.mocked(process.exit).mock.calls, { timeout: 5_000 }).toEqual([[0]]);
  expect(agent.stop).toHaveBeenCalled();
});

it('leaves an interrupted checkpoint start to close its session before the worker ends', async () => {
  const acquired = deferred<typeof session>();
  checkpoint.open.mockReturnValueOnce(acquired.promise);
  await startWorker(checkpointConfig());
  await expect.poll(() => { if (bootError) throw bootError; return checkpoint.open.mock.calls.length; }).toBe(1);
  const interrupted = Promise.all(installed().map(handler => handler()));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(process.exit).not.toHaveBeenCalled();
  acquired.resolve(session);
  await interrupted; await bootSettled;
  expect(session.close).toHaveBeenCalledTimes(1);
  expect(vi.mocked(process.exit).mock.calls).toEqual([[0]]);
});
