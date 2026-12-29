import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreResponseTooLargeError, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import type { SyncResponderSnapshotBudgetOptions } from '../src/sync/responder/snapshot-budget.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { linesFromNquads, registerTestSyncHandler, workspaceOpQuads } from './_helpers/sync-responder.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const CG = 'many-shares';
const AUTHOR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const { metaGraph, share } = swmFixtures(CG);
/** Where older shares lie together. Every newer one has a graph of its own below. */
const TOGETHER = metaGraph.slice(0, -'_meta'.length);
const ownGraph = (number: number) => `${TOGETHER}/${AUTHOR}/${number}`;

interface Share { readonly meta: Quad[]; readonly rows: Quad[] }

const rowsOf = (graph: string, name: string, count: number, text = name): Quad[] => Array.from({ length: count }, (_, i) => ({
  graph, subject: `urn:${name}:${String(i).padStart(5, '0')}`, predicate: 'urn:value', object: `"${text}"`,
}));

/** A share with a graph of its own: what is said about it, and its rows. */
function newShare(number: number, payload: Quad[]): Share {
  const { assertionGraph, meta } = share({
    version: 1, operationId: `op-${number}`, marker: '', ual: `did:dkg:hardhat:31337/${AUTHOR}/${number}`, payload, sharedAt: new Date(),
  });
  expect(assertionGraph).toBe(ownGraph(number));
  return { meta, rows: payload.map(quad => ({ ...quad, graph: assertionGraph })) };
}
const shareOf = (number: number, count: number, text?: string) => newShare(number, rowsOf('', `share-${number}`, count, text));
const many = (count: number, rowsEach = (i: number) => 1 + (i % 5)) => Array.from({ length: count }, (_, i) => shareOf(i + 1, rowsEach(i)));

/** An older share names its root entity only. */
const olderShare = (name: string, graph: string): Share => ({
  meta: workspaceOpQuads(CG, name, `urn:older:${name}`, metaGraph, new Date().toISOString()),
  rows: ['', '/.well-known/genid/inside'].map(part => ({ graph, subject: `urn:older:${name}${part}`, predicate: 'urn:value', object: `"${name}"` })),
});

const line = ({ subject, predicate, object, graph }: Quad) =>
  `<${subject}> <${predicate}> ${object.startsWith('"') ? object : `<${object}>`} <${graph}> .`;

let store: TripleStore;
let close: () => Promise<unknown>;
beforeEach(async () => { ({ store, close } = await openLaneStore()); });
afterEach(async () => { vi.restoreAllMocks(); await close(); });

const keep = (shares: readonly Share[]) => store.insert(shares.flatMap(({ meta, rows }) => [...meta, ...rows]));

/** What the node asks its store for a peer. `then` runs right after each question. */
function watchStore(then: (source: string) => Promise<void> | void = () => {}): { source: string; sparql: string }[] {
  const asked: { source: string; sparql: string }[] = [];
  const query = store.query.bind(store);
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    const source = options?.source?.replace('sync.responder.', '') ?? '';
    const answer = await query(sparql, options);
    asked.push({ source, sparql });
    await then(source);
    return answer;
  });
  return asked;
}
const READS = ['readExactGraphSnapshotBatch', 'readExactGraphSnapshot', 'readFreshSwmDataRowsPage'];
const reads = (asked: { source: string }[]) => asked.map(({ source }) => source).filter(source => READS.includes(source));

interface Pull { phase?: 'data' | 'meta'; limit?: number; session?: string; snapshotBudget?: SyncResponderSnapshotBudgetOptions }

/** A peer: gives the rows of a page that begins at a row. */
function askAsPeer({ phase = 'data', limit = 500, session = 'one', snapshotBudget }: Pull = {}): (offset: number) => Promise<string[]> {
  const peer = registerTestSyncHandler(store, { sharedMemoryTtlMs: 3_600_000, syncPageSize: limit, snapshotBudget });
  return async offset => linesFromNquads(await peer.invoke({
    contextGraphId: CG, includeSharedMemory: true, phase, offset, limit, ...(session ? { syncSessionId: session } : {}),
  }));
}

