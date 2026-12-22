import { Rfc64AuthorityReadCoordinatorV1 } from '../src/rfc64/authority-rpc-circuit-breaker-v1.js';
import { ListingJoinState } from '../src/internal/context-graph-authority/listing-join-state.js';
import { describe, expect, it, vi } from 'vitest';
import type { Worker } from 'node:worker_threads';
import { OxigraphStore, StorePriorityScheduler, OxigraphWorkerStore, SparqlHttpStore, createManagedOxigraphSparqlStoreV1 } from '@origintrail-official/dkg-storage';
import { contextGraphDataUri } from '@origintrail-official/dkg-core';
import { JoinRequestMethods } from '../src/dkg-agent-join.js';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';

const CALLER_ADDRESS = '0x1111111111111111111111111111111111111111';
const IDS = Array.from({ length: 24 }, (_, index) => `bounded-list-${index}`);

function projectedMeta(id: string) {
  return {
    id,
    uri: contextGraphDataUri(id),
    declared: true,
    isSystem: false,
    name: id,
    creators: [],
    curators: [],
    allowedPeers: [],
    allowedAgents: [],
    participantAgents: [],
    participantIdentityIds: [],
    revokedAgents: [],
    subGraphs: [],
    hasAgentGate: false,
    hasPeerGate: false,
    hasLegacyParticipantGate: false,
  };
}

function concurrencyProbe() {
  let inFlight = 0;
  let peak = 0;
  return {
    run: async <T>(value: T): Promise<T> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return value;
      } finally {
        inFlight -= 1;
      }
    },
    peak: () => peak,
  };
}

