import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFile, utimes, writeFile } from 'node:fs/promises';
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
/** Settles what a test still holds up, so that its worker is over before the next one. */
let letGo: Array<() => void> = [];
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
  boot = undefined; bootSettled = undefined; bootError = undefined; letGo = [];
});

afterEach(async () => {
  completion.resolve(coverage); graph.resolve();
  for (const settle of letGo) settle();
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

it('removes at its start what a save of the config left behind when its process was killed', async () => {
  const leftover = join(process.env.DKG_HOME!, 'config.json.tmp.4242.mb3k2a1z');
  await writeFile(leftover, '{');
  const hoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
  await utimes(leftover, hoursAgo, hoursAgo);
  await startWorker(checkpointConfig());
  await expect.poll(() => { if (bootError) throw bootError; return session.complete.mock.calls.length; }).toBe(1);
  expect(existsSync(leftover)).toBe(false);
  expect(existsSync(join(process.env.DKG_HOME!, 'config.json'))).toBe(true);
  completion.resolve(coverage); await boot;
});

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

/** A worker whose agent is being created, which opens its store and may be in the middle of a migration there. */
async function startUntilAgentIsCreated() {
  const creating = deferred<typeof agent>();
  mocks.agentCreate.mockReturnValueOnce(creating.promise);
  letGo.push(() => creating.reject(new Error('the process would have ended')));
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return mocks.agentCreate.mock.calls.length; }).toBe(1);
  return creating;
}

/** Long enough for whatever does not wait for the promise under test to have happened. */
const moment = () => new Promise(resolve => setTimeout(resolve, 200));

it.each(['SIGTERM', 'SIGINT'])('ends a worker that is still starting with exit code 0 on %s, and not as a crash', async signal => {
  const creating = await startUntilAgentIsCreated();
  const pid = join(process.env.DKG_HOME!, 'daemon.pid');
  expect(existsSync(pid)).toBe(true);
  const handlers = installed(signal);
  expect(handlers).toHaveLength(1);
  handlers[0]();
  await moment();
  expect(process.exit).not.toHaveBeenCalled();
  // It has nothing left to write once it has failed, and there is no agent to put away.
  creating.reject(new Error('the store could not be opened'));
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(existsSync(pid)).toBe(false);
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
  const creating = await startUntilAgentIsCreated();
  const noticed = vi.fn();
  process.once('SIGTERM', noticed);
  try {
    await requestStop(process.pid + 1);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(noticed).not.toHaveBeenCalled();

    await requestStop();
    await expect.poll(() => noticed.mock.calls.length, { timeout: 5_000 }).toBe(1);
  } finally {
    process.removeListener('SIGTERM', noticed);
  }
  creating.reject(new Error('the store could not be opened'));
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  // The supervisor has to find it too: a worker that was about to restart does not end with 0.
  expect(existsSync(join(process.env.DKG_HOME!, 'stop-request'))).toBe(true);
  await bootSettled;
});

const networkIs = (state: 'up' | 'down') => Object.assign(agent.node, { isStarted: state === 'up' });

/**
 * A worker whose agent is starting. It writes to its store before its network is up, and does nothing on `stop`
 * then. Once the network is up, it may hold writes that its store has not saved.
 */
async function startUntilAgentStarts(network: 'up' | 'down') {
  const starting = deferred<undefined>();
  networkIs(network);
  agent.start.mockReturnValueOnce(starting.promise);
  letGo.push(() => starting.reject(new Error('the process would have ended')));
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return agent.start.mock.calls.length; }).toBe(1);
  return starting;
}

