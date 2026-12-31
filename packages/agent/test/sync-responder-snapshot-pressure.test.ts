import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';
import { estimateStringRowHeapBytes } from '../src/sync/memory-telemetry.js';
import { readExactGraphPlanSnapshot, readRowsPageFromExactGraphPlan, type ExactGraphPagePlan } from '../src/sync/responder/exact-graph-reader.js';
import { readDurableDataPage, readSwmMetaPage } from '../src/sync/responder/graph-plan.js';
import { readResponderRowsPage } from '../src/sync/responder/responder-row-page.js';
import { createSyncResponderSnapshotBudget } from '../src/sync/responder/snapshot-budget.js';
import { createResponderSyncRowListMemo } from '../src/sync/responder/snapshot-cache.js';

const contextGraphId = 'snapshot-pressure';
const graph = 'did:dkg:context-graph:' + contextGraphId + '/_shared_memory_meta';
const rows = Array.from({ length: 6 }, (_, i) => ({ s: 'urn:s:' + i, p: 'urn:p', o: '"value"', g: graph }));
const perRow = estimateStringRowHeapBytes(rows[0].s, rows[0].p, rows[0].o, graph);
const intrinsic = { maxRows: 1000, maxBytesEstimate: 1024 * 1024 };
it.each(['metadata', 'delta'])('orders equal-valued RDF terms across legacy %s pages', async lane => {
  const store = new OxigraphStore();
  try {
    const target = lane === 'metadata' ? graph : 'did:dkg:context-graph:' + contextGraphId;
    const inputs = ['"1"^^<http://www.w3.org/2001/XMLSchema#integer>', '"1.0"^^<http://www.w3.org/2001/XMLSchema#decimal>',
      '"1"', '"1"@de', '"1"@fr', 'urn:value', '"urn:value"'];
    await store.insert(inputs.map(object => ({ subject: 'urn:root', predicate: 'urn:p', object, graph: target })));
    const query = vi.spyOn(store, 'query');
    const read = (offset: number, limit: number) => {
      const common = { store, contextGraphId, graphMembership: createGraphMembershipSnapshot([target]), offset, limit };
      return lane === 'metadata'
        ? readSwmMetaPage({ ...common, registeredSubGraphNames: [], cutoffIso: null })
        : readDurableDataPage({ ...common, sinceBatchId: 1n });
    };
    const expected = (await read(0, 20)).map(row => row.o);
    expect(new Set(expected).size).toBe(inputs.length);
    for (const size of [1, 2, 3]) {
      const seen: string[] = [];
      for (let offset = 0; offset < inputs.length; offset += size) {
        seen.push(...(await read(offset, size)).map(row => row.o));
      }
      expect(seen).toEqual(expected);
    }
    const pages = query.mock.calls.filter(([text]) => text.includes('OFFSET'));
    expect(pages.length).toBeGreaterThan(inputs.length);
    for (const [text] of pages) expect(text).toContain('ORDER BY ?g ?s ?p STR(?o) DATATYPE(?o) LANG(?o) ?o');
  } finally {
    await store.close();
  }
});

function setup(maxRows: number, maxBytesEstimate = intrinsic.maxBytesEstimate) {
  const budget = createSyncResponderSnapshotBudget({
    maxRows, maxBytesEstimate, maxSnapshotRows: intrinsic.maxRows, maxSnapshotBytesEstimate: intrinsic.maxBytesEstimate,
  });
  const memo = createResponderSyncRowListMemo(60_000, 32, { phase: 'durable_data', budget });
  const other = createResponderSyncRowListMemo(60_000, 32, { phase: 'durable_meta', budget });
  const load = vi.fn(async (offset: number, limit: number) => rows.slice(offset, offset + limit));
  const page = (refresh = false) => readResponderRowsPage({ memo, key: 'new', refresh }, load, 0, 2);
  return { budget, memo, other, load, page };
}

