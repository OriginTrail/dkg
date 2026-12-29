import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreResponseTooLargeError, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { estimateStringRowHeapBytes } from '../src/sync/memory-telemetry.js';
import { readCountedGraphRows } from '../src/sync/responder/exact-graph-payload.js';
import {
  readFreshSwmDataRowsPageFromPlan, readFreshSwmDataSnapshot, type FreshSwmDataGraphPlan,
} from '../src/sync/responder/fresh-swm-data.js';
import type { RowListCache } from '../src/sync/responder/responder-row-page.js';
import type { SyncRow } from '../src/sync/responder/snapshot-cache.js';
import { openLaneStore } from './_helpers/lane-store.js';

let store: TripleStore;
let close: () => Promise<unknown>;
beforeEach(async () => { ({ store, close } = await openLaneStore()); });
afterEach(async () => { vi.restoreAllMocks(); await close(); });

interface Share { readonly rows: number; readonly text?: string; readonly older?: boolean }

/** Stores these shares, each in a graph of its own. Gives the plan that names them, and all their rows. */
async function shares(...all: Share[]): Promise<{ plan: FreshSwmDataGraphPlan; rows: SyncRow[] }> {
  const graphOf = (i: number) => `urn:share:${String(i).padStart(3, '0')}`;
  const rows = all.flatMap(({ rows: count, text = 'text' }, i) => Array.from({ length: count }, (_, row) => ({
    g: graphOf(i), s: `${graphOf(i)}/.well-known/genid/${String(row).padStart(5, '0')}`, p: 'urn:value', o: `"${text}"`,
  })));
  await store.insert(rows.map(({ g, s, p, o }) => ({ graph: g, subject: s, predicate: p, object: o })));
  const entries = all.map(({ rows: rowCount, older }, i) => ({ graph: graphOf(i), roots: older ? [graphOf(i)] : null, rowCount }));
  return { rows, plan: {
    entries, totalRows: rows.length, graphsReadAlone: new Set(entries.filter(({ roots }) => roots !== null).map(({ graph }) => graph)),
  } };
}

/** What the store is asked for from now on. `before` may refuse a question. */
function watchStore(before: (sparql: string, asked: number) => void = () => {}): QueryOptions[] {
  const asked: QueryOptions[] = [];
  const query = store.query.bind(store);
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    asked.push(options!);
    before(sparql, asked.length);
    return query(sparql, options);
  });
  return asked;
}
const sources = (asked: QueryOptions[]) => asked.map(({ source }) => source!.replace('sync.responder.', ''));

const MB = 1024 ** 2;
const session = (limits: { maxRows?: number; maxBytesEstimate?: number } = {}): RowListCache => ({
  key: 'fresh-swm-data', memo: { snapshotLoadLimits: { maxRows: 100_000, maxBytesEstimate: 64 * MB, pageRows: 500, ...limits } } as RowListCache['memo'],
});
const sizeOf = (rows: SyncRow[]) => rows.reduce((sum, { s, p, o, g }) => sum + estimateStringRowHeapBytes(s, p, o, g), 0);
const KINDS = [['new ones', false], ['older ones', true]] as const;

