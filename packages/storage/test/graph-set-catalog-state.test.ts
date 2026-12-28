import { filterGraphInventory, measureGraphInventory } from '../src/graph-inventory-materialization.js';
import { measureGraphCatalogBytes } from '../src/graph-catalog-response-limit.js';
import { createSortedUniqueStringCatalog } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';
import { GraphSetCatalogState } from '../src/graph-set-catalog-state.js';
import { STORE_GRAPH_CATALOG_MAX_BYTES_ENV, StoreInternalLimitError } from '../src/graph-catalog-internal-limit.js';

vi.mock('@origintrail-official/dkg-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@origintrail-official/dkg-core')>();
  return {
    ...actual,
    createSortedUniqueStringCatalog: vi.fn(actual.createSortedUniqueStringCatalog),
  };
});

vi.mock('../src/graph-catalog-response-limit.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/graph-catalog-response-limit.js')>();
  return { ...actual, measureGraphCatalogBytes: vi.fn(actual.measureGraphCatalogBytes) };
});

describe('GraphSetCatalogState', () => {
  it('maintains an existing immutable sorted projection across singleton reconciliations', () => {
    const createSortedCatalog = vi.mocked(createSortedUniqueStringCatalog);
    createSortedCatalog.mockClear();
    const state = new GraphSetCatalogState();
    state.replace(new Set(['urn:d', 'urn:b']));
    const members = state.current!;
    const initial = state.sortedFor(members)!;

    expect(initial).toEqual(['urn:b', 'urn:d']);
    expect(Object.isFrozen(initial)).toBe(true);

    expect(state.reconcile([{ graph: 'urn:c', present: true }])).toEqual({
      added: ['urn:c'],
      removed: [],
    });
    expect(state.reconcile([{ graph: 'urn:a', present: true }])).toEqual({
      added: ['urn:a'],
      removed: [],
    });
    expect(state.reconcile([{ graph: 'urn:d', present: false }])).toEqual({
      added: [],
      removed: ['urn:d'],
    });
    const updated = state.sortedFor(members)!;

    expect(updated).toEqual(['urn:a', 'urn:b', 'urn:c']);
    expect(updated).not.toBe(initial);
    expect(Object.isFrozen(updated)).toBe(true);
    expect(createSortedCatalog).toHaveBeenCalledTimes(1);
  });

  it('preserves Unicode code-point order rather than UTF-16 code-unit order', () => {
    const state = new GraphSetCatalogState();
    state.replace(new Set(['urn:a', 'urn:\u{10000}']));
    const members = state.current!;
    expect(state.sortedFor(members)).toEqual(['urn:a', 'urn:\u{10000}']);

    expect(state.reconcile([{ graph: 'urn:\uE000', present: true }])).toEqual({
      added: ['urn:\uE000'],
      removed: [],
    });
    expect(state.sortedFor(members)).toEqual(['urn:a', 'urn:\uE000', 'urn:\u{10000}']);
    expect(state.reconcile([{ graph: 'urn:\uE000', present: false }])).toEqual({
      added: [],
      removed: ['urn:\uE000'],
    });
    expect(state.sortedFor(members)).toEqual(['urn:a', 'urn:\u{10000}']);
  });

  it('retains the cached projection on no-op mutations', () => {
    const state = new GraphSetCatalogState();
    state.replace(new Set(['urn:a']));
    const members = state.current!;
    const initial = state.sortedFor(members);

    expect(state.reconcile([{ graph: 'urn:a', present: true }])).toEqual({
      added: [],
      removed: [],
    });
    expect(state.reconcile([{ graph: 'urn:missing', present: false }])).toEqual({
      added: [],
      removed: [],
    });
    expect(state.sortedFor(members)).toBe(initial);
  });

  it('rebuilds an existing projection at most once for a large mixed reconciliation', () => {
    const createSortedCatalog = vi.mocked(createSortedUniqueStringCatalog);
    createSortedCatalog.mockClear();
    const state = new GraphSetCatalogState();
    state.replace(new Set(['urn:keep', 'urn:remove:a', 'urn:remove:b']));
    const members = state.current!;
    state.sortedFor(members);
    createSortedCatalog.mockClear();

    const additions = Array.from({ length: 1_000 }, (_, index) => `urn:add:${index}`);
    expect(state.reconcile([
      ...additions.map((graph) => ({ graph, present: true })),
      { graph: additions[0]!, present: true },
      { graph: 'urn:remove:a', present: false },
      { graph: 'urn:remove:b', present: false },
      { graph: 'urn:missing', present: false },
    ])).toEqual({ added: additions, removed: ['urn:remove:a', 'urn:remove:b'] });
    expect(createSortedCatalog).toHaveBeenCalledOnce();
    expect(state.sortedFor(members)).toEqual(['urn:keep', ...additions].sort());
  });
});