describe('building sync snapshots under shared pressure (#1568)', () => {
  it('reads one overflow sentinel, then admits a retry against a released LRU entry', async () => {
    const { budget, other, page, load } = setup(6);
    await other.get('pinned', async () => rows.slice(0, 5));
    await expect(page()).rejects.toMatchObject({ reason: 'global_rows', rows: 2 });
    expect(load.mock.calls).toEqual([[0, 2, undefined]]);
    other.release('pinned', { graceMs: 30_000 });
    await expect(page()).resolves.toEqual(rows.slice(0, 2));
    expect(budget.stats()).toMatchObject({ snapshots: 1, rows: 6 });
  });

  it('credits the snapshot being replaced but invalidates stale rows on a rejected refresh', async () => {
    const { memo, other, page, load } = setup(6);
    await memo.get('new', async () => rows.slice(0, 2));
    await other.get('pinned', async () => rows.slice(0, 4));
    await expect(page(true)).rejects.toMatchObject({ reason: 'global_rows', rows: 3 });
    expect(load.mock.calls[0][1]).toBe(3);
    await expect(memo.get('new', async () => [], { requireExisting: true })).resolves.toBeNull();
    other.release('pinned');
    await expect(page()).resolves.toEqual(rows.slice(0, 2));
    await expect(page(true)).resolves.toEqual(rows.slice(0, 2));
  });

  it('keeps final admission authoritative if another session pins rows during a read', async () => {
    const { other, load, page } = setup(6);
    load.mockImplementationOnce(async () => {
      await other.get('concurrent', async () => rows.slice(0, 1));
      return rows;
    });
    await expect(page()).rejects.toMatchObject({ reason: 'global_rows' });
    other.release('concurrent');
    await expect(page()).resolves.toEqual(rows.slice(0, 2));
  });

  it('refuses a counted exact graph before fetching its payload and preserves intrinsic paging', async () => {
    const { other, memo } = setup(6);
    await other.get('pinned', async () => rows.slice(0, 3));
    const plan: ExactGraphPagePlan = {
      entries: [{ graph, rowCount: 6 }], totalRows: 6, pagedGraphs: new Set(), cursors: new Map(),
    };
    const store = new OxigraphStore();
    try {
      const spy = vi.spyOn(store, 'query');
      const cache = { memo, key: 'exact' };
      await expect(readExactGraphPlanSnapshot(store, plan, cache, intrinsic)).rejects.toMatchObject({ reason: 'global_rows' });
      await expect(readExactGraphPlanSnapshot(store, plan, cache, { ...intrinsic, maxRows: 5 }))
        .rejects.toMatchObject({ reason: 'snapshot_rows' });
      expect(spy).not.toHaveBeenCalled();
    } finally { await store.close(); }
  });

  it.each([6, 100])('pages provable intrinsic byte overflow despite pinned rows and bytes (row limit %i)', async total => {
    const { other, memo } = setup(total, perRow * 6);
    await other.get('pinned', async () => rows.slice(0, 3));
    const cache = { memo, key: 'intrinsic' };
    const limits = { ...intrinsic, maxBytesEstimate: 800 };
    const plan: ExactGraphPagePlan = {
      entries: [{ graph, rowCount: 6 }], totalRows: 6, pagedGraphs: new Set(), cursors: new Map(),
    };
    const store = new OxigraphStore();
    try {
      await store.insert(rows.map(({ s, p, o, g }) => ({ subject: s, predicate: p, object: o, graph: g })));
      const query = vi.spyOn(store, 'query');
      const loadSnapshot = vi.fn(() => readExactGraphPlanSnapshot(store, plan, cache, limits));
      await expect(loadSnapshot()).rejects.toMatchObject({ reason: 'snapshot_bytes', bytesEstimate: 960 });
      expect(query).not.toHaveBeenCalled();
      loadSnapshot.mockClear();
      const bounded = vi.fn((offset: number, limit: number) => readRowsPageFromExactGraphPlan(store, plan, offset, limit, limits));
      const page = (offset: number) => readResponderRowsPage(cache, bounded, offset, 2, undefined, { loadSnapshot });
      await expect(page(0)).resolves.toEqual(rows.slice(0, 2));
      await expect(page(2)).resolves.toEqual(rows.slice(2, 4));
      expect(loadSnapshot).toHaveBeenCalledOnce();
      expect(bounded).toHaveBeenCalledTimes(2);
      expect(plan.pagedGraphs.has(graph)).toBe(true);
    } finally { await store.close(); }
  });

  it('does not mark the exact graph as intrinsically oversized on transient byte pressure', async () => {
    const { other, memo } = setup(100, 6 * perRow);
    await other.get('pinned', async () => rows.slice(0, 1));
    const plan: ExactGraphPagePlan = {
      entries: [{ graph, rowCount: 6 }], totalRows: 6, pagedGraphs: new Set(), cursors: new Map(),
    };
    const store = new OxigraphStore();
    try {
      await store.insert(rows.map(({ s, p, o, g }) => ({ subject: s, predicate: p, object: o, graph: g })));
      const load = () => readExactGraphPlanSnapshot(store, plan, { memo, key: 'exact' }, intrinsic);
      await expect(load()).rejects.toMatchObject({ reason: 'global_bytes' });
      expect(plan.pagedGraphs.size).toBe(0);
      other.release('pinned');
      await expect(load()).resolves.toEqual(rows);
    } finally { await store.close(); }
  });

  it('coalesces equivalent builds and retries a tighter shared refusal for a waiting page', async () => {
    const { other, memo } = setup(100, 6 * perRow);
    await other.get('pinned', async () => rows.slice(0, 1));
    const plan: ExactGraphPagePlan = {
      entries: [{ graph, rowCount: rows.length }], totalRows: rows.length, pagedGraphs: new Set(), cursors: new Map(),
    };
    const store = new OxigraphStore();
    try {
      await store.insert(rows.map(({ s, p, o, g }) => ({ subject: s, predicate: p, object: o, graph: g })));
      const query = vi.spyOn(store, 'query');
      const build = () => readExactGraphPlanSnapshot(store, plan, { memo, key: 'exact' }, intrinsic);
      const first = expect(build()).rejects.toMatchObject({ reason: 'global_bytes' });
      const second = expect(build()).rejects.toMatchObject({ reason: 'global_bytes' });
      const page = readRowsPageFromExactGraphPlan(store, plan, 0, 2, intrinsic);
      expect(query).toHaveBeenCalledTimes(1);
      await Promise.all([first, second, expect(page).resolves.toEqual(rows.slice(0, 2))]);
      expect(query).toHaveBeenCalledTimes(2);
      expect(plan.pagedGraphs.size).toBe(0);
    } finally { await store.close(); }
  });

  it.each(['rows', 'bytes'] as const)('caps the unfiltered SWM store read by available %s', async kind => {
    const { other, memo } = setup(kind === 'rows' ? 6 : 100, kind === 'bytes' ? perRow * 6 : intrinsic.maxBytesEstimate);
    await other.get('pinned', async () => rows.slice(0, 5));
    const store = new OxigraphStore();
    try {
      await store.insert(rows.map(({ s, p, o, g }) => ({ subject: s, predicate: p, object: o, graph: g })));
      const query = vi.spyOn(store, 'query');
      const page = () => readSwmMetaPage({
        contextGraphId, graphMembership: createGraphMembershipSnapshot([graph]),
        registeredSubGraphNames: [], cutoffIso: null, store, rowListMemo: memo, rowListCacheKey: 'swm', offset: 0, limit: 2,
      });
      await expect(page()).rejects.toMatchObject({ reason: 'global_' + kind });
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][0]).toMatch(/LIMIT\s+2\b/);
      if (kind === 'bytes') expect(query.mock.calls[0][1]?.maxResponseBytes).toBe(perRow * 2);
      other.release('pinned');
      await expect(page()).resolves.toEqual(rows.slice(0, 2));
    } finally { await store.close(); }
  });
});
