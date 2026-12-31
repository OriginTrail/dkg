import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreResponseTooLargeError, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { SYNC_BYTE_BUDGET_MAX_ROWS, SYNC_BYTE_BUDGET_PAGE_MODE } from '../src/dkg-agent-constants.js';
import type { SyncResponderSnapshotBudgetOptions } from '../src/sync/responder/snapshot-budget.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { linesFromNquads, registerTestSyncHandler, workspaceOpQuads } from './_helpers/sync-responder.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const CG = 'many-shares';
const AUTHOR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
/** Stores drop the zeros at the end of a time, so this one has none. */
const SHARED_AT = new Date(new Date().setMilliseconds(-1));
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
    version: 1, operationId: `op-${number}`, marker: '', ual: `did:dkg:hardhat:31337/${AUTHOR}/${number}`, payload, sharedAt: SHARED_AT,
  });
  expect(assertionGraph).toBe(ownGraph(number));
  return { meta, rows: payload.map(quad => ({ ...quad, graph: assertionGraph })) };
}
const shareOf = (number: number, count: number, text?: string) => newShare(number, rowsOf('', `share-${number}`, count, text));
const many = (count: number, rowsEach = (i: number) => 1 + (i % 5)) => Array.from({ length: count }, (_, i) => shareOf(i + 1, rowsEach(i)));

/** An older share names its root entity only. */
const olderShare = (name: string, graph: string): Share => ({
  meta: workspaceOpQuads(CG, name, `urn:older:${name}`, metaGraph, SHARED_AT.toISOString()),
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
function watchStore(then: (source: string) => Promise<void> | void = () => {}): { source: string; sparql: string; cancellable: boolean }[] {
  const asked: { source: string; sparql: string; cancellable: boolean }[] = [];
  const query = store.query.bind(store);
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    const source = options?.source?.replace('sync.responder.', '') ?? '';
    const answer = await query(sparql, options);
    asked.push({ source, sparql, cancellable: options?.signal !== undefined });
    await then(source);
    return answer;
  });
  return asked;
}
const READS = ['readExactGraphSnapshotBatch', 'readExactGraphSnapshot', 'readFreshSwmDataRowsPage'];
const reads = (asked: { source: string }[]) => asked.map(({ source }) => source).filter(source => READS.includes(source));

interface Pull {
  phase?: 'data' | 'meta';
  limit?: number;
  /** Pages that end where they are full, as today's nodes ask for them. */
  untilFull?: boolean;
  session?: string;
  snapshotBudget?: SyncResponderSnapshotBudgetOptions;
}

/** A peer: gives the rows of a page that begins at a row. */
function askAsPeer({ phase = 'data', limit = 500, untilFull, session = 'one', snapshotBudget }: Pull = {}) {
  const peer = registerTestSyncHandler(store, { sharedMemoryTtlMs: 3_600_000, syncPageSize: limit, snapshotBudget });
  return async (offset: number, signal?: AbortSignal): Promise<string[]> => linesFromNquads(await peer.invoke({
    contextGraphId: CG, includeSharedMemory: true, phase, offset, limit,
    ...(untilFull ? { pageMode: SYNC_BYTE_BUDGET_PAGE_MODE, pageRowsHint: SYNC_BYTE_BUDGET_MAX_ROWS } : {}),
    ...(session ? { syncSessionId: session } : {}),
  }, undefined, { signal }));
}

/** All pages, one after the other. */
async function pull(options: Pull = {}): Promise<string[][]> {
  const page = askAsPeer(options);
  const pages: string[][] = [];
  for (let offset = 0; ; offset += pages.at(-1)!.length) {
    const rows = await page(offset);
    if (rows.length > 0) pages.push(rows);
    if (rows.length === 0 || (!options.untilFull && options.phase !== 'meta' && rows.length < (options.limit ?? 500))) return pages;
  }
}

const everyRowOnce = (pages: string[][], shares: readonly { readonly rows: Quad[] }[]) =>
  expect(pages.flat().sort()).toEqual(shares.flatMap(({ rows }) => rows.map(line)).sort());

