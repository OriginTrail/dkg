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

const graphOf = (share: number) => `urn:share:${String(share).padStart(3, '0')}`;
const rowsOf = (share: number, from: number, to: number, text = 'text'): SyncRow[] => Array.from({ length: to - from }, (_, i) => ({
  g: graphOf(share), s: `${graphOf(share)}/.well-known/genid/${String(from + i).padStart(5, '0')}`, p: 'urn:value', o: `"${text}"`,
}));
const insert = (rows: SyncRow[]) => store.insert(rows.map(({ g, s, p, o }) => ({ graph: g, subject: s, predicate: p, object: o })));

/** Stores these shares, each in a graph of its own. Gives the plan that names them, and all their rows. */
async function shares(...all: Share[]): Promise<{ plan: FreshSwmDataGraphPlan; rows: SyncRow[] }> {
  const rows = all.flatMap(({ rows: count, text }, i) => rowsOf(i, 0, count, text));
  await insert(rows);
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
    // There is room for ten shares and a good half of the next one.
    const maxBytesEstimate = Math.floor(sizeOf(rows) / 30 * 10.6);
    const roomForTen = session({ maxBytesEstimate });
    const asked = watchStore();
    await expect(readFreshSwmDataSnapshot(store, plan, roomForTen)).rejects.toMatchObject({ reason: 'snapshot_bytes' });
    expect(asked.length).toBeLessThanOrEqual(12);
    // No answer may be larger than the room either. As JSON, rows take up to twice as much.
    for (const { maxResponseBytes } of asked) expect(maxResponseBytes).toBeLessThanOrEqual(2 * maxBytesEstimate);
    // The same when the eleventh share is the last one.
    const eleven = { ...plan, entries: plan.entries.slice(0, 11), totalRows: 22 };
    await expect(readFreshSwmDataSnapshot(store, eleven, roomForTen)).rejects.toMatchObject({ reason: 'snapshot_bytes' });
  });

  it.each(KINDS)('are not more rows than may be kept when a share has grown since it was counted (%s)', async (_, older) => {
    const { plan } = await shares({ rows: 2, older }, { rows: 2 });
    await insert(rowsOf(0, 2, 5));
    expect(await readFreshSwmDataSnapshot(store, plan, session({ maxRows: 7 }))).toHaveLength(7);
    await expect(readFreshSwmDataSnapshot(store, plan, session({ maxRows: 5 }))).rejects.toMatchObject({ reason: 'snapshot_rows' });
  });

  it.each(KINDS)('come in smaller parts when one answer can\'t bring them, as long as there is room (%s)', async (_, older) => {
    const { plan, rows } = await shares({ rows: 3_000, older }, { rows: 2 });
    const parts: number[] = [];
    watchStore((sparql) => {
      const limit = Number(/LIMIT (\d+)\s*$/.exec(sparql)![1]);
      if (limit > 500) throw new StoreResponseTooLargeError(5, 10);
      if (sparql.includes(`<${graphOf(0)}>`)) parts.push(limit);
    });
    expect(await readFreshSwmDataSnapshot(store, plan, session())).toEqual(rows);
    // No part is smaller than a page, which would only take more questions. The last one is empty.
    expect(parts).toEqual(Array.from({ length: 7 }, () => 500));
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
    for (const options of asked) {
      expect(options.priority).toBe('background');
      // Not in a toMatchObject(), which takes any value for a signal, also none.
      expect(options.signal).toBe(signal);
    }
  });

  it('costs one question in the middle of a large share', async () => {
    const { plan, rows } = await shares({ rows: 2_100 });
    const asked = watchStore();
    expect(await readFreshSwmDataRowsPageFromPlan(store, plan, 500, 500)).toEqual(rows.slice(500, 1_000));
    expect(sources(asked)).toEqual(['readFreshSwmDataRowsPage']);
  });

  it.each(KINDS)('leaves out no row of the next share when one has more rows than were counted (%s)', async (_, older) => {
    const { plan, rows } = await shares({ rows: 2, older }, { rows: 2 });
    await insert(rowsOf(0, 2, 5));
    // The second page begins where the count says.
    expect(await readFreshSwmDataRowsPageFromPlan(store, plan, 0, 3)).toEqual(rows.slice(0, 3));
    expect(await readFreshSwmDataRowsPageFromPlan(store, plan, 3, 3)).toEqual(rows.slice(3));
  });
});

it('a share with more rows than one answer may bring is not cut', async () => {
  const { rows } = await shares({ rows: 5 });
  const read = (maxRows: number) => readCountedGraphRows(store, 'urn:share:000', { maxRows, maxBytesEstimate: MB });
  expect(await read(5)).toEqual(rows);
  expect(await read(4)).toBeUndefined();
});
