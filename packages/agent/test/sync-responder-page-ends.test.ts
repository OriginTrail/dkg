import { readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sparqlEngineOf, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKG_NS, linesFromNquads, registerTestSyncHandler, subGraphRegistrationQuads } from './_helpers/sync-responder.js';
import { keepLongTextsInFiles, openLaneStore } from './_helpers/lane-store.js';

/*
 * A graph that is too large to be kept for a session goes out in pages straight
 * from the store. Each page says in its question where the one before has ended.
 */
const CG = 'page-ends';
const graph = (number: number): string => `did:dkg:context-graph:${CG}/context/${number}`;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
/** Every store sorts these in its own way. */
const KINDS = [
  '"1"', '"1"@en', `"1"^^<${XSD}integer>`, '"two\\nlines and a \\"quote\\""', '"Größe 🙂"',
  `"2026-12-29"^^<${XSD}date>`, '"x"^^<urn:own-kind>', 'urn:value', 'https://example.org/?a=1&b=2',
];
/** The same values as an answer writes them: by their letters, and those with the same letters by their datatype. */
const BY_LETTERS = [
  '"1"@en', `"1"^^<${XSD}integer>`, '"1"', `"2026-12-29"^^<${XSD}date>`, '"Größe 🙂"',
  '<https://example.org/?a=1&b=2>', String.raw`"two\nlines and a \"quote\""`, '<urn:value>', '"x"^^<urn:own-kind>',
];
/** Sorted by value, none of these has a place of its own. Blazegraph keeps the three times as one. */
const EQUAL = [
  ['urn:number', [`"1"^^<${XSD}integer>`, `"1.0"^^<${XSD}decimal>`, `"1.0E0"^^<${XSD}double>`, `"1.0E0"^^<${XSD}float>`]],
  ['urn:time', ['10:00:00Z', '11:00:00+01:00', '09:00:00-01:00'].map(time => `"2026-12-29T${time}"^^<${XSD}dateTime>`)],
] as const;
const rows = (number: number, subject: string, predicate: string, objects: readonly string[]): Quad[] =>
  objects.map(object => ({ graph: graph(number), subject, predicate, object }));
const entities = (number: number): Quad[] => Array.from({ length: 6 }, (_, i) => [
  ...rows(number, `urn:entity:${i}`, 'urn:kinds', KINDS),
  ...rows(number, `urn:entity:${i}`, 'urn:name', [`"entity ${i}"`]),
  ...EQUAL.flatMap(([predicate, objects]) => rows(number, `urn:entity:${i}`, predicate, objects)),
]).flat();
/** More values than any of the pages below has rows. */
const LIST = Array.from({ length: 40 }, (_, i) => `"value ${i}"`);

let store: TripleStore;
let close: () => Promise<unknown>;
beforeEach(async () => { ({ store, close } = await openLaneStore()); });
afterEach(async () => { vi.restoreAllMocks(); await close(); });

type Asked = Partial<Parameters<ReturnType<typeof registerTestSyncHandler>['invoke']>[0]>;

/** A peer: gives the rows of a page that begins at a row. */
function askAsPeer(limit: number, request: Asked = {}): (offset: number) => Promise<string[]> {
  const peer = registerTestSyncHandler(store, {
    syncPageSize: limit,
    snapshotBudget: { maxRows: 1_000, maxBytesEstimate: 10_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 10_000_000 },
  });
  return async offset => linesFromNquads(await peer.invoke({
    contextGraphId: CG, includeSharedMemory: false, phase: 'data', offset, limit, syncSessionId: `pages of ${limit}`, ...request,
  }));
}

async function pull(limit: number, request?: Asked): Promise<string[]> {
  const page = askAsPeer(limit, request);
  const got: string[] = [];
  for (;;) {
    const some = await page(got.length);
    got.push(...some);
    if (some.length < limit) return got;
  }
}

