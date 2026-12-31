import { describe, expect, it, vi } from 'vitest';
import {
  createResponderExactDataSessionMemo as createResponderExactGraphPagePlanMemo,
  createResponderPageOnlyExactGraphPlanMemo,
  readDurableDataPageWithLease,
  type SyncRow,
} from '../src/sync/responder/graph-plan.js';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';
import {
  createBoundedExactAssetExportCache,
  type ExactAssetExportLease,
} from '../src/sync/responder/exact-asset-export-cache.js';
import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { BlazegraphStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  computeFlatKCRootV10,
  generateGraphKnowledgeAssetMetadata,
} from '@origintrail-official/dkg-publisher';
import { createSyncResponderSnapshotBudget } from '../src/sync/responder/snapshot-budget.js';
import { fetchSyncPages } from '../src/sync/requester/page-fetch.js';
import { MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { SYNC_REQUEST_PAGE_SIZE } from '../src/dkg-agent-constants.js';
import { serializeResponderRows } from '../src/sync/responder/row-serialization.js';

function budget(maxBytesEstimate = 2 * 1024 * 1024) {
  return createSyncResponderSnapshotBudget({
    maxRows: 1, maxBytesEstimate, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 1,
  });
}

function plan(graph = 'urn:exact:one') {
  return {
    entries: [{ graph, rowCount: 2 }], totalRows: 2,
    pagedGraphs: new Set([graph]), cursors: new Map([[0, null]]),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

describe('page-only exact plan ownership and bounds', () => {
  it('takes a new token for every fetch of an asset that starts at its first row', async () => {
    const tokens: string[] = [];
    let round = 0;
    const params: Parameters<typeof fetchSyncPages>[0] = {
      ctx: { kind: 'system', id: 'exact-expiry', startedAt: Date.now() } as never,
      remotePeerId: 'exact-expiry-peer', contextGraphId: 'exact-expiry-cg',
      includeSharedMemory: false, phase: 'data', graphUri: 'urn:exact-expiry',
      assetUals: ['did:dkg:hardhat:31337/0x0000000000000000000000000000000000000001/1'],
      deadline: Date.now() + 5000, syncPageTimeoutMs: 1000,
      syncRouterAttempts: 1, syncPageRetryAttempts: 1, syncPageSize: SYNC_REQUEST_PAGE_SIZE,
      syncDeniedResponse: '#DENIED', debugSyncProgress: false, protocolSync: '/test/sync',
      checkpointStore: new MemorySyncCheckpointStore(), forceFreshSession: false,
      buildSyncRequest: async (_cg, _offset, _limit, _swm, _peer, _phase, _ref, _batch, token) => {
        tokens.push(token!);
        return new Uint8Array();
      },
      parseAndFilter: async () => ({ quads: [], totalQuads: 0 }),
      send: async () => {
        if (round === 0) throw new Error('stream reset');
        if (round === 1) {
          throw new Error('Sync session exact-graph plan expired: store revision changed before page completion');
        }
        return new Uint8Array();
      },
      logWarn: () => {}, logInfo: () => {}, logDebug: () => {},
    };
    await expect(fetchSyncPages(params)).rejects.toThrow('stream reset');
    round = 1;
    await expect(fetchSyncPages(params)).rejects.toThrow('store revision changed');
    round = 2;
    await fetchSyncPages(params);
    expect(tokens).toHaveLength(3);
    expect(new Set(tokens).size).toBe(3);
  });

  /** A peer with `rows` pages of one row each. `before` may throw instead of the peer's answer. */
  function pagesOf(rows: number, includeSharedMemory: boolean, before: (asked: ReadonlyArray<{ offset: number; token: string }>) => void) {
    const asked: Array<{ offset: number; token: string }> = [];
    const params: Parameters<typeof fetchSyncPages>[0] = {
      ctx: { kind: 'system', id: 'later-pages', startedAt: Date.now() } as never,
      remotePeerId: 'later-pages-peer', contextGraphId: 'later-pages-cg',
      includeSharedMemory, phase: 'data', graphUri: 'urn:later-pages',
      deadline: Date.now() + 10_000, syncPageTimeoutMs: 1000,
      syncRouterAttempts: 1, syncPageRetryAttempts: 3, syncPageSize: 1,
      syncDeniedResponse: '#DENIED', debugSyncProgress: false, protocolSync: '/test/sync',
      checkpointStore: new MemorySyncCheckpointStore(), forceFreshSession: false,
      buildSyncRequest: async (_cg, offset, _limit, _swm, _peer, _phase, _ref, _batch, token) => {
        asked.push({ offset, token: token! });
        return new Uint8Array();
      },
      parseAndFilter: async (body) => ({ quads: [], totalQuads: body ? 1 : 0 }),
      send: async () => {
        before(asked);
        return new TextEncoder().encode(asked.at(-1)!.offset < rows ? 'row' : '');
      },
      logWarn: () => {}, logInfo: () => {}, logDebug: () => {},
    };
    return { asked, fetch: () => fetchSyncPages(params) };
  }

  it.each([
    'Shared memory data sync session snapshot expired before page completion',
    'Durable data sync session was superseded before page completion',
  ])('asks once for a later page of a session that the peer has dropped, and starts afresh next time: %s', async (dropped) => {
    let has: string | undefined;
    const peer = pagesOf(3, true, (asked) => {
      const { offset, token } = asked.at(-1)!;
      if (offset === 0) has = token;
      else if (asked.length === 3) has = undefined;
      if (has !== token) throw new Error(dropped);
    });
    await expect(peer.fetch()).rejects.toThrow(dropped);
    expect(peer.asked.map(({ offset }) => offset)).toEqual([0, 1, 2]);
    await peer.fetch();
    expect(peer.asked.slice(3).map(({ offset }) => offset)).toEqual([0, 1, 2, 3]);
    expect(peer.asked[3]!.token).not.toBe(peer.asked[2]!.token);
  });

  it('asks again for a later page when the peer only has no room for the asset at the moment', async () => {
    const peer = pagesOf(2, true, (asked) => {
      if (asked.length === 2) throw new Error('Sync session exact asset export expired: export unavailable before page completion');
    });
    expect((await peer.fetch()).completed).toBe(true);
    expect(peer.asked.map(({ offset }) => offset)).toEqual([0, 1, 1, 2]);
    expect(new Set(peer.asked.map(({ token }) => token)).size).toBe(1);
  });

  it.each([
    'Sync session exact-graph plan expired: store revision is unstable',
    'Sync session exact asset export expired: export unavailable before page completion',
  ])('asks again with a new session when the peer cannot begin with the first one: %s', async (answer) => {
    const peer = pagesOf(0, false, (asked) => {
      if (asked.length === 1) throw new Error(answer);
    });
    expect((await peer.fetch()).completed).toBe(true);
    expect(new Set(peer.asked.map(({ token }) => token)).size).toBe(2);
  });

  it('physically drains an aborted load and never admits its late result', async () => {
    const retained = budget();
    const memo = createResponderPageOnlyExactGraphPlanMemo(1000, 2, retained);
    const load = deferred<ReturnType<typeof plan>>();
    const controller = new AbortController();
    let settled = false;
    const result = memo.get('peer/cg/selection/token', () => load.promise, { signal: controller.signal });
    const observed = result.catch((error: Error) => error).finally(() => { settled = true; });
    controller.abort(new Error('owned cancellation'));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(retained.stats().snapshots).toBe(0);
    load.resolve(plan());
    expect((await observed as Error).message).toBe('owned cancellation');
    expect(retained.stats().snapshots).toBe(0);
    expect(await memo.get('peer/cg/selection/token', () => Promise.resolve(plan()), {
      requireExisting: true,
    })).toBeNull();
  });

  it('drains an older pending refresh before loading a replacement plan', async () => {
    const memo = createResponderPageOnlyExactGraphPlanMemo(1000, 2, budget());
    const oldLoad = deferred<ReturnType<typeof plan>>();
    const old = memo.get('same-scope', () => oldLoad.promise);
    const replacementLoader = vi.fn(async () => plan('urn:exact:new'));
    const fresh = memo.get('same-scope', replacementLoader, { refresh: true });
    await Promise.resolve();
    expect(replacementLoader).not.toHaveBeenCalled();
    oldLoad.resolve(plan('urn:exact:old'));
    expect((await old)?.entries[0].graph).toBe('urn:exact:old');
    expect((await fresh)?.entries[0].graph).toBe('urn:exact:new');
    expect(replacementLoader).toHaveBeenCalledOnce();
  });

  it('reserves cursor bytes globally and enforces entry bounds at concurrent settlement', async () => {
    const retained = budget();
    const memo = createResponderPageOnlyExactGraphPlanMemo(1000, 1, retained);
    const a = deferred<ReturnType<typeof plan>>();
    const b = deferred<ReturnType<typeof plan>>();
    const first = memo.get('a', () => a.promise);
    const second = memo.get('b', () => b.promise);
    a.resolve(plan('urn:a'));
    await first;
    b.resolve(plan('urn:b'));
    await second;
    expect(retained.stats().snapshots).toBe(1);
    expect(retained.stats().bytesEstimate).toBeGreaterThanOrEqual(256 * 1024);
    expect(await memo.get('a', () => Promise.resolve(plan()), { requireExisting: true })).toBeNull();
    expect((await memo.get('b', () => Promise.resolve(plan()), { requireExisting: true }))?.entries[0].graph)
      .toBe('urn:b');
  });

  it('rejects oversized plan scalars without retaining them', async () => {
    const retained = budget();
    const memo = createResponderPageOnlyExactGraphPlanMemo(1000, 2, retained);
    await expect(memo.get('large', async () => plan(`urn:${'x'.repeat(300_000)}`)))
      .rejects.toThrow('snapshot');
    expect(retained.stats().snapshots).toBe(0);
  });
});

/**
 * The last two rows of the asset. Sorted by letters, as the store does it, the short text comes first. An export sorts
 * whole terms, and there the long one does. So a page of one kind doesn't go on where one of the other kind has ended.
 */
const SHORT = '"z"', LONG = '"z !"';

async function integerPageFixture() {
  const contextGraphId = 'exact-integer-page-order';
  const assetUal = 'did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ab/1';
  const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(assetUal, 1));
  const payload: Quad[] = Array.from({ length: 8_193 }, (_, index) => ({
    graph, subject: 'urn:integer-asset', predicate: 'urn:integer-value',
    object: index < 8_191 ? `"${index}"^^<http://www.w3.org/2001/XMLSchema#integer>` : index === 8_191 ? SHORT : LONG,
  }));
  const root = computeFlatKCRootV10(payload, []);
  const metadata = generateGraphKnowledgeAssetMetadata({
    ual: assetUal, contextGraphId, assertionGraph: graph, assertionVersion: '1',
    merkleRoot: root, publisherPeerId: 'publisher', accessPolicy: 'public', timestamp: new Date(0),
    publicTripleCount: payload.length, privateTripleCount: 0,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    txHash: `0x${'11'.repeat(32)}`, batchId: 1n, blockNumber: 1, blockTimestamp: 0,
    publisherAddress: '0x00000000000000000000000000000000000000ab', chainId: '31337',
  } } });
  const backing = new OxigraphStore();
  await backing.insert([...metadata, ...payload]);
  // Exercise the store's own sorting and the real root-verifying
  // export cache without starting an HTTP service. The HTTP adapter profile
  // supplies the bounded export capability; its query port uses the local store.
  const store = new BlazegraphStore('http://127.0.0.1:1/unused');
  const query = vi.spyOn(store, 'query').mockImplementation((sparql, options) => backing.query(sparql, options));
  const retained = createSyncResponderSnapshotBudget({ maxRows: 100_000,
    maxBytesEstimate: 384 * 1024 * 1024, maxSnapshotRows: 100_000,
    maxSnapshotBytesEstimate: 128 * 1024 * 1024 });
  const cache = createBoundedExactAssetExportCache({ store, budget: retained });
  const originalAcquire = cache.acquire;
  const acquire = vi.spyOn(cache, 'acquire');
  const memo = createResponderExactGraphPagePlanMemo(60_000, 8);
  const pressureId = Symbol('active-unrelated-response');
  const occupy = (megabytes = 320) => retained.admit({ id: pressureId, key: 'active-unrelated-response', rows: 0,
    bytesEstimate: megabytes * 1024 * 1024, phase: 'durable_data', controlPlane: true, onEvict: () => {} });
  const releasePressure = () => retained.remove(pressureId);
  const read = async (offset: number, key: string | undefined, limit = 8_192, assetUals = [assetUal],
    options: { signal?: AbortSignal; maxPageBytes?: number } = {}) => {
    const leases: ExactAssetExportLease[] = [];
    try {
      const page = await readDurableDataPageWithLease({ store,
        graphMembership: createGraphMembershipSnapshot([]),
        contextGraphId, sinceBatchId: null, offset, limit,
        assetUals, exactGraphReadMode: 'page-only',
        exactGraphPlanMemo: memo, exactGraphPlanCacheKey: key,
        maxPageBytes: options.maxPageBytes ?? 4 * 1024 * 1024, signal: options.signal, exactAssetExportCache: cache });
      if (page.responseLease) leases.push(page.responseLease);
      for (const lease of leases) await lease.assertCurrent();
      return page.rows;
    } finally { for (const lease of leases) lease.release(); }
  };
  const assertComplete = (rows: readonly SyncRow[]) => {
    expect(rows).toHaveLength(payload.length);
    expect(new Set(rows.map(row => row.o)).size).toBe(payload.length);
    expect(new Set(rows.map(row => row.o))).toEqual(new Set(payload.map(quad => quad.object)));
    expect(computeFlatKCRootV10(rows.map(row => ({
      graph: row.g, subject: row.s, predicate: row.p, object: row.o,
    })), [])).toEqual(root);
  };
  return { read, query, cache, acquire, occupy, releasePressure, assertComplete, retained, originalAcquire,
    contextGraphId, assetUal, graph,
    async changeMetadata() { await backing.insert([{ graph: `did:dkg:context-graph:${contextGraphId}/_meta`,
      subject: assetUal, predicate: 'urn:changed-immutable-metadata', object: '"changed"' }]); },
    async close() { releasePressure(); vi.restoreAllMocks(); await backing.close(); } };
}