/** All pages, one after the other. */
async function pull(options: Pull = {}): Promise<string[][]> {
  const page = askAsPeer(options);
  const pages: string[][] = [];
  for (let offset = 0; ; offset += pages.at(-1)!.length) {
    const rows = await page(offset);
    if (rows.length > 0) pages.push(rows);
    if (rows.length === 0 || (options.phase !== 'meta' && rows.length < (options.limit ?? 500))) return pages;
  }
}

const everyRowOnce = (pages: string[][], shares: readonly { readonly rows: Quad[] }[]) =>
  expect(pages.flat().sort()).toEqual(shares.flatMap(({ rows }) => rows.map(line)).sort());

const LONG = 'x'.repeat(20_000);
/** Room for a few rows only, so that every page comes straight from the store. */
const TOO_MANY = { maxRows: 100, maxSnapshotRows: 100, maxBytesEstimate: 1024 ** 2, maxSnapshotBytesEstimate: 1024 ** 2 };
const BOTH_WAYS = [['kept for its session', undefined], ['read page by page', TOO_MANY]] as const;

describe('a peer that asks for the shared memory of a context graph', () => {
  it('gets hundreds of small shares for a few questions to the store', async () => {
    const shares = many(300);
    await keep(shares);
    const asked = watchStore();
    const pages = await pull();
    everyRowOnce(pages, shares);
    expect(pages).toHaveLength(2);
    // 16 graphs at a time from the embedded store, more from a server.
    expect(reads(asked).length).toBeLessThanOrEqual(19);
    expect(new Set(reads(asked))).toEqual(new Set(['readExactGraphSnapshotBatch']));
    const counted = asked.filter(({ source }) => source === 'countFreshSwmGraphRows');
    expect(counted).toHaveLength(3);
    // Blazegraph takes over ten milliseconds for every part with a select of its own.
    for (const { sparql } of counted) expect(sparql.match(/SELECT/g)).toHaveLength(2);
  });

  it('gets what is said about hundreds of shares for a few questions', async () => {
    const shares = many(150);
    await keep(shares);
    const asked = watchStore();
    everyRowOnce(await pull({ phase: 'meta' }), shares.map(({ meta }) => ({ rows: meta })));
    const counted = asked.filter(({ source }) => source === 'countFreshSwmMetaSubjectRows');
    expect(counted).toHaveLength(3);
    for (const { sparql } of counted) expect(sparql.match(/SELECT|UNION/g)).toHaveLength(2);
  });

  it('gets a large share for one question, however many pages it fills', async () => {
    const shares = [shareOf(1, 2), shareOf(2, 3_000), shareOf(3, 2)];
    await keep(shares);
    const asked = watchStore();
    const pages = await pull();
    everyRowOnce(pages, shares);
    expect(pages).toHaveLength(7);
    expect(reads(asked)).toEqual(Array.from({ length: 3 }, () => 'readExactGraphSnapshot'));
  });

  it('gets a very large share for a few questions, none of which brings all of it', async () => {
    const shares = [shareOf(1, 17_000), shareOf(2, 2)];
    await keep(shares);
    const asked = watchStore();
    everyRowOnce(await pull({ limit: 5_000 }), shares);
    expect(reads(asked)).toEqual(['readFreshSwmDataRowsPage', 'readFreshSwmDataRowsPage', 'readExactGraphSnapshot']);
  });

  it.each(BOTH_WAYS)('gets the shares as they are now when some have changed since they were counted (%s)', async (_, snapshotBudget) => {
    const shares = many(40, () => 3);
    await keep(shares);
    const now = shares.map(({ rows }, i) => ({ rows: i === 4 ? [] : i === 9 ? shareOf(10, 2, 'fewer').rows : i === 14 ? shareOf(15, 5, 'more').rows : rows }));
    let changed = false;
    watchStore(async (source) => {
      if (changed || source !== 'countFreshSwmGraphRows') return;
      changed = true;
      for (const i of [4, 9, 14]) {
        await store.dropGraph(ownGraph(i + 1));
        if (now[i]!.rows.length > 0) await store.insert(now[i]!.rows);
      }
    });
    everyRowOnce(await pull({ snapshotBudget }), now);
    expect(changed).toBe(true);
  });

  it.each(BOTH_WAYS)('gets only the shared rows of graphs in which older shares lie (%s)', async (_, snapshotBudget) => {
    const shares = [
      ...many(20), olderShare('first', TOGETHER), olderShare('second', TOGETHER), olderShare('third', ownGraph(7_777)),
      ...[8_001, 8_002, 8_003].map(number => shareOf(number, 2)),
    ];
    await keep(shares);
    await store.insert([TOGETHER, ownGraph(7_777)].flatMap(graph => rowsOf(graph, 'not-shared', 3)));
    everyRowOnce(await pull({ snapshotBudget }), shares);
  });

  it.each(BOTH_WAYS)('gets every letter as it was shared (%s)', async (_, snapshotBudget) => {
    const texts = ['"café"', '"čaj"', '"\u{1F600}"', '"日本"@ja', '"a \\"quote\\" and\\na line"', 'urn:café:čaj'];
    const shares = [1, 2, 3].map(number => newShare(number, texts.map((object, i) => ({
      graph: '', subject: `urn:café:${number}`, predicate: `urn:čaj:${i}`, object,
    }))));
    await keep(shares);
    everyRowOnce(await pull({ snapshotBudget }), shares);
  });

  it.each(BOTH_WAYS)('can go on at any row, whatever the values are (%s)', async (_, snapshotBudget) => {
    const XSD = 'http://www.w3.org/2001/XMLSchema#';
    // Stores sort these in different ways, and Oxigraph sorts them differently for one graph and for several.
    const values = [
      ...['9', '10', '-3', '100'].map(n => `"${n}"^^<${XSD}integer>`), `"9.5"^^<${XSD}decimal>`, `"true"^^<${XSD}boolean>`,
      ...['2026-12-29T10:00:00Z', '2026-12-29T09:00:00Z'].map(at => `"${at}"^^<${XSD}dateTime>`),
      '"apple"', '"apple"@en', '"apple"@de', '"Zebra"', '"zebra"', '"9"', '"10"', 'urn:zebra', 'urn:apple',
    ];
    await keep([1, 2, 3].map(number => newShare(number, values.map(object => ({
      graph: '', subject: `urn:mixed:${number}`, predicate: 'urn:value', object,
    })))));
    const page = askAsPeer({ snapshotBudget });
    const all = await page(0);
    expect(new Set(all).size).toBe(3 * values.length);
    for (let row = 1; row < all.length; row += 1) expect(await page(row)).toEqual(all.slice(row));
  });

  it.each([['with a session', 'one'], ['without a session', '']])('gets shares that are too many to be kept page by page, for a few questions each (%s)', async (_, session) => {
    const shares = many(200);
    await keep(shares);
    const asked = watchStore();
    const pages = await pull({ limit: 64, session, snapshotBudget: TOO_MANY });
    everyRowOnce(pages, shares);
    expect(pages).toHaveLength(10);
    // About 20 shares are on a page, and its first and last one can be on two.
    expect(reads(asked).length).toBeLessThanOrEqual(10 * 4);
  });

  it('gets shares one by one that are too large for one answer together', async () => {
    const shares = many(30);
    await keep(shares);
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'sync.responder.readExactGraphSnapshotBatch') throw new StoreResponseTooLargeError(5, 10);
      return query(sparql, options);
    });
    everyRowOnce(await pull(), shares);
    everyRowOnce(await pull({ snapshotBudget: TOO_MANY }), shares);
  });

  it.each([['a new one', () => shareOf(1, 90, LONG)], ['an older one', () => {
    const { meta, rows } = olderShare('large', TOGETHER);
    return { meta, rows: [...rows, ...rowsOf(TOGETHER, 'older:large/.well-known/genid/row', 88, LONG)] };
  }]])('gets a share page by page whose text is too long to be kept, %s', async (_, make) => {
    const shares = [make(), shareOf(2, 2)];
    await keep(shares);
    const pages = await pull({ limit: 40, snapshotBudget: TOO_MANY });
    everyRowOnce(pages, shares);
    expect(pages.map(page => page.length)).toEqual([40, 40, 12]);
  });
});