describe('a peer that gets a large graph in pages', () => {
  it.each([1, 2, 3, 4, 5, 7, 11, 25])('gets every row once, wherever a page of %i rows ends', async (limit) => {
    // Two assets may say something of the same entity, one right after the other.
    await store.insert([...entities(1), ...[2, 3].flatMap(number => rows(number, 'urn:list', 'urn:item', LIST)), ...entities(4)]);
    const all = await pull(500);
    expect(new Set(all).size).toBe(await store.countQuads());
    const query = vi.spyOn(store, 'query');
    expect(await pull(limit)).toEqual(all);
    const skipped = Math.max(...query.mock.calls.map(([sparql]) => Number(/OFFSET (\d+)/.exec(sparql)?.[1] ?? 0)));
    // Blazegraph skips all rows of the graph before the page. The others skip
    // only values of the property in which the page before has ended.
    if (sparqlEngineOf(store) === 'blazegraph') expect(skipped).toBeGreaterThan(LIST.length);
    else expect(skipped).toBeLessThan(LIST.length);
  });

  it('gets the same page again, and one that it asks for out of turn', async () => {
    await store.insert([...entities(1), ...rows(2, 'urn:list', 'urn:item', LIST)]);
    const all = await pull(500);
    const page = askAsPeer(6);
    // The property with 40 values begins at row 90 or 102, so the pages from 104 to 116 begin in the middle of it.
    for (const offset of [0, 6, 6, 12, 0, 6, 63, 69, 75, 104, 110, 116, 30, 36, 110]) {
      expect(await page(offset)).toEqual(all.slice(offset, offset + 6));
    }
  });

  it('gets rows about blank nodes', async () => {
    const blank = Array.from({ length: 5 }, (_, i) => [
      ...rows(1, `_:part${i}`, 'urn:kinds', KINDS.slice(0, 4)),
      ...rows(1, `urn:entity:${i}`, 'urn:part', [0, 1, 2].map(n => `_:part${(i + n) % 5}`)),
    ]).flat();
    await store.insert(blank);
    const all = await pull(500);
    expect(new Set(all).size).toBe(blank.length);
    for (const limit of [1, 2, 3, 5]) expect(await pull(limit)).toEqual(all);
  });

  it.each([1, 2, 3, 5, 8])('gets shared texts that the node keeps in files, also after a row before them went (pages of %i rows)', async (limit) => {
    const lane = await keepLongTextsInFiles({ store, close }, 100);
    ({ store, close } = lane);
    const SHARED = `did:dkg:context-graph:${CG}/_shared_memory`;
    const texts = Array.from({ length: 24 }, (_, i) => `"text ${i}${i % 2 ? ` ${'x'.repeat(100)}` : ''}"`);
    await store.insert([
      ...rows(1, 'urn:a', 'urn:item', ['"first"']), ...entities(1), ...rows(1, 'urn:list', 'urn:item', texts),
    ].map(quad => ({ ...quad, graph: SHARED })));
    expect(await readdir(lane.files)).toHaveLength(12);
    const all = await pull(500, { includeSharedMemory: true });
    expect(new Set(all).size).toBe(await store.countQuads());
    expect(all.filter(line => line.includes(' xxx'))).toHaveLength(12);
    expect(await pull(limit, { includeSharedMemory: true })).toEqual(all);

    const page = askAsPeer(limit, { includeSharedMemory: true });
    const got = await page(0);
    if (limit === 1) got.push(...await page(1));
    await store.deleteByPattern({ graph: SHARED, subject: 'urn:a' });
    while (got.length < all.length) got.push(...await page(got.length));
    expect(got).toEqual(all);
  });
});

/** Eight rows. `b` to `e` have been sent in two pages when others go and come. */
const NAMES = [...'bcdefghi'];
const SHAPES: Record<string, (name: string) => Quad> = {
  'about entities': name => rows(1, `urn:row:${name}`, 'urn:value', [`"${name}"`])[0]!,
  'about one property': name => rows(1, 'urn:list', 'urn:item', [`"${name}"`])[0]!,
  'about blank nodes': name => rows(1, `_:${name}`, 'urn:value', [`"${name}"`])[0]!,
};

