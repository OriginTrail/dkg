// SPDX-License-Identifier: Apache-2.0

/**
 * The fresh `_meta` fetch the curator metadata refresh and the sub-graph
 * lookup of a write share (`sync/requester/fresh-meta-fetch.ts`): checkpoint
 * cleared, fresh responder session, control-plane admission unless nested, and
 * one fetch from a peer for a graph at a time (a second fresh session would
 * supersede the first at the responder).
 */
import { PhysicalWork, contextGraphMetaGraphUri, createOperationContext, type OperationContext } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';

import { fetchDurableMeta } from '../src/sync/requester/durable-meta-transport.js';
import { graphPageTransport } from '../src/durable-recovery-graph.js';
import { withSyncAdmissionSource } from '../src/sync/attempt-telemetry.js';
import { getSyncCheckpointKey } from '../src/sync/checkpoint/state.js';
import { fetchFreshContextGraphMeta } from '../src/sync/requester/fresh-meta-fetch.js';

const GRAPH = '0x1111111111111111111111111111111111111111/graph';
const OTHER_GRAPH = '0x1111111111111111111111111111111111111111/other';
const PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const OTHER_PEER = '12D3KooWPvHB21rJUKQuPb7sZDCyveJmtsL3PryNN3y99n6hqRNh';

function fetchAgent(options: { readonly holdMs?: number } = {}) {
  const syncCheckpoints = new Map<string, number>();
  const running = new Map<string, number>();
  const most = new Map<string, number>();
  const fetchSyncPages = vi.fn(async (
    _ctx: OperationContext,
    peerId: string,
    contextGraphId: string,
    _includeSharedMemory: boolean,
    _phase: string,
    _graphUri: string,
    _deadline: number,
    _options?: { signal?: AbortSignal; forceFreshSession?: boolean },
  ) => {
    const pair = `${peerId}\0${contextGraphId}`;
    running.set(pair, (running.get(pair) ?? 0) + 1);
    most.set(pair, Math.max(most.get(pair) ?? 0, running.get(pair)!));
    try {
      await new Promise((resolve) => setTimeout(resolve, options.holdMs ?? 0));
      return { quads: [], checkpointKey: `checkpoint:${pair}`, resumedFromOffset: 0, completed: true };
    } finally {
      running.set(pair, running.get(pair)! - 1);
    }
  });
  const runContextGraphSyncWithBackpressure = vi.fn(async <T>(
    _ctx: OperationContext,
    _contextGraphId: string,
    _lane: 'durable',
    _label: string,
    work: () => Promise<T>,
  ): Promise<T> => work());
  return { agent: { syncCheckpoints, fetchSyncPages, runContextGraphSyncWithBackpressure }, syncCheckpoints, most };
}

const ctx = createOperationContext('sync');

