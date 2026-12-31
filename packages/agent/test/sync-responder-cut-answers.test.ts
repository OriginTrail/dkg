import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LARGE_LITERAL_THRESHOLD_BYTES, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { SYNC_BYTE_BUDGET_MAX_ROWS, SYNC_BYTE_BUDGET_PAGE_MODE } from '../src/dkg-agent-constants.js';
import { linesFromNquads, registerTestSyncHandler } from './_helpers/sync-responder.js';
import { keepLongTextsInFiles, openLaneStore } from './_helpers/lane-store.js';

/*
 * A page has up to 8,192 rows, but an answer holds 4 MiB. With long values the
 * answer is full before the page is, so the next page begins after the last row
 * that was sent, and not where the page before has stopped to read.
 */
const CG = 'cut-answers';
const DATA = `did:dkg:context-graph:${CG}/context/1`;
const SHARED = `did:dkg:context-graph:${CG}/_shared_memory`;
const NAMES = Array.from({ length: 80 }, (_, i) => String(100 + i));
/** How many rows fill an answer when their texts have this many letters. */
const FULL = { 60_000: 69, 70_000: 59 } as const;
type Letters = keyof typeof FULL;

const text = (name: string, letters: Letters): string => `"${name} ${'x'.repeat(letters)}"`;
const aboutEntities = (graph: string, name: string, letters: Letters): Quad => ({ graph, subject: `urn:row:${name}`, predicate: 'urn:text', object: text(name, letters) });
const aboutOneProperty = (graph: string, name: string, letters: Letters): Quad => ({ graph, subject: 'urn:list', predicate: 'urn:item', object: text(name, letters) });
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
  'a graph read page by page': { graph: DATA, row: aboutEntities, letters: 60_000, keeps: 1, withOneLess: 'all' },
  'shared memory without an expiry limit': { graph: SHARED, row: aboutEntities, letters: 60_000, keeps: 1, withOneLess: 'all' },
  // A node with local storage keeps texts of this length in files.
  'shared memory with texts in files': { graph: SHARED, row: aboutEntities, letters: 70_000, keeps: 1, withOneLess: 'all' },
  // Where a page ends inside a property, the values before it are counted.
  'the values of one property': { graph: DATA, row: aboutOneProperty, letters: 60_000, keeps: 1, withOneLess: 'changed' },
  // The page goes on into the next graph, and the node keeps a copy of the last one only. A new copy has to be as long.
  'a graph kept as one copy': { graph: DATA, row: aboutEntities, letters: 60_000, keeps: NAMES.length, withOneLess: 'changed' },
} as const;

describe('a peer whose answers are full before the page is', () => {
  it.each(Object.entries(LANES).flatMap(([name, { withOneLess }]) => [
    [name, 'nothing changes', [], [], 'all'],
    // The graph has as many rows as before, and others at the same numbers.
    [name, 'one before goes and one after comes', ['105'], ['900'], 'changed'],
    [name, 'one after goes and one before comes', ['175'], ['000'], 'changed'],
    [name, 'one before goes', ['105'], [], withOneLess],
  ] as const))('%s: %s', async (lane, _what, gone, come, end) => {
    const { graph, row, letters, keeps } = LANES[lane as keyof typeof LANES], full = FULL[letters];
    if (letters > DEFAULT_LARGE_LITERAL_THRESHOLD_BYTES) ({ store, close } = await keepLongTextsInFiles({ store, close }, DEFAULT_LARGE_LITERAL_THRESHOLD_BYTES));
    for (let i = 0; i < NAMES.length; i += 20) await store.insert(NAMES.slice(i, i + 20).map(name => row(graph, name, letters)));
    if (graph === DATA) await store.insert([{ graph: `${DATA}0`, subject: 'urn:next', predicate: 'urn:text', object: text('200', letters) }]);
    const all = graph === DATA ? [...NAMES, '200'] : NAMES;
    const page = askAsPeer(keeps, graph === SHARED);
    const got = await page(0);
    expect(got).toHaveLength(full);

    for (const name of gone) await store.deleteByPattern({ graph, object: row(graph, name, letters).object });
    if (come.length > 0) await store.insert(come.map(name => row(graph, name, letters)));
    const rest = async (): Promise<string[]> => {
      const rows = await page(full);
      return [...rows, ...await page(full + rows.length)];
    };
    if (end === 'changed') {
      await expect(rest()).rejects.toThrow(/plan changed/);
      return;
    }
    expect([...got, ...await rest()].map(nameOf).sort()).toEqual(all);
  }, 60_000);
});