describe('the rows that are kept for a session', () => {
  it.each(KINDS)('are never more than may be kept, and no further share is read then (%s)', async (_, older) => {
    const { plan, rows } = await shares(...Array.from({ length: 30 }, () => ({ rows: 2, text: 'x'.repeat(50_000), older })));
    const asked = watchStore();
    // There is room for ten shares and a good half of the next one.
    const maxBytesEstimate = Math.floor(sizeOf(rows) / 30 * 10.6);
    await expect(readFreshSwmDataSnapshot(store, plan, session({ maxBytesEstimate }))).rejects.toMatchObject({ reason: 'snapshot_bytes' });
    expect(asked.length).toBeLessThanOrEqual(12);
  });

  it.each(KINDS)('come in smaller parts when one answer can\'t bring them, as long as there is room (%s)', async (_, older) => {
    const { plan, rows } = await shares({ rows: 3_000, older }, { rows: 2 });
    const asked = watchStore((sparql) => {
      if (Number(/LIMIT (\d+)\s*$/.exec(sparql)![1]) > 1_000) throw new StoreResponseTooLargeError(5, 10);
    });
    expect(await readFreshSwmDataSnapshot(store, plan, session())).toEqual(rows);
    expect(asked.length).toBeGreaterThan(4);
  });

  it.each(KINDS)('are given up when not even the smallest part fits (%s)', async (_, older) => {
    const { plan } = await shares({ rows: 3, older });
    watchStore((_sparql, asked) => {
      if (asked > 20) throw new Error('This goes on and on.');
      throw new StoreResponseTooLargeError(5, 10);
    });
    await expect(readFreshSwmDataSnapshot(store, plan, session({ maxBytesEstimate: MB }))).rejects.toMatchObject({ reason: 'snapshot_bytes' });
  });

  it('are not asked for again after another fault of the store', async () => {
    const { plan } = await shares(...Array.from({ length: 8 }, () => ({ rows: 2 })));
    const asked = watchStore(() => { throw new Error('The store is gone.'); });
    await expect(readFreshSwmDataSnapshot(store, plan, session())).rejects.toThrow('The store is gone.');
    expect(asked).toHaveLength(1);
  });

  it('leave other work a turn between two questions', async () => {
    const { plan, rows } = await shares(...Array.from({ length: 6 }, () => ({ rows: 2, older: true })));
    let turns = 0;
    let next = setImmediate(function turn() { turns += 1; next = setImmediate(turn); });
    const turnAt: number[] = [];
    // Answers at once, as an embedded store may.
    vi.spyOn(store, 'query').mockImplementation(async (sparql) => {
      turnAt.push(turns);
      return { type: 'bindings', bindings: rows.filter(({ g }) => sparql.includes(`<${g}>`)).map(({ s, p, o }) => ({ s, p, o })) };
    });
    try {
      expect(await readFreshSwmDataSnapshot(store, plan, session())).toEqual(rows);
    } finally { clearImmediate(next); }
    expect(new Set(turnAt).size).toBe(6);
  });
});

describe('a page straight from the store', () => {
  it('is read in the background, and every read ends when the peer goes', async () => {
    const { plan, rows } = await shares({ rows: 2 }, { rows: 2 }, { rows: 2_100 }, { rows: 3, older: true });
    const asked = watchStore();
    const { signal } = new AbortController();
    expect(await readFreshSwmDataRowsPageFromPlan(store, plan, 0, 5_000, { signal })).toEqual(rows);
    // It begins in the middle of a small share.
    expect(await readFreshSwmDataRowsPageFromPlan(store, plan, 1, 1, { signal })).toEqual(rows.slice(1, 2));
    expect(sources(asked)).toEqual(['readExactGraphSnapshotBatch', 'readFreshSwmDataRowsPage', 'readFreshSwmDataRowsPage', 'readExactGraphSnapshot']);
    for (const options of asked) expect(options).toMatchObject({ priority: 'background', signal });
  });

  it('costs one question in the middle of a large share', async () => {
    const { plan, rows } = await shares({ rows: 2_100 });
    const asked = watchStore();
    expect(await readFreshSwmDataRowsPageFromPlan(store, plan, 500, 500)).toEqual(rows.slice(500, 1_000));
    expect(sources(asked)).toEqual(['readFreshSwmDataRowsPage']);
  });
});

it('a share with more rows than one answer may bring is not cut', async () => {
  const { rows } = await shares({ rows: 5 });
  const read = (maxRows: number) => readCountedGraphRows(store, 'urn:share:000', { maxRows, maxBytesEstimate: MB });
  expect(await read(5)).toEqual(rows);
  expect(await read(4)).toBeUndefined();
});
