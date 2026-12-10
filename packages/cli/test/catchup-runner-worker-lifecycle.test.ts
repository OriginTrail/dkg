import { sharedMemoryExecutionFromTestConvenienceMethods } from './_helpers/shared-memory-execution.js';
import { catchupReadinessResult } from './_helpers/catchup-readiness-fixtures.js';
// The daemon's subscribe job awaits `catchupRunner.run(...)` in a
// fire-and-forget async IIFE with no timeout of its own. `close()` terminates
// the Worker, and a terminated worker emits 'exit' — never 'error' — so before
// this fix a pending run promise was simply never settled and the job stayed
// `running` with no `finishedAt` for the rest of the process's life. Issue #2006
// makes that reachable routinely, because a walk can be in flight much longer.
//
// `node:worker_threads` is mocked with a minimal fake Worker rather than
// spawning a real thread: nesting a real worker inside vitest's multi-file pool
// does not boot reliably, and the contract under test is this file's own
// handler wiring, not Node's (documented) 'exit'-on-terminate behaviour.
import { describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED } from '@origintrail-official/dkg-core';

type Listener = (...args: unknown[]) => void;

const workerControl = vi.hoisted(() => {
  const state = {
    listeners: new Map<string, Listener[]>(),
    posted: [] as unknown[],
    terminated: false,
    options: undefined as { env?: NodeJS.ProcessEnv } | undefined,
  };
  class FakeWorker {
    constructor(_path: string, options?: { env?: NodeJS.ProcessEnv }) {
      state.options = options;
      state.listeners.clear();
      state.posted.length = 0;
      state.terminated = false;
    }

    on(event: string, listener: Listener) {
      const existing = state.listeners.get(event) ?? [];
      existing.push(listener);
      state.listeners.set(event, existing);
    }

    /** Test-only: deliver a message as if the worker had sent it. */
    static emitToRunner(message: unknown) {
      for (const listener of state.listeners.get('message') ?? []) listener(message);
    }

    /** Test-only: raise an arbitrary worker event (`error`, `exit`, …). */
    static emitEvent(event: string, ...args: unknown[]) {
      for (const listener of state.listeners.get(event) ?? []) listener(...args);
    }

    postMessage(message: unknown) {
      state.posted.push(message);
    }

    async terminate() {
      state.terminated = true;
      // Node emits 'exit' for a terminated worker, with code 1. It does NOT
      // emit 'error' — which is exactly why the 'exit' handler is needed.
      for (const listener of state.listeners.get('exit') ?? []) listener(1);
      return 1;
    }
  }
  return { state, FakeWorker };
});

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: workerControl.FakeWorker,
}));

const { createCatchupRunner } = await import('../src/catchup-runner.js');
// The real admission predicate, so bridge doubles select through the agent's
// own filter rather than a test copy of it.
const { DKGAgent: RealDKGAgent } = await import('@origintrail-official/dkg-agent');
// The error the agent's selected-lane recovery lease throws when it is refused.
const { Rfc64SwmRecoveryTargetRevokedErrorV1 } = await import(
  '@origintrail-official/dkg-agent/dist/dkg-agent-rfc64-swm-recovery-runtime.js'
);

const stubAgent = { createSharedMemoryCatchupSession: RealDKGAgent.prototype.createSharedMemoryCatchupSession,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ active: true, lane: 'selected-public' }),
      canUseLegacySharedMemorySyncForContextGraphV1: async () => false,
      syncSharedMemoryFromPeerDetailedExecution: sharedMemoryExecutionFromTestConvenienceMethods, prepareContextGraphCatchupMetadata: async () => 'already-confirmed' } as unknown as DKGAgent;

/** Fail fast on a regression: an unsettled run must not burn the test timeout. */
function withinTick<T>(promise: Promise<T>): Promise<T | 'still-pending'> {
  return Promise.race([
    promise,
    new Promise<'still-pending'>((resolve) => { setTimeout(() => resolve('still-pending'), 500); }),
  ]);
}