it.each([
  ['is being created', 'waits', async () => {
    const creating = await startUntilAgentIsCreated();
    // `process.exit` does nothing here, so the start goes on once the worker "has ended".
    agent.configurePromoteQueue.mockImplementationOnce(() => { throw new Error('the process would have ended'); });
    return () => creating.resolve(agent);
  }],
  ['has no network yet', 'waits', async () => {
    await startUntilAgentStarts('down');
    // Its start is not over then, and can still take long.
    return () => { networkIs('up'); };
  }],
  ['fails to start before it has a network', 'waits', async () => {
    const starting = await startUntilAgentStarts('down');
    return () => starting.reject(new Error('the store could not be migrated'));
  }],
  ['is still starting with its network up', 'does not wait', async () => {
    const starting = await startUntilAgentStarts('up');
    // A start that fails because its agent stops must not end the process first, and with exit code 1.
    return () => starting.reject(new Error('the agent was stopped'));
  }],
  ['gets to the end of its start meanwhile', 'does not wait', async () => {
    const starting = await startUntilAgentStarts('up');
    return () => starting.resolve(undefined);
  }],
])('stops the agent, then closes its store, and only then ends a worker whose agent %s, and %s for that', async (_phase, waits, startUntil) => {
  const goOn = await startUntil();
  const stopping = deferred<undefined>(), closing = deferred<undefined>();
  agent.stop.mockReturnValueOnce(stopping.promise);
  agent.store.close.mockReturnValueOnce(closing.promise);
  letGo.push(() => { stopping.resolve(undefined); closing.resolve(undefined); });
  const configured = agent.configurePromoteQueue.mock.calls.length;
  installed()[0]();
  await moment();
  // An agent that cannot be stopped yet is not left in the middle of a write either.
  expect(agent.stop).toHaveBeenCalledTimes(waits === 'waits' ? 0 : 1);
  expect(agent.store.close).not.toHaveBeenCalled();
  expect(process.exit).not.toHaveBeenCalled();

  goOn();
  await expect.poll(() => agent.stop.mock.calls.length).toBe(1);
  await moment();
  expect(agent.store.close).not.toHaveBeenCalled();
  // The start does not go on with an agent that is being put away, and does not fail before the worker ends.
  expect(agent.configurePromoteQueue).toHaveBeenCalledTimes(configured);
  expect(agent.ensureContextGraphLocal).not.toHaveBeenCalled();
  expect(bootError).toBeUndefined();

  stopping.resolve(undefined);
  // `stop` does nothing for an agent that has not started, so the store is closed on its own.
  await expect.poll(() => agent.store.close.mock.calls.length).toBe(1);
  await moment();
  expect(process.exit).not.toHaveBeenCalled();

  closing.resolve(undefined);
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(agent.store.close).toHaveBeenCalledTimes(1);
});

/** A worker whose store answers, but not at first the question which node it belongs to. */
async function startWithSilentStoreTag() {
  mocks.checkOrSetStoreIdentity.mockResolvedValueOnce(
    { ok: false, action: 'transport-error', error: 'identity SELECT failed: This operation was aborted', timedOut: true });
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker({ ...config, store: { backend: 'blazegraph', options: { url: 'http://127.0.0.1:1/sparql' } } } as DkgConfig);
  await expect.poll(() => { if (bootError) throw bootError; return mocks.checkOrSetStoreIdentity.mock.calls.length; }).toBe(1);
  await moment();
}

it('creates the agent once a store that was slow has said which node it belongs to', async () => {
  await startWithSilentStoreTag();
  expect(mocks.agentCreate).not.toHaveBeenCalled();

  await boot;

  expect(mocks.checkOrSetStoreIdentity).toHaveBeenCalledTimes(2);
  expect(agent.start).toHaveBeenCalledTimes(1);
  expect(process.exit).not.toHaveBeenCalled();
});

it('ends a worker that waits for the tag of its store with exit code 0 on a stop, and not as a crash', async () => {
  await startWithSilentStoreTag();

  installed()[0]();

  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  await expect.poll(() => bootError).toMatchObject({ message: 'The node was asked to stop while it was starting' });
  expect(mocks.checkOrSetStoreIdentity).toHaveBeenCalledTimes(1);
  expect(mocks.agentCreate).not.toHaveBeenCalled();
});