describe('exact DATA session pagination order', () => {
  it('retains one validated singleton export identity across cached adaptive pages', async () => {
    const f = await integerPageFixture();
    try {
      const rows: SyncRow[] = [];
      let retainedAfterFirst: ReturnType<typeof f.retained.stats> | undefined;
      for (const limit of [64, 128, 256, 512, 8_192]) {
        const page = await f.read(rows.length, 'singleton-export-session', limit);
        expect(page).toHaveLength(Math.min(limit, 8_193 - rows.length));
        rows.push(...page);
        retainedAfterFirst ??= f.retained.stats();
        expect(f.retained.stats()).toEqual(retainedAfterFirst);
      }
      f.assertComplete(rows);
      const identity = (await f.acquire.mock.results[0]!.value)!.identity;
      expect(f.acquire).toHaveBeenCalledTimes(5);
      expect(f.acquire.mock.calls.map(([request]) => ({
        contextGraphId: request.contextGraphId, assetUal: request.assetUal,
        graph: request.graph, expectedRows: request.expectedRows, expectedIdentity: request.expectedIdentity,
      }))).toEqual(Array.from({ length: 5 }, (_, index) => ({
        contextGraphId: f.contextGraphId, assetUal: f.assetUal, graph: f.graph,
        expectedRows: 8_193, expectedIdentity: index === 0 ? undefined : identity,
      })));
      expect(f.query.mock.calls.filter(([, options]) => options?.source === 'sync.responder.readGraphScopedVmManifest'))
        .toHaveLength(1);
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
      // This adapter has no write revisions, so each page revalidates a fresh export.
      expect(f.cache.stats()).toEqual(expect.objectContaining({ exports: 5, cacheHits: 0, fallbacks: {} }));
    } finally { await f.close(); }
  });

  it('fences metadata changes before a cached singleton export continuation', async () => {
    const f = await integerPageFixture();
    try {
      const first = await f.read(0, 'singleton-export-session', 64);
      const identity = (await f.acquire.mock.results[0]!.value)!.identity;
      const retainedAfterFirst = f.retained.stats();
      await f.changeMetadata();
      await expect(f.read(first.length, 'singleton-export-session', 128)).rejects.toMatchObject({
        code: 'SYNC_EXACT_EXPORT_CHANGED', message: expect.stringMatching(/sync session.*expired/i),
      });
      expect(f.acquire.mock.calls[1]![0]).toMatchObject({
        assetUal: f.assetUal, graph: f.graph, expectedIdentity: identity,
      });
      expect(f.query.mock.calls.filter(([, options]) => options?.source === 'sync.responder.readGraphScopedVmManifest'))
        .toHaveLength(1);
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
      expect(f.retained.stats()).toEqual(retainedAfterFirst);
    } finally { await f.close(); }
  });

  it('uses store paging for a multiple-asset selection with only one confirmed match', async () => {
    const f = await integerPageFixture();
    try {
      const selected = [f.assetUal, `${f.assetUal.slice(0, -1)}2`];
      const first = await f.read(0, 'multiple-asset-session', 8_192, selected);
      const last = await f.read(first.length, 'multiple-asset-session', 8_192, selected);
      f.assertComplete([...first, ...last]);
      expect(first.at(-1)?.o).toBe(SHORT);
      expect(f.acquire).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it('expires an export-first session when admission later refuses export, then restarts completely on store pages', async () => {
    const f = await integerPageFixture();
    try {
      const first = await f.read(0, 'integer-session');
      expect(first).toHaveLength(8_192);
      expect(first.at(-1)?.o).toBe(LONG);
      f.occupy();
      await expect(f.read(first.length, 'integer-session')).rejects.toMatchObject({
        code: 'SYNC_EXACT_EXPORT_UNAVAILABLE', message: expect.stringMatching(/sync session.*expired/i),
      });
      expect(f.cache.stats().fallbacks['build-admission']).toBe(1);
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
      const restartedFirst = await f.read(0, 'store-restart-session');
      f.releasePressure();
      const restartedLast = await f.read(restartedFirst.length, 'store-restart-session');
      f.assertComplete([...restartedFirst, ...restartedLast]);
      expect(await f.read(8_193, 'store-restart-session')).toEqual([]);
      // Admission recovery must not switch the restarted session back to the export's order.
      expect(f.acquire).toHaveBeenCalledTimes(3);
    } finally { await f.close(); }
  });

  it('keeps store-first pagination when export admission becomes available between pages', async () => {
    const f = await integerPageFixture();
    try {
      f.occupy();
      const first = await f.read(0, 'integer-session');
      expect(first.at(-1)?.o).toBe(SHORT);
      f.releasePressure();
      const last = await f.read(first.length, 'integer-session');
      expect(last.map(row => row.o)).toEqual([LONG]);
      f.assertComplete([...first, ...last]);
      expect(f.acquire).toHaveBeenCalledOnce();
      const storeReads = f.query.mock.calls.filter(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage');
      // One read for each page. The second one begins with the row before it and asks for one after the end of the asset.
      expect(storeReads.map(([sparql]) => Number(/LIMIT\s+(\d+)/.exec(sparql)?.[1]))).toEqual([8_192, 3]);
    } finally { await f.close(); }
  });

  it('resolves one export reader while concurrent first pages await the same acquisition', async () => {
    const f = await integerPageFixture(), acquired = deferred<void>(), settle = deferred<void>();
    f.acquire.mockImplementationOnce(async request => {
      const lease = await f.originalAcquire(request); acquired.resolve(undefined);
      await settle.promise; return lease;
    });
    const first = f.read(0, 'concurrent-integer-session');
    let second: Promise<SyncRow[]> | undefined;
    try {
      await acquired.promise;
      second = f.read(0, 'concurrent-integer-session');
      // The second response must await the shared choice instead of beginning
      // a competing acquisition that could select a different row order.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.acquire).toHaveBeenCalledOnce();
      settle.resolve(undefined);
      const [firstRows, secondRows] = await Promise.all([first, second]);
      expect(secondRows).toEqual(firstRows);
      const last = await f.read(firstRows.length, 'concurrent-integer-session');
      f.assertComplete([...firstRows, ...last]);
      expect(f.acquire).toHaveBeenCalledTimes(3);
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
      expect(f.retained.stats()).toEqual({ snapshots: 0, rows: 0, bytesEstimate: 0 });
    } finally {
      settle.resolve(undefined); await Promise.allSettled([first, ...(second ? [second] : [])]); await f.close();
    }
  });

  it('keeps the selected export order when a concurrent first response cannot acquire its own lease', async () => {
    const f = await integerPageFixture(), acquired = deferred<void>(), settle = deferred<void>();
    const fenceEntered = deferred<void>(), finishFence = deferred<void>(), released = vi.fn();
    f.acquire.mockImplementationOnce(async request => {
      const lease = await f.originalAcquire(request); if (!lease) throw new Error('First lease absent');
      acquired.resolve(undefined); await settle.promise;
      return { ...lease, async assertCurrent() { fenceEntered.resolve(undefined); await finishFence.promise; await lease.assertCurrent(); },
        release() { released(); lease.release(); } };
    });
    const first = f.read(0, 'refused-concurrent-session');
    let second: Promise<SyncRow[]> | undefined;
    try {
      await acquired.promise; f.occupy(200);
      second = f.read(0, 'refused-concurrent-session');
      const refused = expect(second).rejects.toMatchObject({ code: 'SYNC_EXACT_EXPORT_UNAVAILABLE' });
      settle.resolve(undefined); await fenceEntered.promise; await refused;
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
      expect(released).not.toHaveBeenCalled();
      finishFence.resolve(undefined); const rows = await first;
      expect(released).toHaveBeenCalledOnce(); f.releasePressure();
      f.assertComplete([...rows, ...await f.read(rows.length, 'refused-concurrent-session')]);
    } finally {
      settle.resolve(undefined); finishFence.resolve(undefined); f.releasePressure();
      await Promise.allSettled([first, ...(second ? [second] : [])]); await f.close();
    }
  });

  it('settles and releases a cancelled first acquisition without cancelling its concurrent waiter', async () => {
    const f = await integerPageFixture(), acquired = deferred<void>(), settle = deferred<void>();
    const controller = new AbortController(), released = vi.fn();
    f.acquire.mockImplementationOnce(async request => {
      expect(request.signal).toBeUndefined();
      const lease = await f.originalAcquire(request); if (!lease) throw new Error('First lease absent');
      acquired.resolve(undefined); await settle.promise;
      return { ...lease, release() { released(); lease.release(); } };
    });
    let firstSettled = false;
    const first = f.read(0, 'cancelled-first-session', 64, [f.assetUal], { signal: controller.signal });
    void first.finally(() => { firstSettled = true; }).catch(() => {});
    let second: Promise<SyncRow[]> | undefined;
    try {
      await acquired.promise; controller.abort(new Error('cancel first response'));
      second = f.read(0, 'cancelled-first-session', 64);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(firstSettled).toBe(false); expect(released).not.toHaveBeenCalled();
      expect(f.acquire).toHaveBeenCalledOnce();
      const aborted = expect(first).rejects.toThrow('cancel first response');
      settle.resolve(undefined); await aborted;
      expect(await second).toHaveLength(64); expect(released).toHaveBeenCalledOnce();
      expect(f.acquire).toHaveBeenCalledTimes(2);
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
      expect(f.retained.stats()).toEqual({ snapshots: 0, rows: 0, bytesEstimate: 0 });
    } finally {
      settle.resolve(undefined); await Promise.allSettled([first, ...(second ? [second] : [])]); await f.close();
    }
  });

  it.each(['export', 'store'] as const)('continues every byte-truncated %s prefix using its actual returned offset', async mode => {
    const f = await integerPageFixture();
    try {
      if (mode === 'store') f.occupy();
      // This HTTP-profile fixture has no write revisions, so every export
      // page re-verifies the entire asset. Keep several real byte boundaries
      // without repeating that 8,193-row verification dozens of times.
      const maxPageBytes = 512 * 1024;
      const rows: SyncRow[] = [];
      let pages = 0;
      while (rows.length < 8_193) {
        const page = await f.read(rows.length, 'truncated-' + mode, 8_192, [f.assetUal], { maxPageBytes });
        expect(page.length).toBeGreaterThan(0); expect(page.length).toBeLessThan(8_192);
        expect(Buffer.byteLength(serializeResponderRows(page), 'utf8')).toBeLessThanOrEqual(maxPageBytes);
        rows.push(...page);
        pages++;
      }
      expect(pages).toBeGreaterThanOrEqual(3);
      f.assertComplete(rows);
      expect(await f.read(rows.length, 'truncated-' + mode, 8_192, [f.assetUal], { maxPageBytes })).toEqual([]);
      if (mode === 'export') {
        expect(f.cache.stats()).toEqual(expect.objectContaining({ exports: pages, cacheHits: 0, fallbacks: {} }));
      } else {
        expect(f.acquire).toHaveBeenCalledOnce();
      }
    } finally { await f.close(); }
  });

  it('uses store paging throughout stateless requests even when export admission changes', async () => {
    const f = await integerPageFixture();
    try {
      const first = await f.read(0, undefined);
      f.occupy();
      const last = await f.read(first.length, undefined);
      f.assertComplete([...first, ...last]);
      expect(f.acquire).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });
});
