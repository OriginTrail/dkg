import { CALLER_ADDRESS, projectedMeta, IDS } from './support/listing-join-fixture.js';
import { ListingJoinState } from '../src/internal/context-graph-authority/listing-join-state.js';
import { describe, expect, it, vi } from 'vitest';
import type { Worker } from 'node:worker_threads';
import { findTripleStoreCapability, createTripleStore, OxigraphWorkerStore, SparqlHttpStore, StorePriorityScheduler, createManagedOxigraphSparqlStoreV1 } from '@origintrail-official/dkg-storage';
import { JoinRequestMethods } from '../src/dkg-agent-join.js';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';

describe('listing query retirement', () => {
  it('rotates from the last dispatched HTTP read, skipping cancelled queue entries', async () => {
    vi.useFakeTimers();
    const scheduler = new StorePriorityScheduler({ maxConcurrent: 1, ackReservedSlots: 0,
      normalReservedSlots: 0, healthReservedSlots: 0, backgroundReservedSlots: 0 });
    const store = new SparqlHttpStore({ queryEndpoint: 'http://listing.test/query', scheduler,
      timeout: 500, now: () => performance.now() });
    const starts: string[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const name = String(init.body).includes('<urn:slow>') ? 'slow' : 'fast';
      starts.push(name);
      if (name === 'slow') await new Promise(resolve => setTimeout(resolve, 110));
      return new Response(JSON.stringify({ head: { vars: ['status'] }, results: { bindings: [] } }),
        { headers: { 'content-type': 'application/sparql-results+json' } });
    });
    const rows = ['slow', 'fast'].map(id => ({ id, callerInvolved: false }));
    const listing = new ListingJoinState(2, {
      store,
      readRequesterJoinRequestState: async (id, _address, signal) => {
        await store.query(`SELECT ?status WHERE { <urn:${id}> ?p ?status } LIMIT 1`, { signal });
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const run = () => listing.enrich(() => CALLER_ADDRESS, rows, CALLER_ADDRESS, 100);
    try {
      const first = run();
      await vi.advanceTimersByTimeAsync(111);
      expect(await first).toEqual({ annotated: rows, complete: false });
      expect(starts).toEqual(['slow']);
      const retry = run();
      await vi.advanceTimersByTimeAsync(111);
      expect(starts).toEqual(['slow', 'fast', 'slow']);
      expect(await retry).toEqual({ annotated: [rows[0], { ...rows[1], joinState: 'approved-metadata-pending' }], complete: false });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await store.close();
    }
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
    const listing = new ListingJoinState(2, {
      store,
      readRequesterJoinRequestState: async (_id, _address, signal) => {
        await store.query('SELECT ?status WHERE { ?s ?p ?status } LIMIT 1', { signal });
        return { status: 'approved', requestGeneration: '1' };
      },
      getOwnCgMetaFacts: async id => projectedMeta(id),
    });
    const rows = ['first', 'second'].map(id => ({ id, callerInvolved: false }));
    const run = () => listing.enrich(() => CALLER_ADDRESS, rows, CALLER_ADDRESS, 100);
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
        const abandoned = listing.enrich(() => CALLER_ADDRESS, rows.slice(0, 1), CALLER_ADDRESS, 100);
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
    const store = await createTripleStore({ backend: 'oxigraph-worker', options: { operationTimeoutMs: 80 } });
    const adapter = findTripleStoreCapability(store, (v): v is OxigraphWorkerStore => v instanceof OxigraphWorkerStore)!;
    expect(adapter).not.toBe(store);
    const worker: Worker = Reflect.get(adapter, 'worker');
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
      await adapter.flush();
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
      await adapter.flush();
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
});