describe('context graph list row concurrency', () => {
  it('rotates admission past two slow waves while preserving visible order and completed annotations', async () => {
    vi.useFakeTimers();
    const rows = ['a', 'b', 'c', 'd', 'fast'].map(id => ({ id, callerInvolved: false }));
    const approvals = new Map(rows.map(row => [row.id, CALLER_ADDRESS]));
    let active = 0, peak = 0;
    const owner = {
      readRequesterJoinRequestState: async (id: string) => {
        peak = Math.max(peak, ++active);
        if (id !== 'fast') await new Promise(resolve => setTimeout(resolve, 110));
        active--;
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async (id: string) => projectedMeta(id),
    };
    const listing = new ListingJoinState(2).bind({ ...owner, getApprovedAgent: id => approvals.get(id) });
    try {
      for (let pass = 0; pass < 3; pass++) {
        const read = listing.enrich(rows, CALLER_ADDRESS, 100);
        await vi.advanceTimersByTimeAsync(100);
        const { annotated, complete } = await read;
        expect(complete).toBe(false);
        expect(annotated.map(row => row.id)).toEqual(rows.map(row => row.id));
        expect(annotated.filter(row => row.joinState).map(row => row.id)).toEqual(pass === 2 ? ['fast'] : []);
        expect(active).toBe(2);
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(peak).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it('rotates past a perpetually slow first lookup when the final wave started but timed out', async () => {
    vi.useFakeTimers();
    const rows = ['a', 'b', 'c'].map(id => ({ id, callerInvolved: false }));
    const starts: string[] = [];
    const listing = new ListingJoinState(2).bind({
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 300 : id === 'b' ? 150 : 120));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    try {
      for (const first of ['a', 'c']) {
        starts.length = 0;
        const read = listing.enrich(rows, CALLER_ADDRESS, 200);
        await vi.advanceTimersByTimeAsync(200);
        const result = await read;
        expect(starts[0]).toBe(first);
        expect(result.annotated.map(row => row.id)).toEqual(['a', 'b', 'c']);
        expect(!!result.annotated[2]!.joinState).toBe(first === 'c');
        expect(result.complete).toBe(false);
        await vi.advanceTimersByTimeAsync(250);
      }
    } finally { vi.useRealTimers(); }
  });

  it('gives a late queued approval its next full turn', async () => {
    vi.useFakeTimers();
    const starts: string[] = [];
    const listing = new ListingJoinState(1).bind({
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 80 : 190));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const rows = ['a', 'b'].map(id => ({ id, callerInvolved: false }));
    try {
      for (let pass = 0; pass < 3; pass++) {
        const pending = listing.enrich(rows, CALLER_ADDRESS, 200);
        await vi.advanceTimersByTimeAsync(200);
        const { annotated } = await pending;
        expect(annotated.map(row => row.id)).toEqual(['a', 'b']);
        expect(annotated[1]!.joinState).toBe(pass === 2 ? 'approved-metadata-pending' : undefined);
        await vi.advanceTimersByTimeAsync(40);
      }
      expect(starts).toEqual(['a', 'b', 'b', 'b', 'a']);
      await vi.runAllTimersAsync();
    } finally { vi.useRealTimers(); }
  });

  it('rotates beyond a repeatedly delayed first admission under continuous polling', async () => {
    vi.useFakeTimers();
    const rows = ['a', 'b', 'c'].map(id => ({ id, callerInvolved: false }));
    const starts: string[] = [];
    const listing = new ListingJoinState(1).bind({
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 110 : id === 'b' ? 200 : 1));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    try {
      let approved = false;
      for (let i = 0; i < 6; i++) {
        const pending = listing.enrich(rows, CALLER_ADDRESS, 100);
        await vi.advanceTimersByTimeAsync(100);
        const { annotated } = await pending;
        expect(annotated.map(row => row.id)).toEqual(['a', 'b', 'c']);
        if (annotated[2]!.joinState === 'approved-metadata-pending') { approved = true; break; }
      }
      expect(approved).toBe(true);
      expect(starts.slice(0, 4)).toEqual(['a', 'b', 'b', 'c']);
      await vi.runAllTimersAsync();
    } finally { vi.useRealTimers(); }
  });

  it('advances only after store admission when the listing has more slots than the store', async () => {
    vi.useFakeTimers();
    const slots = new StorePriorityScheduler({ maxConcurrent: 1, ackReservedSlots: 0,
      normalReservedSlots: 0, healthReservedSlots: 0, backgroundReservedSlots: 0 });
    const store = Object.assign(new OxigraphStore(), {
      withQueryReadAdmission: <T>(work: () => Promise<T>, options?: { signal?: AbortSignal }) =>
        slots.run('normal', 'query', work, options?.signal),
    });
    const rows = ['slow', 'fast'].map(id => ({ id, callerInvolved: false }));
    const starts: string[] = [];
    const listing = new ListingJoinState(2).bind({
      store, getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        if (id === 'slow') await new Promise(resolve => setTimeout(resolve, 110));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const run = () => listing.enrich(rows, CALLER_ADDRESS, 100, 'same');
    try {
      const first = run();
      await vi.advanceTimersByTimeAsync(110);
      expect((await first).complete).toBe(false);
      expect(starts).toEqual(['slow']);
      const retry = run();
      await vi.advanceTimersByTimeAsync(110);
      const { annotated } = await retry;
      expect(annotated.map(row => row.id)).toEqual(['slow', 'fast']);
      expect(annotated[1]!.joinState).toBe('approved-metadata-pending');
    } finally { vi.useRealTimers(); await store.close(); }
  });

  it('checks elapsed time across synchronous reads without waiting for an abort timer', async () => {
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const rows = Array.from({ length: 6 }, (_, index) => ({ id: String(index), callerInvolved: false }));
    const metadata = vi.fn(async (id: string) => projectedMeta(id));
    const requester = vi.fn(async () => {
      elapsed += 40;
      return { status: 'approved', requestGeneration: '1' };
    });
    const listing = new ListingJoinState(1).bind({ getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: requester, getOwnCgMetaFacts: metadata });
    try {
      const { annotated, complete } = await listing.enrich(rows, CALLER_ADDRESS, 100);
      expect(complete).toBe(false);
      expect(requester).toHaveBeenCalledTimes(3);
      expect(metadata).toHaveBeenCalledTimes(2);
      expect(annotated.filter(row => row.joinState).map(row => row.id)).toEqual(['0', '1']);
    } finally { clock.mockRestore(); }
  });

  it('rotates a mixed-duration schedule before C can repeatedly miss the same deadline', async () => {
    vi.useFakeTimers();
    const times = new Map([['a', 150], ['b', 60], ['c', 55], ['d', 20]]);
    const rows = [...times.keys()].map(id => ({ id, callerInvolved: false }));
    const listing = new ListingJoinState(2).bind({
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        await new Promise(resolve => setTimeout(resolve, times.get(id)));
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    try {
      for (let pass = 0; pass < 4; pass++) {
        const read = listing.enrich(rows, CALLER_ADDRESS, 100, 'filter');
        await vi.advanceTimersByTimeAsync(100);
        const { annotated } = await read;
        expect(annotated.map(row => row.id)).toEqual([...times.keys()]);
        expect(annotated[2]!.joinState).toBe(pass % 2 ? 'approved-metadata-pending' : undefined);
        await vi.advanceTimersByTimeAsync(180);
      }
    } finally { vi.useRealTimers(); }
  });

  it('keeps the newer cursor when an earlier listing finishes late', async () => {
    vi.useFakeTimers();
    const starts: string[] = [];
    const listing = new ListingJoinState(2).bind({
      getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async id => {
        starts.push(id);
        await new Promise(resolve => setTimeout(resolve, id === 'a' ? 180 : 80));
        return null;
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const run = (ids: string[], ms: number) => listing.enrich(ids.map(id => ({ id, callerInvolved: false })),
      CALLER_ADDRESS, ms, 'same-filter');
    try {
      const first = run(['a'], 200);
      await vi.advanceTimersByTimeAsync(0);
      const second = run(['b', 'c'], 50);
      await vi.advanceTimersByTimeAsync(200);
      expect((await first).complete).toBe(true);
      expect((await second).complete).toBe(false);
      starts.length = 0;
      const retry = run(['a', 'b', 'c'], 200);
      await vi.advanceTimersByTimeAsync(300);
      await retry;
      expect(starts[0]).toBe('c');
    } finally { vi.useRealTimers(); }
  });

  it('keeps the original projection deadline and prioritizes the unfinished graph on the next matching list', async () => {
    vi.useFakeTimers();
    const cap = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY;
    const budget = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS;
    const ids = IDS.slice(0, cap + 1);
    const last = ids.at(-1)!;
    const starts: string[] = [];
    let first = 0;
    const host = {
      contextGraphMetaProjection: { listDeclaredContextGraphIds: async () => ids },
      subscribedContextGraphs: new Map(), wireIdToLocalCgId: new Map(), onChainContextGraphFacts: new Map(),
      store: { listGraphsByPrefix: async () => [] },
      getCgMeta: async (id: string) => ({ ...projectedMeta(id), accessPolicy: 'public' }),
      curatorDidMatchesChecksumAgent: () => false, callerIsAllowlistedAgentParticipant: async () => false,
      localApprovedAgentByCG: new Map(ids.map(id => [id, CALLER_ADDRESS])),
      readRequesterJoinRequestState: async (id: string, _address: string, signal: AbortSignal) => {
        if (!starts.length) first = performance.now();
        starts.push(id);
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, Math.ceil(budget * 0.75));
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async (id: string) => projectedMeta(id),
    };
    try {
      for (const namedOnly of [false, true, false]) {
        if (namedOnly) {
          ids.unshift('a-bounded-list-inserted');
          host.localApprovedAgentByCG.set(ids[0]!, CALLER_ADDRESS);
        }
        starts.length = 0;
        const pending = ContextGraphResolveMethods.prototype.listContextGraphsFromProjection.call(
          host as never, { callerAgentAddress: CALLER_ADDRESS, filter: { namedOnly } });
        await vi.runAllTimersAsync();
        const rows = await pending;
        expect(performance.now() - first).toBe(budget);
        expect(starts).toHaveLength(ids.length);
        expect(rows.map(row => row.id)).toEqual(ids);
        expect(rows.filter(row => row.joinState).map(row => row.id)).toEqual(ids.filter(id => starts.slice(0, cap).includes(id)));
        if (namedOnly) expect(starts[0]).toBe(ids[0]);
      }
      expect(starts[0]).toBe(last);
    } finally { vi.useRealTimers(); }
  });

  it('bounds projection metadata and privacy fan-out', async () => {
    const probe = concurrencyProbe();
    const fakeAgent = {
      contextGraphMetaProjection: {
        listDeclaredContextGraphIds: async () => IDS,
      },
      subscribedContextGraphs: new Map(),
      wireIdToLocalCgId: new Map(),
      onChainContextGraphFacts: new Map(),
      store: {
        listGraphsByPrefix: async () => [],
      },
      getCgMeta: async (id: string) => probe.run({
        ...projectedMeta(id),
        accessPolicy: 'public',
      }),
      curatorDidMatchesChecksumAgent: () => false,
      localApprovedAgentByCG: new Map<string, string>(),
      callerIsAllowlistedAgentParticipant: async () => probe.run(false),
    };

    const rows = await (ContextGraphResolveMethods.prototype.listContextGraphsFromProjection as any)
      .call(fakeAgent, { callerAgentAddress: CALLER_ADDRESS });

    expect(rows).toHaveLength(IDS.length);
    expect(probe.peak()).toBeGreaterThan(1);
    expect(probe.peak()).toBeLessThanOrEqual(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY);

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const membership = vi.fn(async (id: string) => {
      if (id === IDS[0]) throw new Error('membership storage failed');
      await held;
      return false;
    });
    const failing = { ...fakeAgent, callerIsAllowlistedAgentParticipant: membership };
    await expect(ContextGraphResolveMethods.prototype.listContextGraphsFromProjection.call(
      failing as never, { callerAgentAddress: CALLER_ADDRESS })).rejects.toThrow('membership storage failed');
    const started = membership.mock.calls.length;
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(membership).toHaveBeenCalledTimes(started);

    const requests = vi.fn(() => new Promise<never>(() => {}));
    const blocked = Object.assign(fakeAgent, {
      localApprovedAgentByCG: new Map(IDS.map(id => [id, CALLER_ADDRESS])),
      readRequesterJoinRequestState: requests,
    });
    vi.useFakeTimers();
    try {
      // First saturate physical slots, then charge queued rows against one
      // list-wide allowance even when there are many batches.
      for (let pass = 0; pass < 2; pass++) {
        const start = Date.now();
        const listing = (ContextGraphResolveMethods.prototype.listContextGraphsFromProjection as any)
          .call(blocked, { callerAgentAddress: CALLER_ADDRESS });
        await vi.runAllTimersAsync();
        expect(await listing).toEqual(rows);
        expect(Date.now() - start).toBeLessThanOrEqual(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS + 4 * IDS.length);
        expect(requests).toHaveBeenCalledTimes(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY);
      }
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('holds HTTP listing slots through the response body (managed %s)', async managedByDkg => {
    vi.useFakeTimers();
    const recover = vi.fn();
    const options = { queryEndpoint: 'http://127.0.0.1:7878/query', timeout: 500, now: () => performance.now() };
    const store = managedByDkg ? createManagedOxigraphSparqlStoreV1({ ...options,
      managedRecovery: { readState: () => ({ recovering: false, generation: 0 }), recover },
    }) : new SparqlHttpStore(options);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let active = 0, peak = 0, headers = 0;
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      peak = Math.max(peak, ++active);
      // Block evaluation until the caller leaves. Then return headers and
      // keep the body open through another listing deadline.
      if (headers < 2) await new Promise(resolve => setTimeout(resolve, 110));
      if (init?.signal?.aborted) throw init.signal.reason;
      headers++;
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await gate;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ head: { vars: ['status'] }, results: { bindings: [] } })));
          controller.close();
          active--;
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/sparql-results+json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const listing = new ListingJoinState(2).bind({
      store, getApprovedAgent: () => CALLER_ADDRESS,
      readRequesterJoinRequestState: async (_id, _address, signal) => {
        await store.query('SELECT ?status WHERE { ?s ?p ?status } LIMIT 1', { signal });
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const rows = ['first', 'second'].map(id => ({ id, callerInvolved: false }));
    const run = () => listing.enrich(rows, CALLER_ADDRESS, 100);
    try {
      for (let pass = 0; pass < 2; pass++) {
        const before = Date.now();
        const pending = run();
        await vi.advanceTimersByTimeAsync(100);
        expect(await pending).toEqual({ annotated: rows, complete: false });
        expect(Date.now() - before).toBe(100);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(active).toBe(2);
        expect(headers).toBe(pass === 0 ? 0 : 2);
      }
      release();
      await vi.advanceTimersByTimeAsync(1);
      const retry = run();
      await vi.advanceTimersByTimeAsync(100);
      const result = await retry;
      expect(result.complete).toBe(true);
      expect(result.annotated.map(row => row.joinState)).toEqual(Array(2).fill('approved-metadata-pending'));
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(peak).toBe(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(recover).not.toHaveBeenCalled();
      if (managedByDkg) {
        fetch.mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))));
        const abandoned = listing.enrich(rows.slice(0, 1), CALLER_ADDRESS, 100);
        await vi.advanceTimersByTimeAsync(100);
        expect((await abandoned).complete).toBe(false);
        await vi.advanceTimersByTimeAsync(399);
        expect(recover).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(recover).toHaveBeenCalledExactlyOnceWith('query');
      }
    } finally {
      release();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await store.close();
    }
  });

  it.each(['requester', 'metadata'])('holds the real %s query slot through a worker timeout', async phase => {
    const store = new OxigraphWorkerStore(undefined, { operationTimeoutMs: 80 });
    const worker: Worker = Reflect.get(store, 'worker');
    const post = worker.postMessage.bind(worker);
    const held: unknown[] = [];
    const cap = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY;
    const ids = IDS.slice(0, cap);
    const projection = new ContextGraphMetaProjection(store);
    vi.spyOn(projection, 'listDeclaredContextGraphIds').mockResolvedValue(ids);
    const cache = new Map();
    const host = {
      contextGraphMetaProjection: projection,
      subscribedContextGraphs: new Map(), wireIdToLocalCgId: new Map(), onChainContextGraphFacts: new Map(),
      store, requesterJoinStateCache: () => cache, fenceRequesterJoinStateChange() {},
      getCgMeta: async (id: string) => ({ ...projectedMeta(id), accessPolicy: 'public' }),
      curatorDidMatchesChecksumAgent: () => false, callerIsAllowlistedAgentParticipant: async () => false,
      localApprovedAgentByCG: new Map(ids.map(id => [id, CALLER_ADDRESS])),
      readRequesterJoinRequestState: JoinRequestMethods.prototype.readRequesterJoinRequestState,
      getOwnCgMetaFacts: ContextGraphResolveMethods.prototype.getOwnCgMetaFacts,
    };
    const list = () => ContextGraphResolveMethods.prototype.listContextGraphsFromProjection.call(
      host as never, { callerAgentAddress: CALLER_ADDRESS });
    const errors: unknown[] = [];
    const query = store.query.bind(store);
    const trace = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      try { return await query(sparql, options); }
      catch (error) { errors.push(error); throw error; }
    });
    const intercept = vi.spyOn(worker, 'postMessage');
    try {
      for (const id of ids) await JoinRequestMethods.prototype.writeRequesterJoinRequestState.call(
        host as never, id, CALLER_ADDRESS, { status: 'approved', requestGeneration: '0x' + 'ab'.repeat(32) });
      await store.flush();
      cache.clear();
      intercept.mockImplementation(message => {
        const { method, args } = message as { method: string; args: string[] };
        if (method === 'query' && args[0]!.includes(phase === 'requester' ? 'SELECT ?status ?generation' : 'SELECT ?p ?o WHERE')) {
          held.push(message);
        } else post(message);
      });
      await list();
      // Logical cancellation is prompt. The surrounding plan still owns
      // each physical slot until its specific worker reply arrives.
      expect(errors).toHaveLength(cap);
      expect(errors.every(err => (err as { code?: string }).code === 'OXIGRAPH_WORKER_OP_TIMEOUT')).toBe(true);
      const pattern = phase === 'requester' ? 'SELECT ?status ?generation' : 'SELECT ?p ?o WHERE';
      const owned = trace.mock.calls.filter(([q, options]) => q.includes(pattern) && options?.signal);
      expect(owned).toHaveLength(cap);
      expect(held.every(message => !('waitForWorkerRetirement' in (message as { args: object[] }).args[1]!))).toBe(true);
      await list();
      expect(held).toHaveLength(cap);
      intercept.mockRestore();
      for (const message of held.splice(0)) post(message);
      await store.flush();
      expect(errors).toHaveLength(cap);
      expect(errors[0]).toMatchObject({ code: 'OXIGRAPH_WORKER_OP_TIMEOUT' });
      expect((await list()).filter(row => row.joinState)).toHaveLength(cap);
    } finally {
      intercept.mockRestore();
      for (const message of held) post(message);
      trace.mockRestore();
      await store.close();
    }
  });

  it.each([false, true])('shares the projection read cap across callers (timeout %s)', async timeout => {
    vi.useFakeTimers();
    const cap = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY;
    const other = '0x2222222222222222222222222222222222222222';
    const first = IDS.slice(0, cap);
    const second = IDS[cap]!;
    const hidden = IDS[cap + 1]!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let active = 0;
    let peak = 0;
    const reads: string[] = [];
    const host = {
      contextGraphMetaProjection: { listDeclaredContextGraphIds: async () => [...first, second, hidden] },
      subscribedContextGraphs: new Map(), wireIdToLocalCgId: new Map(), onChainContextGraphFacts: new Map(),
      store: { listGraphsByPrefix: async () => [] },
      getCgMeta: async (id: string) => ({ ...projectedMeta(id), accessPolicy: id === hidden ? 'private' : 'public' }),
      curatorDidMatchesChecksumAgent: () => false,
      callerIsAllowlistedAgentParticipant: async () => false,
      localApprovedAgentByCG: new Map([...first, second, hidden].map(id => [id, first.includes(id) ? CALLER_ADDRESS : other])),
      readRequesterJoinRequestState: async () => ({ status: 'approved', requestGeneration: '1' }),
      getOwnCgMetaFacts: async (id: string, options?: { signal?: AbortSignal }) => {
        reads.push(id);
        peak = Math.max(++active, peak);
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        await held.finally(() => { active--; });
        return projectedMeta(id);
      },
    };
    const list = (callerAgentAddress: string) =>
      ContextGraphResolveMethods.prototype.listContextGraphsFromProjection.call(host as never, { callerAgentAddress });
    try {
      const a = list(CALLER_ADDRESS);
      await vi.advanceTimersByTimeAsync(0);
      expect(active).toBe(cap);
      const b = list(other);
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toHaveLength(cap);
      if (timeout) {
        await vi.advanceTimersByTimeAsync(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS + 1);
        for (const row of [...await a, ...await b]) expect(row.joinState).toBeUndefined();
        const again = list(other);
        await vi.advanceTimersByTimeAsync(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS + 1);
        await again;
        expect(reads).toHaveLength(cap);
      }
      release();
      await vi.advanceTimersByTimeAsync(0);
      if (!timeout) expect((await a).filter(r => r.joinState)).toHaveLength(cap);
      const rows = await (timeout ? list(other) : b);
      expect(rows.find(r => r.id === second)?.joinState).toBe('approved-metadata-pending');
      expect(rows.some(r => r.id === hidden)).toBe(false);
      expect(reads).not.toContain(hidden);
      expect(peak).toBe(cap);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it.each(['complete', 'blocked', 'staggered'])('shares a legacy join deadline after membership checks (%s)', async mode => {
    const stalled = mode !== 'complete';
    const cap = DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY;
    vi.useFakeTimers();
    const probe = concurrencyProbe();
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    let started: number | undefined;
    const read = vi.fn(async () => {
      if (stalled) {
        started ??= performance.now();
        if (mode === 'staggered' && read.mock.calls.length <= cap) {
          await new Promise(resolve => setTimeout(resolve, DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS - 10));
        } else {
          vi.setSystemTime(Date.now() - 60_000);
          await gate;
        }
      }
      return { status: 'approved', requestGeneration: '1' };
    });
    const fakeAgent = {
      subscribedContextGraphs: new Map(),
      wireIdToLocalCgId: new Map(),
      onChainContextGraphFacts: new Map(),
      store: {
        query: async () => ({
          type: 'bindings',
          bindings: IDS.map((id) => ({
            ctxGraph: contextGraphDataUri(id),
            name: `"${id}"`,
          })),
        }),
        listGraphsByPrefix: async () => [],
      },
      rfc64AuthorityReadCoordinatorV1: new Rfc64AuthorityReadCoordinatorV1(),
      resolveFinalizedContextGraphAuthorityTargetsV1: async () => ({
        kind: 'legacy-current' as const,
      }),
      readLocalContextGraphRegistrationStatus: async () => probe.run('registered'),
      getContextGraphOnChainId: async () => probe.run(undefined),
      getCgMeta: async (id: string) => probe.run(projectedMeta(id)),
      getContextGraphCurator: async () => probe.run(undefined),
      isPrivateContextGraph: async () => probe.run(false),
      curatorDidMatchesChecksumAgent: () => false,
      localApprovedAgentByCG: new Map(IDS.map(id => [id, CALLER_ADDRESS])),
      callerIsAllowlistedAgentParticipant: async () => {
        await new Promise(resolve => setTimeout(resolve, DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS + 5));
        return false;
      },
      readRequesterJoinRequestState: read,
      getOwnCgMetaFacts: async (id: string) => projectedMeta(id),
    };
    try {
      const list = (ContextGraphResolveMethods.prototype as any).listContextGraphsUncached.call(fakeAgent, CALLER_ADDRESS, true);
      await vi.runAllTimersAsync();
      const result = await list;
      if (stalled) expect(performance.now() - started!).toBe(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS);
      expect(result.rows).toHaveLength(IDS.length);
      expect(read).toHaveBeenCalledTimes(mode === 'staggered' ? 2 * cap : stalled ? cap : IDS.length);
      expect(result.rows.filter((row: { joinState?: string }) => row.joinState)).toHaveLength(mode === 'staggered' ? cap : stalled ? 0 : IDS.length);
      expect(result.cacheable).toBe(!stalled);
    } finally {
      releaseGate();
      vi.useRealTimers();
    }
    expect(probe.peak()).toBeGreaterThan(1);
    expect(probe.peak()).toBeLessThanOrEqual(DKGAgentBase.LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY);
  });
});