it('measures each immutable catalog once, bounds it by the internal ceiling only, and invalidates on membership changes', () => {
  const measure = vi.mocked(measureGraphCatalogBytes); measure.mockClear();
  const state = new GraphSetCatalogState(); state.replace(new Set(['urn:a']));
  const members = state.current!;
  const bytes = Buffer.byteLength(JSON.stringify(['urn:a']));
  try {
    for (let i = 0; i < 3; i++) expect(state.measuredFor(members))
      .toEqual({ graphs: ['urn:a'], materializedBytes: bytes });
    expect(measure).toHaveBeenCalledOnce();
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, String(bytes));
    expect(state.sortedFor(members)).toEqual(['urn:a']);
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, String(bytes - 1));
    expect(() => state.sortedFor(members)).toThrow(StoreInternalLimitError);
    vi.unstubAllEnvs();
    state.reconcile([{ graph: 'urn:b', present: true }]);
    const updatedBytes = Buffer.byteLength(JSON.stringify(['urn:a', 'urn:b']));
    for (let i = 0; i < 3; i++) expect(state.measuredFor(members))
      .toEqual({ graphs: ['urn:a', 'urn:b'], materializedBytes: updatedBytes });
    expect(measure).toHaveBeenCalledTimes(2);
    state.reconcile([{ graph: 'urn:b', present: true }]);
    expect(state.measuredFor(members)?.materializedBytes).toBe(updatedBytes);
    expect(measure).toHaveBeenCalledTimes(2);
    state.replace(new Set(['urn:c']));
    expect(state.measuredFor(state.current!)?.materializedBytes).toBe(bytes);
    expect(measure).toHaveBeenCalledTimes(3);
  } finally { vi.unstubAllEnvs(); }
});


it('charges a projection for the graphs it keeps, through filtering, copies, sorting, and cache replay', () => {
  const raw = measureGraphInventory(['urn:z', 'urn:hidden:' + 'x'.repeat(1000), 'urn:a']);
  const visible = filterGraphInventory(raw, graph => !graph.startsWith('urn:hidden:'));
  expect(visible).toEqual({ graphs: ['urn:z', 'urn:a'], materializedBytes: measureGraphCatalogBytes(['urn:z', 'urn:a']) });
  expect(visible.materializedBytes).toBeLessThan(raw.materializedBytes);
  const cache = new GraphSetCatalogState();
  cache.replace(new Set(visible.graphs));
  for (let request = 0; request < 2; request++) {
    const replay = cache.measuredFor(cache.current!)!;
    expect([...replay.graphs]).toEqual(['urn:a', 'urn:z']);
    expect(replay.materializedBytes).toBe(visible.materializedBytes);
  }
});


it('clears catalog members, their projection and revision evidence together', () => {
  const state = new GraphSetCatalogState();
  const stamp = { key: 'cg-a', revision: 'revision-1' };
  const members = new Set(['urn:a']);
  state.replace(members, stamp);
  expect(state.measuredFor(members)?.graphs).toEqual(['urn:a']);
  expect(state.hasRevision(stamp)).toBe(true);
  state.clear();
  expect(state.current).toBeNull();
  expect(state.initialized).toBe(false);
  expect(state.hasRevision(stamp)).toBe(false);
  expect(state.measuredFor(members)).toBeNull();
  state.replace(new Set(['urn:a']));
  expect(state.hasRevision(stamp)).toBe(false);
});

it('retains bounded certifications for unchanged membership and invalidates them on replacement', () => {
  const state = new GraphSetCatalogState();
  for (let i = 0; i < 129; i++) state.replace(new Set(['urn:a']), { key: `cg-${i}`, revision: 'r1' });
  expect(state.hasRevision({ key: 'cg-0', revision: 'r1' })).toBe(false);
  expect(state.hasRevision({ key: 'cg-1', revision: 'r1' })).toBe(true);
  expect(state.hasRevision({ key: 'cg-128', revision: 'r1' })).toBe(true);
  state.replace(new Set(['urn:a']), { key: 'cg-1', revision: 'r2' });
  expect(state.hasRevision({ key: 'cg-1', revision: 'r1' })).toBe(false);
  expect(state.hasRevision({ key: 'cg-1', revision: 'r2' })).toBe(true);
  state.replace(new Set(['urn:a']));
  expect(state.hasRevision({ key: 'cg-1', revision: 'r2' })).toBe(true);
  state.replace(new Set(['urn:a', 'urn:b']));
  expect(state.hasRevision({ key: 'cg-1', revision: 'r2' })).toBe(false);
  expect(state.hasRevision({ key: 'cg-128', revision: 'r1' })).toBe(false);
});

it.each([true, false])('invalidates certification on incremental membership change, adding=%s', present => {
  const state = new GraphSetCatalogState();
  const stamp = { key: 'cg', revision: 'r2' };
  state.replace(new Set(present ? [] : ['urn:g']), stamp);
  state.reconcile([{ graph: 'urn:g', present: !present }]);
  expect(state.hasRevision(stamp)).toBe(true);
  state.reconcile([{ graph: 'urn:g', present }]);
  expect(state.hasRevision(stamp)).toBe(false);
});