describe('WorkerCatchupRunner lifecycle', () => {
  it('prepares on the host before dispatch and never clones its admission evidence into the worker', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const prepare = vi.fn(async () => { await held; return 'already-confirmed' as const; });
    const runner = createCatchupRunner({ ...stubAgent, prepareContextGraphCatchupMetadata: prepare });
    const authority = { outcome: 'allowed', grantScope: 'public', source: 'system', reason: 'test', metadataBootstrap: 'eligible' } as const;
    const run = runner.run({ contextGraphId: 'cg-preparation', includeSharedMemory: false, admissionAuthority: authority });
    expect(prepare).toHaveBeenCalledWith('cg-preparation', authority, expect.any(AbortSignal));
    expect(workerControl.state.posted).toEqual([]);
    release(); await new Promise(resolve => setImmediate(resolve));
    const message = workerControl.state.posted[0] as { runId: number; request: Record<string, unknown> };
    expect(message.request.contextGraphId).toBe('cg-preparation');
    expect(message.request).not.toHaveProperty('admissionAuthority');
    workerControl.FakeWorker.emitToRunner({ type: 'run-result', runId: message.runId, result: catchupReadinessResult() });
    await run; await runner.close();
  });

  it('owns a separate session for concurrent jobs and closes only the completed job', async () => {
    const sessions: Array<{ begin: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const create = vi.fn(() => {
      const session = { begin: vi.fn(), run: vi.fn(async () => ({ kind: 'ordinary-shared-memory', shared: {} })), close: vi.fn() };
      sessions.push(session); return session;
    });
    const runner = createCatchupRunner({ ...stubAgent, createSharedMemoryCatchupSession: create } as unknown as DKGAgent);
    const first = runner.run({ contextGraphId: 'same-cg', includeSharedMemory: true });
    const second = runner.run({ contextGraphId: 'same-cg', includeSharedMemory: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessions).toHaveLength(2);
    for (const runId of [1, 0]) workerControl.FakeWorker.emitToRunner({
      type: 'invoke', runId, invokeId: runId, method: 'syncSharedMemory', args: ['peer', 'same-cg', 2000, 'catchup-foreground'],
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessions[0].run).toHaveBeenCalledOnce(); expect(sessions[1].run).toHaveBeenCalledOnce();
    workerControl.FakeWorker.emitToRunner({ type: 'run-result', runId: 1, result: catchupReadinessResult() });
    await second;
    expect(sessions[1].close).toHaveBeenCalledOnce(); expect(sessions[0].close).not.toHaveBeenCalled();
    workerControl.FakeWorker.emitToRunner({ type: 'invoke', runId: 1, invokeId: 3, method: 'syncSharedMemory', args: [] });
    await new Promise(resolve => setImmediate(resolve));
    expect(workerControl.state.posted).toContainEqual(expect.objectContaining({ invokeId: 3, error: 'Catch-up invocation has no active run' }));
    const failed = first.catch(error => error); await runner.close();
    expect(await failed).toBeInstanceOf(Error); expect(sessions[0].close).toHaveBeenCalled();
  });

  it('starts the worker with the environment that keeps the native addon out of the thread', async () => {
    const runner = createCatchupRunner(stubAgent);
    expect(workerControl.state.options?.env?.WS_NO_BUFFER_UTIL).toBe('1');
    await runner.close();
  });

  it('rejects an in-flight run when the worker exits instead of leaving it pending forever', async () => {
    const runner = createCatchupRunner(stubAgent);
    const run = runner.run({ contextGraphId: 'cg-hang', includeSharedMemory: false });
    await new Promise(resolve => setImmediate(resolve));
    const settled = run.then(() => 'resolved' as const, (error: Error) => error);

    // The run was dispatched and is awaiting a `run-result` that will never come.
    expect(workerControl.state.posted).toHaveLength(1);
    expect(workerControl.state.posted[0]).toMatchObject({ type: 'run' });

    await runner.close();

    const outcome = await withinTick(settled);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('exited');
  });

  it('fails a run started after the worker died instead of posting into the void', async () => {
    // The pending-run case alone is not enough: the runner is constructed once
    // per daemon, and `postMessage` to a dead worker neither throws nor
    // delivers, so without the latch every LATER subscribe hung too.
    const runner = createCatchupRunner(stubAgent);
    workerControl.FakeWorker.emitEvent('exit', 1);
    const postedBeforeLaterRun = workerControl.state.posted.length;

    const later = runner.run({ contextGraphId: 'cg-later', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);

    const outcome = await withinTick(later);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('exited');
    // …and it must not have queued work onto the dead worker.
    expect(workerControl.state.posted).toHaveLength(postedBeforeLaterRun);
    await runner.close();
  });

  it('latches a worker `error` for the in-flight run AND every later one', async () => {
    // Node usually emits `exit` after `error`, so the exit tests cover many real
    // crashes indirectly — but the `error` handler moved from a one-off pending
    // rejection to the shared latch, and nothing pinned that. Restoring the old
    // behaviour would let a LATER subscribe post into a dead worker again, which
    // is the half of #2006's hang that made every subsequent job stick at
    // `running`.
    const runner = createCatchupRunner(stubAgent);
    const inFlight = runner.run({ contextGraphId: 'cg-crash', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    await new Promise(resolve => setImmediate(resolve));
    expect(workerControl.state.posted).toHaveLength(1);

    workerControl.FakeWorker.emitEvent('error', new Error('boom'));

    const first = await withinTick(inFlight);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toContain('boom');

    // The latch, not just this run: a later run must fail fast…
    const postedBeforeLater = workerControl.state.posted.length;
    const later = runner.run({ contextGraphId: 'cg-after-crash', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    const second = await withinTick(later);
    expect(second).toBeInstanceOf(Error);
    // …and must not have queued work onto the dead worker.
    expect(workerControl.state.posted).toHaveLength(postedBeforeLater);
  });

  it('rejects every pending run exactly once', async () => {
    const runner = createCatchupRunner(stubAgent);
    const first = runner.run({ contextGraphId: 'cg-a', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    const second = runner.run({ contextGraphId: 'cg-b', includeSharedMemory: true })
      .then(() => 'resolved' as const, (error: Error) => error);

    await vi.waitFor(() => expect(workerControl.state.posted).toHaveLength(2));
    expect(workerControl.state.posted).toEqual([expect.objectContaining({ type: 'run' }), expect.objectContaining({ type: 'run' })]);
    await runner.close();
    // A second close (or a late 'error' after 'exit') must not double-settle.
    await runner.close();

    await expect(withinTick(Promise.all([first, second])))
      .resolves.toEqual([expect.objectContaining({ message: expect.stringContaining('exited') }), expect.objectContaining({ message: expect.stringContaining('exited') })]);
  });
});

/**
 * The parent-side bridge (`WorkerCatchupRunner.invokeAgent`) is the boundary
 * every worker-impl test stubs out — those tests supply `authoritativePeerId`
 * and observe `source` themselves, so a regression HERE would leave them green
 * while production early-stopped on a stale bootstrap hint or reported
 * foreground catch-up as `unspecified` in scheduler diagnostics.
 *
 * NOTE on the authoritative cases below: they stub `resolveSyncPeerWithProvenance`
 * to return `provenance: 'metadata'`, which the real resolver no longer returns
 * for ANY input (`e7f46dca2`). They pin that the bridge PROPAGATES an authority
 * faithfully — that `authoritativeSyncPeerId` is the single definition of who
 * may end a walk, and that the bridge does not invent one from a bootstrap hint.
 * They are not evidence that an authority is ever produced. See #2018.
 */
describe('WorkerCatchupRunner agent bridge', () => {
  function bridgeAgent(overrides: Record<string, unknown> = {}) {
    const calls: Record<string, unknown[][]> = { durable: [], shared: [], selectedShared: [] };
    let resolutionCalls = 0;
    const agent = {
      createSharedMemoryCatchupSession: RealDKGAgent.prototype.createSharedMemoryCatchupSession,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ active: true, lane: 'selected-public' }),
      canUseLegacySharedMemorySyncForContextGraphV1: async () => false,
      syncSharedMemoryFromPeerDetailedExecution: sharedMemoryExecutionFromTestConvenienceMethods,
      prepareContextGraphCatchupMetadata: async () => 'already-confirmed',
      attemptDurableSyncFromPeer: async (...args: unknown[]) => {
        calls.durable.push(args);
        return { kind: 'attempted', result: {} };
      },
      isPrivateContextGraph: async () => false,
      resolveSyncPeerWithProvenance: async () => {
        resolutionCalls += 1;
        return { peerId: 'peer-hint', provenance: 'bootstrap-hint' };
      },
      ensurePeerConnected: async () => {},
      primeCatchupConnections: async () => {},
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
      listAdmittedConnectedPeers: RealDKGAgent.prototype.listAdmittedConnectedPeers,
      ensurePeerAdmittedForRecovery: async () => true,
      node: { libp2p: { getConnections: () => [] } },
      syncFromPeerDetailed: async (...args: unknown[]) => {
        calls.durable.push(args);
        return {};
      },
      syncSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.shared.push(args);
        return {};
      },
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        return { kind: 'selected-shared-memory', shared: {}, scopeComplete: true };
      },
      ...overrides,
    };
    return {
      agent: agent as unknown as DKGAgent,
      calls,
      resolutionCalls: () => resolutionCalls,
    };
  }

  /** Drive one `invoke` through the real bridge and return what it posted back. */
  async function invokeThroughBridge(agent: DKGAgent, method: string, args: unknown[]) {
    const runner = createCatchupRunner(agent);
    const pending = runner.run({ contextGraphId: 'fixture', includeSharedMemory: true }).catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    const before = workerControl.state.posted.length;
    workerControl.FakeWorker.emitToRunner({ type: 'invoke', runId: 0, invokeId: 1, method, args });
    for (let i = 0; i < 50 && workerControl.state.posted.length === before; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const answer = workerControl.state.posted.at(-1) as { result?: any; error?: string };
    workerControl.FakeWorker.emitToRunner({ type: 'run-result', runId: 0, result: {} });
    await pending;
    return answer;
  }

  it('does not report a bootstrap-hint peer as the catch-up authority', async () => {
    const { agent, resolutionCalls } = bridgeAgent();
    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-hint']);

    // The hint still ranks the walk…
    expect(posted.result.preferredPeerId).toBe('peer-hint');
    // …but must not be handed to the worker as an authority.
    expect(posted.result.authoritativePeerId).toBeUndefined();
    // …and both notions came from ONE resolution. The resolver reads `_meta`
    // (and may hit the agent registry), and it evicts the bootstrap hint once
    // metadata confirms a curator — so a second call is neither free nor the
    // same call.
    expect(resolutionCalls()).toBe(1);
  });

  it('reports a metadata-resolved curator as the catch-up authority', async () => {
    const { agent, resolutionCalls } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
    });
    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-meta']);

    expect(posted.result.preferredPeerId).toBe('peer-curator');
    expect(posted.result.authoritativePeerId).toBe('peer-curator');
    expect(resolutionCalls()).toBe(0);
  });

  it('falls back to ranking alone when the agent predates the provenance resolver', async () => {
    // The bridge talks to whatever agent the daemon composed; one without
    // `resolveSyncPeerWithProvenance` must still rank the walk rather than
    // throw — and must NOT infer an authority it cannot establish.
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: undefined,
      resolvePreferredSyncPeerId: async () => 'peer-legacy',
    });
    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-legacy']);

    expect(posted.result.preferredPeerId).toBe('peer-legacy');
    expect(posted.result.authoritativePeerId).toBeUndefined();
  });

  it('clamps an unbounded RPC source at the untrusted edge', async () => {
    // A worker RPC argument crossed a structured-clone boundary, so its
    // compile-time type guaranteed nothing. If an identifier-bearing value
    // reached the scheduler it would become a metric and log DIMENSION,
    // re-opening the correlation-identifier leak that collapsing the operation
    // label was added to close, and multiplying diagnostic cardinality.
    const { agent, calls } = bridgeAgent();

    await invokeThroughBridge(agent, 'syncDurable', ['peer-a', 'cg-x', 2000, 'durable:urn:cg:private:abc']);
    await invokeThroughBridge(agent, 'syncSharedMemory', ['peer-a', 'cg-x', 2000, { not: 'a string' }]);
    await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-swm', 'cg-x', 2000, 'durable:urn:cg:private:abc', true],
    );

    expect(calls.durable[0]!.at(-1)).toMatchObject({ source: 'unspecified' });
    expect(calls.shared[0]!.at(-1)).toMatchObject({ source: 'unspecified' });
    expect(calls.selectedShared[0]!.at(-1)).toMatchObject({
      source: 'unspecified',
      selectedSwmPriority: true,
    });
  });

  it('hands the resolved peer into selection and returns an authority-ranked list', async () => {
    // The whole load reduction depends on the walk opening with the curator,
    // and the worker only ever sees an ALREADY-ranked `peerIds`. Every
    // worker test supplies that list itself, so the handoff that produces it —
    // resolve, then rank the live connections against the resolved peer — was
    // covered nowhere. Dropping the second argument here would leave the worker
    // suite green while production opened at the full cap.
    const selectCalls: unknown[][] = [];
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      node: {
        libp2p: {
          getConnections: () => ['peer-b', 'peer-curator', 'peer-a', 'peer-b'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (...args: unknown[]) => {
        selectCalls.push(args);
        const peers = args[0] as Array<{ toString(): string }>;
        const preferred = args[1] as string | undefined;
        // Stand in for the real ranking: preferred first, rest in order.
        return [...peers].sort((a, b) => Number(b.toString() === preferred)
          - Number(a.toString() === preferred));
      },
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-rank']);

    expect(selectCalls).toHaveLength(1);
    const [candidates, preferred, isPrivate] = selectCalls[0]!;
    // Live connections are de-duplicated before ranking…
    expect((candidates as Array<{ toString(): string }>).map((p) => p.toString()))
      .toEqual(['peer-b', 'peer-curator', 'peer-a']);
    // …the RESOLVED peer is what selection ranks against…
    expect(preferred).toBe('peer-curator');
    expect(isPrivate).toBe(false);
    // …and the worker receives the ranked ids as plain strings, curator first.
    expect(posted.result.peerIds).toEqual(['peer-curator', 'peer-b', 'peer-a']);
    expect(posted.result.authoritativePeerId).toBe('peer-curator');
    expect(posted.result.connectedPeers).toBe(3);
  });

  it('keeps connected fallback peers when the preferred curator connection fails', async () => {
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-stale-curator',
        provenance: 'metadata',
      }),
      ensurePeerConnected: async () => {
        throw new Error('failed to connect via relay with status NO_RESERVATION');
      },
      node: {
        libp2p: {
          getConnections: () => [{
            remotePeer: { toString: () => 'peer-connected-core' },
          }],
        },
      },
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-public-repair']);

    expect(posted.error).toBeUndefined();
    expect(posted.result).toMatchObject({
      preferredPeerId: 'peer-stale-curator',
      authoritativePeerId: 'peer-stale-curator',
      peerIds: ['peer-connected-core'],
      connectedPeers: 1,
    });
  });

  it('ranks an RFC-64 complete-SWM provider ahead of fallback peers', async () => {
    const ensured: string[] = [];
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => ['peer-swm'],
      ensurePeerConnected: async (peerId: string) => { ensured.push(peerId); },
      node: {
        libp2p: {
          getConnections: () => ['peer-a', 'peer-curator', 'peer-swm'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-rfc64-swm', true]);

    expect(ensured).toEqual(['peer-curator', 'peer-swm']);
    expect(posted.result.authoritativePeerId).toBe('peer-curator');
    expect(posted.result.authoritativeSharedMemoryPeerIds).toEqual(['peer-swm']);
    expect(posted.result.peerIds).toEqual(['peer-swm', 'peer-curator', 'peer-a']);
  });

  it('does not prioritize an RFC-64 SWM provider for a VM-only catch-up', async () => {
    const ensured: string[] = [];
    const { agent } = bridgeAgent({
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => ['peer-swm'],
      ensurePeerConnected: async (peerId: string) => { ensured.push(peerId); },
      node: {
        libp2p: {
          getConnections: () => ['peer-a', 'peer-curator', 'peer-swm'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-rfc64-swm', false]);

    expect(ensured).toEqual(['peer-curator']);
    expect(posted.result.authoritativeSharedMemoryPeerIds).toEqual([]);
    expect(posted.result.peerIds).toEqual(['peer-curator', 'peer-a', 'peer-swm']);
  });

  it('selects catch-up peers only from network-admitted connections', async () => {
    // 2026-09-23 Base mainnet: a subscribe fanned shared-memory sync out to
    // every live connection, including testnet relays that had failed the
    // network-identity proof. The bridge runs the agent's own predicate — the
    // real method, not a copy — which the in-process catch-up also selects from.
    const admissionChecks: string[] = [];
    const selectCalls: unknown[][] = [];
    const { agent } = bridgeAgent({
      listAdmittedConnectedPeers: RealDKGAgent.prototype.listAdmittedConnectedPeers,
      resolveSyncPeerWithProvenance: async () => ({
        peerId: 'peer-curator',
        provenance: 'metadata',
      }),
      // Even a prioritized SWM-provider slot must not smuggle it back in.
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => ['peer-other-network'],
      node: {
        libp2p: {
          getConnections: () => ['peer-curator', 'peer-other-network', 'peer-a', 'peer-curator'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      ensurePeerAdmittedForRecovery: async (peerId: string, _ctx: unknown, label: string) => {
        admissionChecks.push(`${label}:${peerId}`);
        return peerId !== 'peer-other-network';
      },
      selectCatchupPeers: (...args: unknown[]) => {
        selectCalls.push(args);
        return args[0] as Array<{ toString(): string }>;
      },
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-admission', true]);

    expect(admissionChecks).toEqual([
      'Connected catchup peer:peer-curator',
      'Connected catchup peer:peer-other-network',
      'Connected catchup peer:peer-a',
    ]);
    expect((selectCalls[0]![0] as Array<{ toString(): string }>).map(String))
      .toEqual(['peer-curator', 'peer-a']);
    expect(posted.result.peerIds).toEqual(['peer-curator', 'peer-a']);
    expect(posted.result.connectedPeers).toBe(2);
  });

  it('fails the preparation for an agent without the admission predicate', async () => {
    // No fallback filter lives in the bridge, so there is one admission rule.
    // An agent that cannot answer it must not get every live connection
    // selected unfiltered, including another network's peer.
    const selectCalls: unknown[][] = [];
    const { agent } = bridgeAgent({
      listAdmittedConnectedPeers: undefined,
      node: {
        libp2p: {
          getConnections: () => ['peer-a', 'peer-other-network'].map(
            (id) => ({ remotePeer: { toString: () => id } }),
          ),
        },
      },
      selectCatchupPeers: (...args: unknown[]) => {
        selectCalls.push(args);
        return args[0] as Array<{ toString(): string }>;
      },
    });

    const posted = await invokeThroughBridge(agent, 'prepareCatchup', ['cg-no-predicate', true]);

    expect(posted.result).toBeUndefined();
    expect(posted.error).toMatch(/listAdmittedConnectedPeers/);
    expect(selectCalls).toEqual([]);
  });

  it('forwards the admission source into both detailed sync calls', async () => {
    const { agent, calls } = bridgeAgent();

    await invokeThroughBridge(agent, 'syncDurable', ['peer-a', 'cg-x', 2000, 'catchup-foreground']);
    await invokeThroughBridge(agent, 'syncSharedMemory', ['peer-a', 'cg-x', 2000, 'catchup-foreground']);

    expect(calls.durable).toHaveLength(1);
    expect(calls.durable[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
    });
    expect(calls.shared).toHaveLength(1);
    expect(calls.shared[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
    });
  });

  it('routes an RFC-64 complete provider through the typed selected SWM lane', async () => {
    const { agent, calls } = bridgeAgent({
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        const requestedScope = (args[2] as {
          requestedScope: unknown;
        }).requestedScope;
        return {
          kind: 'selected-shared-memory',
          requestedScope,
          shared: { insertedDataTriples: 7 },
          scopeComplete: true,
        };
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-swm', 'cg-x', 2000, 'catchup-foreground', true],
    );

    expect(calls.shared).toEqual([]);
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.selectedShared[0]!.at(-1)).toMatchObject({
      priority: 2000,
      source: 'catchup-foreground',
      selectedSwmPriority: true,
      requestedScope: {
        kind: 'selected-public',
        targets: [{ contextGraphId: 'cg-x', lane: 'selected-public' }],
      },
    });
    expect(posted.result).toEqual({
      kind: 'selected-shared-memory',
      requestedScope: {
        kind: 'selected-public',
        targets: [{ contextGraphId: 'cg-x', lane: 'selected-public' }],
      },
      shared: { insertedDataTriples: 7 },
      scopeComplete: true,
    });
  });

  it('runs the selected SWM lane only while an accepted public policy is active', async () => {
    // The same rule the agent's recovery lease applies when the lane runs.
    const notAttempted = { kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true };
    const runsSelectedLane = async (authority: unknown): Promise<boolean> => {
      const { agent, calls } = bridgeAgent({
        resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
      });
      const posted = await invokeThroughBridge(
        agent,
        'syncSharedMemory',
        ['peer-a', 'cg-lane', 2000, 'catchup-foreground', true],
      );
      if (calls.selectedShared.length === 0) expect(posted.result).toEqual(notAttempted);
      return calls.selectedShared.length === 1;
    };

    expect(await runsSelectedLane({ lane: 'selected-public', active: true })).toBe(true);
    expect(await runsSelectedLane({ lane: 'selected-public', active: false })).toBe(false);
    expect(await runsSelectedLane({ lane: 'ordinary-private', active: true })).toBe(false);
    expect(await runsSelectedLane({ lane: null, active: false })).toBe(false);

    // The ordinary lane (private curator recovery) never consults it.
    const { agent: privateAgent, calls: privateCalls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
    });
    await invokeThroughBridge(
      privateAgent,
      'syncSharedMemory',
      ['peer-a', 'cg-private', 2000, 'catchup-foreground'],
    );
    expect(privateCalls.shared).toHaveLength(1);

    // An agent without the resolver leaves the decision to the lease.
    const { agent: withoutResolver, calls: withoutResolverCalls } = bridgeAgent();
    await invokeThroughBridge(
      withoutResolver,
      'syncSharedMemory',
      ['peer-a', 'cg-lane', 2000, 'catchup-foreground', true],
    );
    expect(withoutResolverCalls.selectedShared).toHaveLength(1);
  });

  it('falls back to legacy SWM catch-up when the kill switch restores legacy transfer', async () => {
    const rawReceiverAuthority = vi.fn(() => ({ legacySyncAllowed: false }));
    const { agent, calls } = bridgeAgent({
      config: { rfc64CatalogExecutionPlan: { killSwitchActive: true, selectedAuthority: {}, contextGraphModes: {}, responsibilityDefaultMode: 'catalog' } },
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      resolveRfc64CatalogReceiverAuthorityV1: rawReceiverAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph:
        RealDKGAgent.prototype.rfc64LegacySwmGossipAllowedForContextGraph,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-curator', 'cg-public-legacy', 2000, 'catchup-foreground', true],
    );

    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({ kind: 'ordinary-shared-memory', shared: {} });
    expect(calls.selectedShared).toEqual([]);
    expect(rawReceiverAuthority).not.toHaveBeenCalled();
    expect(calls.shared).toHaveLength(1);
    expect(calls.shared[0]).toEqual([
      'peer-curator',
      ['cg-public-legacy'],
      { priority: 2000, source: 'catchup-foreground', manifestRun: expect.any(Object) },
    ]);
  });

  it('recovers private root SWM only for a locally proven private member', async () => {
    const privateMember = vi.fn(async (id: string) => id === 'cg-private-member');
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => false,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    });
    const member = await invokeThroughBridge(agent, 'syncSharedMemory',
      ['peer-curator', 'cg-private-member', 2000, 'catchup-foreground', true]);
    expect(member.result).toEqual({ kind: 'ordinary-shared-memory', shared: {} });
    expect(calls.shared).toHaveLength(1);
    expect(calls.selectedShared).toEqual([]);

    const outsider = await invokeThroughBridge(agent, 'syncSharedMemory',
      ['peer-curator', 'cg-outsider', 2000, 'catchup-foreground', true]);
    expect(outsider.result).toEqual({ kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true });
    expect(calls.shared).toHaveLength(1);
    expect(privateMember).toHaveBeenCalledWith('cg-private-member');
    expect(privateMember).toHaveBeenCalledWith('cg-outsider');
  });

  it('does not fall back to legacy SWM when catalog authority forbids it', async () => {
    const legacyAdmission = vi.fn((_contextGraphId: string) => false);
    const privateMember = vi.fn().mockResolvedValue(false);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-curator', 'cg-catalog-only', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused', selectedLaneFoundInactive: true,
    });
    expect(calls.selectedShared).toEqual([]);
    expect(calls.shared).toEqual([]);
    expect(legacyAdmission).toHaveBeenCalledWith('cg-catalog-only');
    expect(privateMember).toHaveBeenCalledWith('cg-catalog-only');
  });

  it('waits for a selected lane that becomes active a moment after the walk of a first subscribe starts', async () => {
    // A first subscribe: the graph's public policy is accepted and its
    // definition is in, the selection that activates the lane is committed in
    // the background a moment later, and the job asks all its peers in
    // between. Every call used to find the lane inactive and answer "not
    // attempted". The pass loop then stopped on a walk that had asked nobody,
    // and nothing ran the job again.
    let authority: { lane: string | null; active: boolean } = {
      lane: 'selected-public',
      active: false,
    };
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
      log: { info: vi.fn(), debug: vi.fn() },
    });
    // One runner, as the daemon has: the job's window is opened by its
    // preparation and shared by the calls of its walk.
    const runner = createCatchupRunner(agent);
    void runner.run({ contextGraphId: 'cg-first-subscribe', includeSharedMemory: true }).catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    const post = (invokeId: number, method: string, args: unknown[]) => (
      workerControl.FakeWorker.emitToRunner({ type: 'invoke', runId: 0, invokeId, method, args })
    );
    type Answer = { type: string; invokeId: number; result?: any; error?: string };
    const answers = () => new Map(
      (workerControl.state.posted as Answer[])
        .filter((message) => message.type === 'invoke-result')
        .map((message) => [message.invokeId, message]),
    );
    const answered = async (count: number) => {
      for (let i = 0; i < 400 && answers().size < count; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return answers();
    };

    post(1, 'prepareCatchup', ['cg-first-subscribe', true]);
    expect((await answered(1)).get(1)?.error).toBeUndefined();
    const peers = ['peer-a', 'peer-b', 'peer-c', 'peer-d'];
    for (const [index, peerId] of peers.entries()) {
      post(10 + index, 'syncSharedMemory', [
        peerId, 'cg-first-subscribe', 2000, 'catchup-foreground', true,
      ]);
    }
    // The whole walk is under way before the authority is there. No call has
    // answered, and no peer has been asked.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(answers().size).toBe(1);
    expect(calls.selectedShared).toHaveLength(0);

    authority = { lane: 'selected-public', active: true };
    const all = await answered(1 + peers.length);
    expect(calls.selectedShared.map(([peerId]) => peerId).sort()).toEqual(peers);
    for (const index of peers.keys()) {
      expect(all.get(10 + index)?.result).toMatchObject({
        kind: 'selected-shared-memory',
        scopeComplete: true,
      });
    }
    // The job says once that it waited.
    const info = (agent as any).log.info as ReturnType<typeof vi.fn>;
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![1]).toMatch(
      /^Catch-up for "cg-first-subscribe": the selected SWM lane became active after \d+ ms$/,
    );
  });

  it('decides the selected SWM lane on every call, not once per job', async () => {
    // A first subscribe commits the graph's RFC-64 policy in the background
    // while the job prepares, so one call can find the lane inactive and the
    // next find it active.
    let authority: { lane: string | null; active: boolean } = { lane: null, active: false };
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => authority,
    });
    const args = ['peer-a', 'cg-commits', 2000, 'catchup-foreground', true];

    const first = await invokeThroughBridge(agent, 'syncSharedMemory', args);
    expect(first.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
      selectedLaneFoundInactive: true,
    });
    expect(calls.selectedShared).toHaveLength(0);

    authority = { lane: 'selected-public', active: true };
    const second = await invokeThroughBridge(agent, 'syncSharedMemory', args);
    expect(calls.selectedShared).toHaveLength(1);
    expect(second.result).toMatchObject({ kind: 'selected-shared-memory', scopeComplete: true });
  });

  it('reports a selected SWM lane refused by its recovery lease as not attempted', async () => {
    // Active when the call started, revoked before the lane ran.
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: true }),
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-refused');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-refused', 2000, 'catchup-foreground', true],
    );

    expect(calls.selectedShared).toHaveLength(1);
    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
    });
  });

  it('uses legacy SWM if the kill switch revokes a selected-lane lease mid-call', async () => {
    let selectedActive = true;
    const selectedAuthority = vi.fn(() => ({
      lane: selectedActive ? 'selected-public' : null,
      active: selectedActive,
    }));
    const legacyAdmission = vi.fn((_contextGraphId: string) => true);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: selectedAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        selectedActive = false;
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-transition');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-transition', 2000, 'catchup-foreground', true],
    );

    expect(posted.error).toBeUndefined();
    expect(posted.result).toEqual({ kind: 'ordinary-shared-memory', shared: {} });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toHaveLength(1);
    expect(selectedAuthority).toHaveBeenCalledTimes(2);
    expect(legacyAdmission).toHaveBeenCalledWith('cg-transition');
  });

  it('keeps a stale selected lease closed while selected authority remains active', async () => {
    const selectedAuthority = vi.fn(() => ({ lane: 'selected-public', active: true }));
    const legacyAdmission = vi.fn((_contextGraphId: string) => true);
    const { agent, calls } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: selectedAuthority,
      rfc64LegacySwmGossipAllowedForContextGraph: legacyAdmission,
      canUseLegacySharedMemorySyncForContextGraphV1:
        RealDKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
      syncSelectedSharedMemoryFromPeerDetailed: async (...args: unknown[]) => {
        calls.selectedShared.push(args);
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1('cg-refreshed');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-refreshed', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toEqual({
      kind: 'catchup-plane-not-attempted',
      reason: 'selected-lane-refused',
    });
    expect(calls.selectedShared).toHaveLength(1);
    expect(calls.shared).toEqual([]);
    expect(selectedAuthority).toHaveBeenCalledTimes(2);
    expect(legacyAdmission).not.toHaveBeenCalled();
  });

  it('keeps a selected SWM transport error a failure', async () => {
    const { agent } = bridgeAgent({
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active: true }),
      syncSelectedSharedMemoryFromPeerDetailed: async () => {
        throw new Error('stream reset by peer');
      },
    });

    const posted = await invokeThroughBridge(
      agent,
      'syncSharedMemory',
      ['peer-a', 'cg-transport', 2000, 'catchup-foreground', true],
    );

    expect(posted.result).toBeUndefined();
    expect(posted.error).toBe('stream reset by peer');
  });

  it.each(['syncDurable', 'syncDurableRecovery'] as const)('preserves the agent attempt/refusal and diagnostic through %s without a second admission', async method => {
    const preflight = vi.fn(() => { throw new Error('bridge must not preflight'); });
    const operation = vi.fn(async (_peer: string, graph: string) => graph === 'cg-refused'
      ? { kind: 'not-attempted', reason: 'catalog-authoritative', result: {} }
      : { kind: 'attempted', result: { insertedTriples: 2 } });
    const debug = vi.fn();
    const { agent } = bridgeAgent({
      canUseLegacyDurableSyncForContextGraphV1: preflight,
      resolveRfc64CatalogReceiverAuthorityV1: preflight,
      attemptDurableSyncFromPeer: (peer: string, graphs: string[]) => operation(peer, graphs[0]),
      syncDurableRecoveryContextGraph: (graph: string, options: { candidatePeerIds: string[]; candidatesAreSyncCapable: boolean }) => {
        expect(options).toEqual({ candidatePeerIds: ['peer'], candidatesAreSyncCapable: true });
        return operation(options.candidatePeerIds[0], graph);
      },
      log: { debug },
    });
    expect((await invokeThroughBridge(agent, method, ['peer', 'cg-refused'])).result)
      .toEqual({ kind: 'catchup-plane-not-attempted', reason: 'catalog-authoritative' });
    expect((await invokeThroughBridge(agent, method, ['peer', 'cg-approved'])).result)
      .toEqual({ insertedTriples: 2 });
    expect(operation).toHaveBeenCalledTimes(2);
    expect(operation.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['peer', 'cg-refused'],
      ['peer', 'cg-approved'],
    ]);
    expect(preflight).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('legacy durable sync not attempted'));
  });

  it('emits worker pass diagnostics through the parent logger bridge', async () => {
    const info = vi.fn();
    const { agent } = bridgeAgent({ log: { info } });

    const posted = await invokeThroughBridge(
      agent,
      'logCatchupPass',
      ['Catch-up SWM pass 2: 2 -> 3'],
    );

    expect(posted.error).toBeUndefined();
    expect(posted.result).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[1]).toBe('Catch-up SWM pass 2: 2 -> 3');
  });

  it('reports a peer that advertises only the pooled sync id as sync-capable (#2822)', async () => {
    const { agent } = bridgeAgent({
      // Stale identify: the peer's later pooled pulls merged only the pooled id.
      getPeerProtocols: async () => [PROTOCOL_NETWORK_IDENTITY, PROTOCOL_SYNC_POOLED],
    });

    const posted = await invokeThroughBridge(agent, 'waitForSyncProtocol', ['peer-pooled-only']);

    expect(posted).toMatchObject({ type: 'invoke-result', invokeId: 1, result: true });
  });
});