describe('fetchFreshContextGraphMeta', () => {
  it('clears the meta checkpoint, asks for a fresh session and is admitted as control-plane traffic', async () => {
    const { agent, syncCheckpoints } = fetchAgent();
    const checkpoint = getSyncCheckpointKey(PEER, GRAPH, false, 'meta');
    syncCheckpoints.set(checkpoint, 512);
    const signal = new AbortController().signal;

    const result = await fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => 1_234, signal });

    expect(result.completed).toBe(true);
    expect(syncCheckpoints.has(checkpoint)).toBe(false);
    expect(agent.fetchSyncPages).toHaveBeenCalledWith(
      ctx, PEER, GRAPH, false, 'meta', contextGraphMetaGraphUri(GRAPH), 1_234, { signal, forceFreshSession: true, lifetime: { trackPhysicalFetch: expect.any(Function) } },
    );
    expect(agent.runContextGraphSyncWithBackpressure).toHaveBeenCalledWith(
      ctx, GRAPH, 'durable', 'durable:control-plane', expect.any(Function), { operationSignal: signal, source: 'control-plane' },
    );
  });

  it('stays inside an enclosing admission instead of acquiring a second one', async () => {
    const { agent } = fetchAgent();

    await withSyncAdmissionSource('reconcile', () =>
      fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => 1_234 }));

    expect(agent.fetchSyncPages).toHaveBeenCalledOnce();
    expect(agent.runContextGraphSyncWithBackpressure).not.toHaveBeenCalled();
  });

  it.each(['ordinary', 'fresh'])('shares the responder turn with recovery when %s starts first', async first => {
    const { agent } = fetchAgent();
    const events: string[] = [];
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const fetchPages = vi.fn(async (request: { phase: string }) => {
      events.push(request.phase);
      if (events.length === 1) await held;
      return {} as never;
    });
    const transport = graphPageTransport({ owner: agent, transport: { fetchPages, stream: vi.fn() } },
      { forceFreshSession: false });
    const serve = agent.fetchSyncPages.getMockImplementation()!;
    agent.fetchSyncPages.mockImplementation(async (...args) => {
      events.push('fresh');
      if (events.length === 1) await held;
      return serve(...args);
    });
    const ordinary = (phase: 'meta' | 'data' = 'meta', ms = 10_000) => transport.fetchSyncPages({
      ctx, remotePeerId: PEER, contextGraphId: GRAPH, phase, graphUri: 'urn:g',
      fetchContext: { deadline: Date.now() + ms },
    });
    const fresh = () => fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => Date.now() + 10_000 });
    const a = first === 'ordinary' ? ordinary() : fresh();
    const start = first === 'ordinary' ? 'meta' : 'fresh';
    try {
      await expect(ordinary('meta', 10)).rejects.toThrow('metadata session wait');
      const b = first === 'ordinary' ? fresh() : ordinary();
      await ordinary('data');
      expect(events).toEqual([start, 'data']);
      finish();
      await Promise.all([a, b]);
      expect(events).toEqual([start, 'data', start === 'meta' ? 'fresh' : 'meta']);
    } finally {
      finish();
    }
  });

  it('lets a fetch of named assets run beside one of the whole graph, and beside one of other assets', async () => {
    const { agent } = fetchAgent();
    const assets = (...numbers: number[]) => numbers.map(number => `did:dkg:evm:31337/0x${'11'.repeat(20)}/${number}`);
    const started: string[] = [];
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const fetchPages = vi.fn(async (_request: unknown, options: { assetUals?: readonly string[] }) => {
      started.push(options.assetUals?.map(ual => ual.split('/').at(-1)).join('+') ?? 'full');
      await held;
      return {} as never;
    });
    const transport = graphPageTransport({ owner: agent, transport: { fetchPages, stream: vi.fn() } },
      { forceFreshSession: false });
    const ordinary = (exactAssetUals?: string[], ms = 10_000) => transport.fetchSyncPages({
      ctx, remotePeerId: PEER, contextGraphId: GRAPH, phase: 'meta', graphUri: 'urn:g', exactAssetUals,
      fetchContext: { deadline: Date.now() + ms },
    });
    const serve = agent.fetchSyncPages.getMockImplementation()!;
    agent.fetchSyncPages.mockImplementation(async (...args) => {
      started.push('fresh');
      await held;
      return serve(...args);
    });
    const running = [fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => Date.now() + 10_000 })];
    try {
      running.push(ordinary(assets(1, 2)), ordinary(assets(3)));
      expect(started).toEqual(['fresh', '1+2', '3']);
      // The responder holds one session for the whole graph and one for each set of assets, in any order.
      await expect(ordinary(undefined, 10)).rejects.toThrow('metadata session wait');
      await expect(ordinary(assets(2, 1), 10)).rejects.toThrow('metadata session wait');
      expect(started).toHaveLength(3);
    } finally {
      finish();
      await Promise.all(running);
    }
  });

  it.each(['fresh', 'ordinary'])('drains a cancelled active %s turn before a successor enters', async mode => {
    const { agent } = fetchAgent();
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const active = vi.fn(async () => {
      await gate;
      return {} as never;
    });
    const transport = graphPageTransport({ owner: agent, transport: { fetchPages: active, stream: vi.fn() } },
      { forceFreshSession: false });
    if (mode === 'fresh') agent.fetchSyncPages.mockImplementationOnce(active);
    const deadline = () => Date.now() + 10_000;
    const first = mode === 'fresh'
      ? fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { signal: controller.signal, deadline })
      : transport.fetchSyncPages({
        ctx, remotePeerId: PEER, contextGraphId: GRAPH, phase: 'meta', graphUri: 'urn:g',
        fetchContext: { deadline: deadline(), signal: controller.signal },
      });
    expect(active).toHaveBeenCalledOnce();
    const successor = vi.fn(deadline);
    const second = fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: successor });
    const settled = vi.fn();
    const completion = first.then(() => settled('drained'), error => settled(error.name));
    try {
      controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      if (mode === 'fresh') expect(settled).toHaveBeenCalledWith('AbortError');
      else expect(settled).not.toHaveBeenCalled();
      expect(successor).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.all([completion, second]);
    }
    expect(settled).toHaveBeenCalledWith('AbortError');
    expect(successor).toHaveBeenCalledOnce();
  });

  it('retains the turn when a waiter fails before its physical request settles', async () => {
    const owner = {};
    let release!: () => void;
    const drained = new Promise<void>(resolve => { release = resolve; });
    const request = { kind: 'recovery' as const, deadline: Date.now() + 10_000 };
    const session = fetchDurableMeta(owner, PEER, GRAPH, request, async lifetime => {
      lifetime.trackPhysicalFetch(drained);
      throw new Error('waiter detached');
    });
    const outcome = expect(session).rejects.toThrow('waiter detached');
    const next = vi.fn(async () => ({} as never));
    const successor = fetchDurableMeta(owner, PEER, GRAPH, request, next);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(next).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.all([outcome, successor]);
    }
    expect(next).toHaveBeenCalledOnce();
  });

  it('runs one fetch from a peer for a graph at a time, and others side by side', async () => {
    const { agent, most } = fetchAgent({ holdMs: 20 });
    const fetch = (peerId: string, contextGraphId: string) =>
      fetchFreshContextGraphMeta(agent, ctx, peerId, contextGraphId, { deadline: () => Date.now() + 1_000 });

    await Promise.all([fetch(PEER, GRAPH), fetch(PEER, GRAPH), fetch(PEER, OTHER_GRAPH), fetch(OTHER_PEER, GRAPH)]);

    expect(agent.fetchSyncPages).toHaveBeenCalledTimes(4);
    expect(most.get(`${PEER}\0${GRAPH}`)).toBe(1);
    expect(most.get(`${PEER}\0${OTHER_GRAPH}`)).toBe(1);
    expect(most.get(`${OTHER_PEER}\0${GRAPH}`)).toBe(1);
  });

  it('answers a caller that stops waiting for its turn at once, gives its admission back, and never starts its fetch', async () => {
    const { agent, most } = fetchAgent();
    const serve = agent.fetchSyncPages.getMockImplementation()!;
    let finishFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { finishFirst = resolve; });
    agent.fetchSyncPages.mockImplementationOnce(async (...args) => {
      await firstHeld;
      return serve(...args);
    });
    let admitted = 0;
    agent.runContextGraphSyncWithBackpressure.mockImplementation(async <T>(
      _ctx: OperationContext,
      _contextGraphId: string,
      _lane: 'durable',
      _label: string,
      work: () => Promise<T>,
    ): Promise<T> => {
      admitted += 1;
      try {
        return await work();
      } finally {
        admitted -= 1;
      }
    });
    const first = fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => 1 });
    const deadline = vi.fn(() => 2);
    const controller = new AbortController();
    const second = fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline, signal: controller.signal });
    const third = fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => 3 });

    try {
      await vi.waitFor(() => expect(admitted).toBe(3));
      controller.abort(new Error('the write gave up'));
      // Answered while the fetch ahead of it is still running, with its admission given back.
      await expect(second).rejects.toThrow('the write gave up');
      expect(admitted).toBe(2);
      expect(agent.fetchSyncPages).toHaveBeenCalledOnce();
    } finally {
      finishFirst();
    }
    await Promise.all([first, third]);
    expect(deadline).not.toHaveBeenCalled();
    expect(agent.fetchSyncPages.mock.calls.map((call) => call[6])).toEqual([1, 3]);
    // The fetch behind the one that gave up still waited for the one ahead of it.
    expect(most.get(`${PEER}\0${GRAPH}`)).toBe(1);
  });

  it('keeps a cancelled curator fetch owned until the physical page read ends', async () => {
    const { agent } = fetchAgent();
    const gate = Promise.withResolvers<never>();
    const controller = new AbortController();
    agent.fetchSyncPages.mockImplementationOnce(() => gate.promise);
    const op = PhysicalWork.start(() => fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH,
      { deadline: () => 1, signal: controller.signal }));
    const retired = vi.fn();
    void op.retirement.then(retired);
    try {
      await vi.waitFor(() => expect(agent.fetchSyncPages).toHaveBeenCalledOnce());
      controller.abort(new Error('cancelled metadata read'));
      await expect(op.result).rejects.toThrow('cancelled metadata read');
      await new Promise(resolve => setImmediate(resolve));
      expect(retired).not.toHaveBeenCalled();
    } finally { gate.reject(new Error('retired')); }
    await op.retirement;
    expect(retired).toHaveBeenCalledOnce();
  });

  it('never starts a fetch whose caller had stopped waiting before it asked', async () => {
    const { agent } = fetchAgent();
    const controller = new AbortController();
    controller.abort(new Error('the write gave up'));

    await expect(fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => 1, signal: controller.signal }))
      .rejects.toThrow('the write gave up');
    await fetchFreshContextGraphMeta(agent, ctx, PEER, GRAPH, { deadline: () => 2 });
    expect(agent.fetchSyncPages.mock.calls.map((call) => call[6])).toEqual([2]);
  });
});