it('ends a start that waits for a slow store as soon as the node is asked to stop', async () => {
  networkIs('down');
  // `stop` does nothing for an agent that has not started. Only the signal ends this start.
  agent.stop.mockResolvedValueOnce(undefined);
  agent.start.mockImplementationOnce((options?: { signal?: AbortSignal }) => new Promise<undefined>((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
    letGo.push(() => reject(new Error('the process would have ended')));
  }));
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return agent.start.mock.calls.length; }).toBe(1);
  await moment();
  expect(process.exit).not.toHaveBeenCalled();

  installed()[0]();

  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(agent.store.close).toHaveBeenCalledTimes(1);
  expect(agent.ensureContextGraphLocal).not.toHaveBeenCalled();
  expect(await readFile(join(process.env.DKG_HOME!, 'daemon.log'), 'utf8')).toMatch(
    /Asked to stop while starting[^]*\[startup\] Failed: The node was asked to stop while it was starting/,
  );
});

it('does not start the agent after a stop that came just before', async () => {
  const stopping = deferred<undefined>();
  agent.stop.mockReturnValueOnce(stopping.promise);
  letGo.push(() => stopping.resolve(undefined));
  // The start calls this between the last thing it waits for and `agent.start()`.
  agent.onChat.mockImplementationOnce(() => { installed()[0](); });
  agent.start.mockRejectedValueOnce(new Error('the process would have ended'));
  const { publicSnapshotBootstrap: _checkpoint, ...config } = checkpointConfig();
  await startWorker(config);
  await expect.poll(() => { if (bootError) throw bootError; return agent.stop.mock.calls.length; }).toBe(1);
  await moment();
  expect(agent.start).not.toHaveBeenCalled();
  stopping.resolve(undefined);
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
});

it('leaves the store of an agent open that did not come to rest', async () => {
  await startUntilAgentStarts('up');
  agent.stop.mockRejectedValueOnce(new Error('writes are still under way'));
  installed()[0]();
  await expect.poll(() => vi.mocked(process.exit).mock.calls).toEqual([[0]]);
  expect(agent.store.close).not.toHaveBeenCalled();
  expect(await readFile(join(process.env.DKG_HOME!, 'daemon.log'), 'utf8'))
    .toContain('[shutdown] Agent cleanup error: writes are still under way');
});

it.each([
  ['is not created', 0, () => startUntilAgentIsCreated()],
  ['does not get its network up', 0, () => startUntilAgentStarts('down')],
  ['does not stop', 1, async () => {
    await startUntilAgentStarts('up');
    const stopping = deferred<undefined>();
    agent.stop.mockReturnValueOnce(stopping.promise);
    letGo.push(() => stopping.resolve(undefined));
  }],
])('ends a worker that is still starting at the shutdown deadline when its agent %s', async (_label, stops, startUntil) => {
  vi.stubEnv('DKG_SHUTDOWN_HARD_TIMEOUT_MS', '5000');
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await startUntil();
    installed()[0]();
    // 100: stopped, but its shutdown did not finish. The supervisor starts no other worker.
    await expect.poll(() => vi.mocked(process.exit).mock.calls, { timeout: 8_000 }).toEqual([[100]]);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('[shutdown-timeout] cleanup exceeded 5000ms; forcing exit.'));
    expect(existsSync(join(process.env.DKG_HOME!, 'daemon.pid'))).toBe(false);
    // Whatever still writes keeps its store until the end.
    expect(agent.stop).toHaveBeenCalledTimes(stops);
    expect(agent.store.close).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    warned.mockRestore();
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

it('closes the session of an interrupted checkpoint start only once the network of its agent is up', async () => {
  const starting = deferred<undefined>();
  networkIs('down');
  agent.start.mockReturnValueOnce(starting.promise);
  letGo.push(() => starting.reject(new Error('the process would have ended')));
  await startWorker(checkpointConfig());
  await expect.poll(() => { if (bootError) throw bootError; return agent.start.mock.calls.length; }).toBe(1);
  for (const handler of installed()) handler();
  await moment();
  expect(session.close).not.toHaveBeenCalled();
  networkIs('up');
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