describe('a peer that gets a large graph in pages while rows go and come', () => {
  it.each([
    ['none', 'about entities', '', '', 'all'],
    ['none', 'about one property', '', '', 'all'],
    ['none', 'about blank nodes', '', '', 'all'],
    // The graph has as many rows as before, and others at the same numbers.
    ['one before and one after', 'about entities', 'b', 'z', 'changed'],
    ['one before and one among the last', 'about entities', 'b', 'hh', 'changed'],
    ['two before and two after', 'about entities', 'bd', 'yz', 'changed'],
    ['one after and one before', 'about entities', 'h', 'a', 'changed'],
    ['the last one sent and one after', 'about entities', 'e', 'z', 'changed'],
    ['one before and one after', 'about one property', 'b', 'z', 'changed'],
    ['the last one sent and one after', 'about one property', 'e', 'z', 'changed'],
    ['one before and one after', 'about blank nodes', 'first', 'urn:z', 'changed'],
    // Rows before the last one sent do not count.
    ['one before', 'about entities', 'b', '', 'all'],
    ['a new one before', 'about entities', '', 'a', 'all'],
    ['one before and a new one before', 'about entities', 'b', 'a', 'all'],
  ])('%s, %s: %j go and %j come', async (_what, shape, gone, come, end) => {
    const rowOf = SHAPES[shape]!;
    await store.insert(NAMES.map(rowOf));
    const page = askAsPeer(2);
    const got = [...await page(0), ...await page(2)];
    // The order of blank nodes is the store's own.
    const nameOf = (line: string): string => /"([a-z]+)"/.exec(line)![1]!;
    const leaving = gone === 'first' ? [nameOf(got[0]!)] : [...gone];
    for (const name of leaving) await store.deleteByPattern({ graph: graph(1), object: `"${name}"` });
    if (come.startsWith('urn:')) await store.insert(rows(1, come, 'urn:value', ['"z"']));
    else await store.insert((come === 'hh' ? [come] : [...come]).map(rowOf));

    const rest = async (): Promise<string[]> => [...await page(4), ...await page(6), ...await page(8)];
    if (end === 'changed') {
      await expect(rest()).rejects.toThrow(/plan changed/);
      return;
    }
    got.push(...await rest());
    expect(got.map(nameOf).sort()).toEqual(NAMES);
  });
});

/*
 * Two requests that don't have a plan of their graphs: what a node that keeps its
 * shares for ever knows about them, and what came since a batch.
 */
describe('a peer that gets rows of several graphs in one page', () => {
  const root = `did:dkg:context-graph:${CG}`;
  const about = [`${root}/_shared_memory_meta`, `${root}/notes/_shared_memory_meta`];
  const named = (graphs: readonly string[], subject: string, objects: readonly string[]): Quad[] =>
    graphs.flatMap(name => objects.map(object => ({ graph: name, subject, predicate: 'urn:kinds', object })));
  const batch = (asset: string, entity: string, number: number): Quad[] => [
    { graph: `${root}/_meta`, subject: asset, predicate: `${DKG_NS}rootEntity`, object: entity },
    { graph: `${root}/_meta`, subject: asset, predicate: `${DKG_NS}batchId`, object: `"${number}"^^<${XSD}integer>` },
  ];

  it.each<[string, Asked, readonly string[]]>([
    ['about shares', { includeSharedMemory: true, phase: 'meta' }, about],
    ['since a batch', { sinceBatchId: '5' }, [graph(1), graph(2)]],
  ])('gets the rows %s once and in the same order from every store', async (_what, request, graphs) => {
    await store.insert([
      ...subGraphRegistrationQuads(CG, 'notes'),
      ...named(graphs, 'urn:entity:new', KINDS),
      ...named(graphs, 'urn:entity:numbers', EQUAL[0][1]),
      ...batch('urn:asset:new', 'urn:entity:new', 7),
      // Older than the batch, so only the request about shares gets it.
      ...named(graphs, 'urn:entity:old', ['"old"']),
      ...batch('urn:asset:old', 'urn:entity:old', 3),
    ]);
    const all = await pull(500, request);
    expect(all.filter(line => line.startsWith('<urn:entity:new>'))).toEqual(
      graphs.flatMap(name => BY_LETTERS.map(object => `<urn:entity:new> <urn:kinds> ${object} <${name}> .`)),
    );
    expect(all.filter(line => line.startsWith('<urn:entity:numbers>')).length).toBe(2 * EQUAL[0][1].length);
    // Blazegraph does not leave out what is older than the batch. No node of today asks that way.
    expect(all.some(line => line.startsWith('<urn:entity:old>')))
      .toBe(request.sinceBatchId === undefined || sparqlEngineOf(store) === 'blazegraph');
    for (const limit of [1, 2, 3, 5, 7]) expect(await pull(limit, request), `pages of ${limit}`).toEqual(all);
  });
});
