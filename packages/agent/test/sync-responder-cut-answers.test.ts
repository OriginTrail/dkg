import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { SYNC_BYTE_BUDGET_MAX_ROWS, SYNC_BYTE_BUDGET_PAGE_MODE } from '../src/dkg-agent-constants.js';
import { linesFromNquads, registerTestSyncHandler } from './_helpers/sync-responder.js';
import { openLaneStore } from './_helpers/lane-store.js';

/*
 * A page has up to 8,192 rows, but an answer holds 4 MiB. With long values the
 * answer is full before the page is, so the next page begins after the last row
 * that was sent, and not where the page before has stopped to read.
 */
const CG = 'cut-answers';
const DATA = `did:dkg:context-graph:${CG}/context/1`;
const SHARED = `did:dkg:context-graph:${CG}/_shared_memory`;
/** 69 of these rows fill an answer. */
const NAMES = Array.from({ length: 80 }, (_, i) => String(100 + i));
const LONG = 'x'.repeat(60_000);

const aboutEntities = (graph: string, name: string): Quad => ({ graph, subject: `urn:row:${name}`, predicate: 'urn:text', object: `"${name} ${LONG}"` });
const aboutOneProperty = (graph: string, name: string): Quad => ({ graph, subject: 'urn:list', predicate: 'urn:item', object: `"${name} ${LONG}"` });
const nameOf = (line: string): string => /"(\d+) x/.exec(line)![1]!;

let store: TripleStore;
let close: () => Promise<unknown>;
beforeEach(async () => { ({ store, close } = await openLaneStore()); });
afterEach(async () => { await close(); });

/** A peer: gives the rows of an answer that begins at a row. A graph of up to `keeps` rows is kept as one copy. */
function askAsPeer(keeps: number, includeSharedMemory: boolean): (offset: number) => Promise<string[]> {
  const peer = registerTestSyncHandler(store, {
    snapshotBudget: { maxRows: 1_000, maxBytesEstimate: 20_000_000, maxSnapshotRows: keeps, maxSnapshotBytesEstimate: 20_000_000 },
  });
  return async offset => linesFromNquads(await peer.invoke({
    contextGraphId: CG, includeSharedMemory, phase: 'data', offset, limit: 500, syncSessionId: 'one',
    pageMode: SYNC_BYTE_BUDGET_PAGE_MODE, pageRowsHint: SYNC_BYTE_BUDGET_MAX_ROWS,
  }));
}

const LANES = {
  'a graph read page by page': { graph: DATA, row: aboutEntities, keeps: 1, withOneLess: 'all' },
  'shared memory without an expiry limit': { graph: SHARED, row: aboutEntities, keeps: 1, withOneLess: 'all' },
  // Where a page ends inside a property, the values before it are counted.
  'the values of one property': { graph: DATA, row: aboutOneProperty, keeps: 1, withOneLess: 'changed' },
  // The page goes on into the next graph, and the node keeps a copy of the last one only. A new copy has to be as long.
  'a graph kept as one copy': { graph: DATA, row: aboutEntities, keeps: NAMES.length, withOneLess: 'changed' },
} as const;

describe('a peer whose answers are full before the page is', () => {
  it.each(Object.entries(LANES).flatMap(([name, { withOneLess }]) => [
    [name, 'nothing changes', [], [], 'all'],
    // The graph has as many rows as before, and others at the same numbers.
    [name, 'one before goes and one after comes', ['105'], ['900'], 'changed'],
    [name, 'one after goes and one before comes', ['175'], ['000'], 'changed'],
    [name, 'one before goes', ['105'], [], withOneLess],
  ] as const))('%s: %s', async (lane, _what, gone, come, end) => {
    const { graph, row, keeps } = LANES[lane as keyof typeof LANES];
    for (let i = 0; i < NAMES.length; i += 20) await store.insert(NAMES.slice(i, i + 20).map(name => row(graph, name)));
    if (graph === DATA) await store.insert([{ graph: `${DATA}0`, subject: 'urn:next', predicate: 'urn:text', object: `"200 ${LONG}"` }]);
    const all = graph === DATA ? [...NAMES, '200'] : NAMES;
    const page = askAsPeer(keeps, graph === SHARED);
    const got = await page(0);
    expect(got).toHaveLength(69);

    for (const name of gone) await store.deleteByPattern({ graph, object: row(graph, name).object });
    if (come.length > 0) await store.insert(come.map(name => row(graph, name)));
    const rest = async (): Promise<string[]> => {
      const rows = await page(69);
      return [...rows, ...await page(69 + rows.length)];
    };
    if (end === 'changed') {
      await expect(rest()).rejects.toThrow(/plan changed/);
      return;
    }
    expect([...got, ...await rest()].map(nameOf).sort()).toEqual(all);
  }, 60_000);
});
