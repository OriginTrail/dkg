import { describe, expect, it, vi } from 'vitest';
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { BlazegraphStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';
import { createResponderExactDataSessionMemo, readExactDataSessionPage } from '../src/sync/responder/exact-data-session.js';
import {
  createResponderPageOnlyExactDataSessionMemo as createResponderPageOnlyExactGraphPlanMemo,
  createResponderSyncRowListMemo,
  readDurableDataPage,
} from '../src/sync/responder/graph-plan.js';
import type { ExactAssetExportCache, ExactAssetExportLease } from '../src/sync/responder/exact-asset-export-cache.js';
import { createSyncResponderSnapshotBudget } from '../src/sync/responder/snapshot-budget.js';
import { confirmedAsset } from './_helpers/confirmed-asset.js';

async function fixture() {
  const contextGraphId = 'exact-session-owner';
  const { assetUal, graph, payload, metadata } = confirmedAsset(contextGraphId, 1, 4);
  const store = new OxigraphStore();
  await store.insert([...metadata, ...payload]);
  const originalQuery = store.query.bind(store);
  const query = vi.spyOn(store, 'query');
  const budget = createSyncResponderSnapshotBudget({ maxRows: 10_000, maxBytesEstimate: 8 * 1024 * 1024,
    maxSnapshotRows: 1, maxSnapshotBytesEstimate: 4 * 1024 * 1024 });
  const params = { store, contextGraphId, assetUals: [assetUal], sinceBatchId: null,
    graphMembership: createGraphMembershipSnapshot([]), exactGraphReadMode: 'page-only' as const,
    exactGraphPlanMemo: createResponderPageOnlyExactGraphPlanMemo(60_000, 8, budget),
    exactGraphPlanCacheKey: 'owner-session', offset: 0, limit: 2 };
  return { store, graph, payload, params, query, originalQuery, budget, async changeMetadata() {
    await store.insert([{ graph: `did:dkg:context-graph:${contextGraphId}/_meta`, subject: assetUal,
      predicate: 'urn:changed-metadata', object: '"changed"' }]);
  }, async close() { query.mockRestore(); await store.close(); } };
}

describe('exact DATA session owner boundaries', () => {
  it.each(['page-only', 'session-snapshot'] as const)('retries failed generation replacement with a fresh selected-DATA manifest (%s)', async mode => {
    const f = await fixture();
    try {
      const newUal = f.params.assetUals[0].replace(/\/1$/, '/2');
      const graph = knowledgeAssetLayerGraphUri(f.params.contextGraphId, MemoryLayer.VerifiableMemory,
        createGraphKnowledgeAssetScope(newUal, 1));
      const payload: Quad[] = [{ graph, subject: 'urn:new:asset', predicate: 'urn:value', object: '"new"' }];
      const params = { ...f.params, assetUals: [...f.params.assetUals, newUal],
        exactGraphReadMode: mode === 'page-only' ? 'page-only' as const : 'snapshot-or-page' as const,
        exactGraphPlanMemo: createResponderExactDataSessionMemo(),
        rowListCacheScope: 'same-selected-data-scope',
        ...(mode === 'session-snapshot' ? { rowListMemo: createResponderSyncRowListMemo() } : {}),
      };
      const old = await readExactDataSessionPage({ ...params, refreshRowList: true, refreshGeneration: 'old' });
      expect(old.rows.map(row => row.s)).toEqual(f.payload.slice(0, 2).map(q => q.subject));
      const metadata = generateGraphKnowledgeAssetMetadata({ ual: newUal, contextGraphId: params.contextGraphId,
        assertionGraph: graph, assertionVersion: '1', merkleRoot: computeFlatKCRootV10(payload, []),
        publisherPeerId: 'publisher', accessPolicy: 'public', timestamp: new Date(0),
        publicTripleCount: 1, privateTripleCount: 0,
      }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
        txHash: `0x${'22'.repeat(32)}`, batchId: 2n, blockNumber: 2, blockTimestamp: 0,
        publisherAddress: '0x00000000000000000000000000000000000000ab', chainId: '31337',
      } } });
      await f.store.insert([...metadata, ...payload]);
      let failDiscovery = true;
      f.query.mockImplementation(async (sparql, options) => {
        if (failDiscovery && options?.source === 'sync.responder.readGraphScopedVmManifest') {
          failDiscovery = false; throw new Error('temporary selected-DATA discovery failure');
        }
        return f.originalQuery(sparql, options);
      });
      await expect(readExactDataSessionPage({ ...params, refreshRowList: true, refreshGeneration: 'new' }))
        .rejects.toThrow('temporary selected-DATA discovery failure');
      const retried = { ...params, refreshRowList: false, refreshGeneration: 'new' };
      const rows = [];
      for (const offset of [0, 2, 4]) rows.push(...(await readExactDataSessionPage({ ...retried, offset })).rows);
      expect(rows.map(row => row.s)).toEqual([...f.payload, ...payload].map(q => q.subject));
      expect(f.query.mock.calls.filter(([, options]) => options?.source === 'sync.responder.readGraphScopedVmManifest'))
        .toHaveLength(3);
    } finally { await f.close(); }
  });

  it('scopes both manifest reads to the requested assets, ignoring unrelated corrupt markers', async () => {
    const f = await fixture();
    try {
      const unrelated = f.params.assetUals[0]!.replace('/1', '/2');
      await f.store.insert([{ graph: `did:dkg:context-graph:${f.params.contextGraphId}/_meta`,
        subject: unrelated, predicate: 'http://dkg.io/ontology/contentScopeVersion', object: '"999"' }]);
      const page = await readExactDataSessionPage(f.params);
      expect(page.rows).toHaveLength(2);
      const manifestReads = f.query.mock.calls.filter(([, options]) =>
        options?.source === 'sync.responder.readGraphScopedVmManifest'
        || options?.source === 'sync.responder.readGraphScopedVmManifestMarkers');
      expect(manifestReads).toHaveLength(2);
      for (const [sparql] of manifestReads) {
        expect(sparql).toContain(`VALUES ?ual { <${f.params.assetUals[0]}> }`);
        expect(sparql).not.toContain(`<${unrelated}>`);
      }
    } finally { await f.close(); }
  });

  it('releases an unadopted response lease when the source changes during its read', async () => {
    const f = await fixture();
    try {
      const release = vi.fn();
      const lease: ExactAssetExportLease = { identity: 'validated-identity', release,
        rows: f.payload.map(q => ({ s: q.subject, p: q.predicate, o: q.object, g: q.graph })),
        assertCurrent: vi.fn(async () => {}) };
      const acquire = vi.fn(async () => { await f.changeMetadata(); return lease; });
      const params = { ...f.params, maxPageBytes: 4096, exactAssetExportCache: { acquire } as unknown as ExactAssetExportCache };
      await expect(readExactDataSessionPage(params)).rejects.toThrow(/store revision changed/);
      expect(release).toHaveBeenCalledOnce();
      await expect(readExactDataSessionPage({ ...params, offset: 2 })).rejects.toThrow(/store revision changed/);
      expect(acquire).toHaveBeenCalledOnce();
      expect(f.query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readExactGraphRowsPage')).toBe(false);
    } finally { await f.close(); }
  });

  it.each(['limits its answers', 'is asked for the size'] as const)('reads the assets of a page one after the other, and none beyond the one that fills it, from a store that %s', async kind => {
    const f = await fixture();
    try {
      const more = [2, 3].map(number => confirmedAsset(f.params.contextGraphId, number, 100));
      await f.store.insert(more.flatMap(asset => [...asset.metadata, ...asset.payload]));
      const http = new BlazegraphStore('http://127.0.0.1:1/unused');
      vi.spyOn(http, 'query').mockImplementation((sparql, options) => f.store.query(sparql, options));
      const assets = [{ graph: f.graph, payload: f.payload }, ...more];
      const wanted = assets.flatMap(asset => asset.payload);
      const { signal } = new AbortController();
      const read = async (offset: number) => {
        f.query.mockClear();
        const { rows } = await readExactDataSessionPage({ ...f.params, store: kind === 'limits its answers' ? http : f.store, signal,
          offset, limit: 1_000, maxPageBytes: 6_000, assetUals: [...f.params.assetUals, ...more.map(asset => asset.assetUal)] });
        const of = (source: string) => f.query.mock.calls.filter(([, options]) => options?.source === source).map(([sparql, options]) => {
          expect(options?.priority).toBe('background');
          expect(options?.signal).toBe(signal);
          return `${1 + assets.findIndex(({ graph }) => sparql.includes(`<${graph}>`))}: ${/LIMIT (\d+)/.exec(sparql)?.[1] ?? 'size'}`;
        });
        return { rows, reads: of('sync.responder.readExactGraphRowsPage'), sizes: of('sync.responder.readExactGraphSize') };
      };
      const pages = [await read(0)];
      const rows = [...pages[0]!.rows];
      while (rows.length < wanted.length) { pages.push(await read(rows.length)); rows.push(...pages.at(-1)!.rows); }
      expect(rows.map(row => [row.g, row.s, row.o])).toEqual(wanted.map(quad => [quad.graph, quad.subject, quad.object]));
      expect(pages[0]!.reads).toEqual(['1: 5', '2: 101']);
      // Every page: the rest of the asset that it starts in, then whole ones up to the row that no longer fits. Always one row more, which must not be there. A page that starts in the middle of an asset also reads the row before it.
      const ends = [4, 104, 204];
      let from = 0;
      for (const page of pages) {
        const [first, last] = [from, Math.min(from + page.rows.length, 203)].map(offset => ends.findIndex(end => offset < end)) as [number, number];
        expect(page.reads).toEqual(ends.slice(first, last + 1).map((end, i) => {
          const starts = [0, ...ends][first + i]!;
          return `${first + i + 1}: ${end + 1 - (from > starts ? from - 1 : starts)}`;
        }));
        from += page.rows.length;
      }
      // Each asset once, however many pages it takes. No question for the first one, whose rows fit whatever their length.
      expect(pages.length).toBeGreaterThan(3);
      expect(pages.flatMap(page => page.sizes)).toEqual(kind === 'limits its answers' ? [] : ['2: size', '3: size']);
    } finally { await f.close(); }
  });

  it('asks for the size of an asset again when the question has failed', async () => {
    const f = await fixture();
    try {
      const { assetUal, metadata, payload } = confirmedAsset(f.params.contextGraphId, 2, 100);
      await f.store.insert([...metadata, ...payload]);
      const isSize = (options?: { source?: string }) => options?.source === 'sync.responder.readExactGraphSize';
      let fails = true;
      f.query.mockImplementation(async (sparql, options) => {
        if (fails && isSize(options)) { fails = false; throw new Error('store is busy'); }
        return f.originalQuery(sparql, options);
      });
      const page = () => readExactDataSessionPage({ ...f.params, assetUals: [assetUal], limit: 1_000, maxPageBytes: 1024 * 1024 });
      await expect(page()).rejects.toThrow('store is busy');
      expect((await page()).rows.map(({ s }) => s)).toEqual(payload.map(({ subject }) => subject));
      expect(f.query.mock.calls.filter(([, options]) => isSize(options))).toHaveLength(2);
    } finally { await f.close(); }
  });

  it('keeps one retained manifest and bounded cursor reader after intrinsic snapshot fallback', async () => {
    const f = await fixture();
    try {
      const params = { ...f.params, rowListMemo: createResponderSyncRowListMemo(60_000, 8, { phase: 'durable_data', budget: f.budget }),
        refreshRowList: true };
      const first = await readDurableDataPage(params);
      const last = await readDurableDataPage({ ...params, offset: 2, refreshRowList: false });
      expect([...first, ...last].map(row => row.s)).toEqual(f.payload.map(row => row.subject));
      expect(await readDurableDataPage({ ...params, offset: 4, refreshRowList: false })).toEqual([]);
      expect(f.query.mock.calls.filter(([, options]) => options?.source === 'sync.responder.readGraphScopedVmManifest')).toHaveLength(1);
      expect(f.query.mock.calls.some(([sparql, options]) => options?.source === 'sync.responder.readExactGraphRowsPage'
        && sparql.includes('FILTER'))).toBe(true);
      const retained = await params.exactGraphPlanMemo.get('owner-session', async () => { throw new Error('must retain session'); }, { requireExisting: true });
      expect(retained!.graphPlan.cursors.size).toBeLessThanOrEqual(512);
      await f.changeMetadata();
      await expect(readDurableDataPage({ ...params, offset: 2, refreshRowList: false })).rejects.toThrow(/store revision changed/);
    } finally { await f.close(); }
  });
});