const XSD = 'http://www.w3.org/2001/XMLSchema#';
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

  it('gets what is said about the only share', async () => {
    const only = shareOf(1, 2);
    await keep([only]);
    everyRowOnce(await pull({ phase: 'meta' }), [{ rows: only.meta }]);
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

  it.each(BOTH_WAYS)('gets all the other shares when some have changed since they were counted (%s)', async (way, snapshotBudget) => {
    const shares = many(40, () => 3);
    await keep(shares);
    const now = new Map([[5, []], [12, shareOf(12, 2, 'fewer').rows], [15, shareOf(15, 5, 'more').rows]]);
    let changed = false;
    const asked = watchStore(async (source) => {
      if (changed || source !== 'countFreshSwmGraphRows') return;
      changed = true;
      for (const [number, rows] of now) {
        await store.dropGraph(ownGraph(number));
        if (rows.length > 0) await store.insert(rows);
      }
    });
    const got = (await pull({ limit: 7, snapshotBudget })).flat();
    expect(changed).toBe(true);
    const others = shares.filter((_, i) => !now.has(i + 1)).flatMap(({ rows }) => rows.map(line));
    expect(got).toEqual(expect.arrayContaining(others));
    const right = new Set([...others, ...[...now.values()].flat().map(line)]);
    expect(got.filter(row => !right.has(row))).toEqual([]);
    // Page by page, each page begins where the count says. So rows can come twice after a share that has fewer now.
    if (way === 'kept for its session') {
      expect(got).toHaveLength(right.size);
      // Only the three are read alone, not all that were to be read together with them.
      expect(reads(asked).filter(source => source === 'readExactGraphSnapshot')).toHaveLength(now.size);
    }
  });

  it.each(BOTH_WAYS)('gets only the shared rows of graphs in which older shares lie (%s)', async (way, snapshotBudget) => {
    const shares = [
      ...many(20), olderShare('first', TOGETHER), olderShare('second', TOGETHER), olderShare('third', ownGraph(7_777)),
      ...[8_001, 8_002, 8_003].map(number => shareOf(number, 2)),
    ];
    await keep(shares);
    await store.insert([TOGETHER, ownGraph(7_777)].flatMap(graph => rowsOf(graph, 'not-shared', 3)));
    const asked = watchStore();
    everyRowOnce(await pull({ snapshotBudget }), shares);
    // One question for each graph with older shares, and at most three for the others, which lie before and after them.
    if (way === 'kept for its session') expect(reads(asked).length).toBeLessThanOrEqual(2 + 3);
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

  it('gets a share of thousands of rows page by page, whatever the values are', async () => {
    const values = ['"1"', '"1"@en', `"1"^^<${XSD}integer>`, '"é"@fr', '"z"', `"2026-12-29"^^<${XSD}date>`, 'urn:zebra', 'urn:apple'];
    const share = newShare(1, Array.from({ length: 2_099 }, (_, i) => ({
      graph: '', subject: `urn:mixed:${String(Math.floor(i / values.length)).padStart(3, '0')}`, predicate: 'urn:value', object: values[i % values.length]!,
    })));
    await keep([share]);
    const pages = await pull({ limit: 700, snapshotBudget: TOO_MANY });
    everyRowOnce(pages, [share]);
    expect(pages).toHaveLength(3);
  });

  it.each([
    ['kept for its session', undefined, 60, [500, 101, 7], 0] as const,
    ['read whole for each page', TOO_MANY, 60, [500, 101, 7], 0] as const,
    // On every store more rows than a share may have to be read whole for each page. So the store sorts them.
    ['a large share, sorted by the store for each page', TOO_MANY, 240, [1_000, 101], 10] as const,
  ])('gets numbers that count as equal, such as 1, 1.0 and 01 (%s)', async (_, snapshotBudget, entities, limits, sortedReads) => {
    // Sorted by value, none of them has a place of its own. The built-in store gives them in the same order
    // every time all the same, so it is Blazegraph that shows whether the order separates them.
    const types = ['integer', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger', 'unsignedInt', 'unsignedLong'];
    const numbers = [1, 2].flatMap(n => [
      ...types.map(type => `"${n}"^^<${XSD}${type}>`), `"0${n}"^^<${XSD}integer>`, `"${n}.0"^^<${XSD}decimal>`,
      `"${n}.5"^^<${XSD}decimal>`, `"${n}.0E0"^^<${XSD}double>`, `"${n}.0E0"^^<${XSD}float>`,
    ]);
    await keep([newShare(1, Array.from({ length: entities }, (_, i) => numbers.map(object => ({
      graph: '', subject: `urn:entity:${String(i).padStart(3, '0')}`, predicate: 'urn:number', object,
    }))).flat())]);
    // Every store keeps 1 and 01 as one row, and Oxigraph the whole numbers of all types.
    const held = await store.countQuads(ownGraph(1));
    expect(held).toBeGreaterThanOrEqual(entities * 10);
    const asked = watchStore();
    for (const limit of limits) {
      const rows = (await pull({ limit, session: `pages of ${limit}`, snapshotBudget })).flat();
      expect(rows, `pages of ${limit}`).toHaveLength(held);
      expect(new Set(rows).size, `different rows in pages of ${limit}`).toBe(held);
    }
    expect(asked.filter(({ sparql }) => sparql.includes('ORDER BY')).length).toBeGreaterThanOrEqual(sortedReads);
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

  it.each(BOTH_WAYS)('gets fewer shares at a time when their texts are long (%s)', async (way, snapshotBudget) => {
    const shares = Array.from({ length: 14 }, (_share, i) => shareOf(i + 1, 16, 'x'.repeat(50_000)));
    await keep(shares);
    const asked = watchStore();
    everyRowOnce(await pull({ untilFull: true, snapshotBudget }), shares);
    // Eleven megabytes are too much for one answer. After that it takes five, five and four shares.
    if (way === 'kept for its session') expect(reads(asked)).toEqual(Array.from({ length: 4 }, () => 'readExactGraphSnapshotBatch'));
    else expect(reads(asked).length).toBeLessThanOrEqual(1 + 3 * 3);
  });

  it('gets as many rows as it has asked for when it can\'t tell a full page from the last one', async () => {
    const shares = Array.from({ length: 8 }, (_share, i) => shareOf(i + 1, 16, 'x'.repeat(50_000)));
    await keep(shares);
    const pages = await pull({ limit: 120, snapshotBudget: TOO_MANY });
    everyRowOnce(pages, shares);
    expect(pages.map(page => page.length)).toEqual([120, 8]);
  });

  it('is sent a page as soon as it is full', async () => {
    const shares = Array.from({ length: 30 }, (_share, i) => shareOf(i + 1, 8, 'x'.repeat(50_000)));
    await keep(shares);
    const asked = watchStore();
    const pages = await pull({ untilFull: true, snapshotBudget: TOO_MANY });
    everyRowOnce(pages, shares);
    // A page has four megabytes: ten of these shares and a part of the next one.
    expect(pages.map(page => page.length)).toEqual([83, 83, 74]);
    // One or two answers fill it, and one more brings the rest of the share in which the page before ended.
    expect(reads(asked).length).toBeLessThanOrEqual(7);
  });

  it('goes on in the same order in a share in which a page has ended', async () => {
    // As whole terms, these are in the opposite order, because a quotation mark comes after a blank.
    const values = Array.from({ length: 16 }, (_, i) => `"${'x'.repeat(50_000)}${' !'.repeat(i)}"`);
    const shares = Array.from({ length: 8 }, (_share, i) => newShare(i + 1, values.map(object => ({
      graph: '', subject: `urn:long:${i}`, predicate: 'urn:value', object,
    }))));
    await keep(shares);
    const pages = await pull({ untilFull: true, snapshotBudget: TOO_MANY });
    everyRowOnce(pages, shares);
    expect(pages[0]!.length % 16).toBeGreaterThan(0);
  });

  it.each([['a new one', () => shareOf(1, 3_000)], ['an older one', () => {
    const { meta, rows } = olderShare('large', TOGETHER);
    return { meta, rows: [...rows, ...rowsOf(TOGETHER, 'older:large/.well-known/genid/row', 2_998)] };
  }]])('gets a share in smaller parts when one answer can\'t bring it, %s', async (_, make) => {
    const shares = [make(), shareOf(2, 2)];
    await keep(shares);
    const query = store.query.bind(store);
    const refused: string[] = [];
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      const limit = Number(/LIMIT (\d+)\s*$/.exec(sparql)?.[1] ?? 0);
      if (options?.source?.startsWith('sync.responder.read') && limit > 1_000) {
        refused.push(options.source);
        throw new StoreResponseTooLargeError(5, 10);
      }
      return query(sparql, options);
    });
    everyRowOnce(await pull(), shares);
    expect(refused.length).toBeGreaterThan(0);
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

  it.each([['small shares', () => many(200)], ['large ones', () => [shareOf(1, 2_100), shareOf(2, 2_100)]]])('has no more read for it once it has gone, %s', async (_, make) => {
    await keep(make());
    const gone = new AbortController();
    const asked = watchStore(source => { if (READS.includes(source)) gone.abort(new Error('the peer has gone')); });
    await expect(askAsPeer({ limit: 5_000, snapshotBudget: TOO_MANY })(0, gone.signal)).rejects.toThrow('the peer has gone');
    await new Promise(done => setTimeout(done, 50));
    expect(reads(asked)).toHaveLength(1);
    // The store hears of it, too, so a read that has begun ends early.
    expect(asked.filter(({ source }) => READS.includes(source)).every(({ cancellable }) => cancellable)).toBe(true);
  });
});
