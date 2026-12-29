import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sparqlEngineOf, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { linesFromNquads, registerTestSyncHandler } from './_helpers/sync-responder.js';
import { openLaneStore } from './_helpers/lane-store.js';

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
/** Sorted by value, none of these has a place of its own. Blazegraph keeps the three times as one. */
const EQUAL = [
  ['urn:number', [`"1"^^<${XSD}integer>`, `"1.0"^^<${XSD}decimal>`, `"1.0E0"^^<${XSD}double>`, `"1.0E0"^^<${XSD}float>`]],
  ['urn:time', ['10:00:00Z', '11:00:00+01:00', '09:00:00-01:00'].map(time => `"2026-12-29T${time}"^^<${XSD}dateTime>`)],
] as const;
/** One of each kind, for places that are named by what a value looks like. */
const TYPED = Object.entries({
  boolean: 'true', long: '-7', byte: '+3', unsignedInt: '007', decimal: '-0.50', double: '1.5E30', float: '-INF', duration: 'P1DT2H',
  yearMonthDuration: 'P14M', dayTimeDuration: 'PT90M', time: '10:00:00.50Z', gYear: '2026', gYearMonth: '2026-12', gMonthDay: '--12-29',
  gDay: '---29', gMonth: '--12', hexBinary: '0fb7', base64Binary: 'AQID', anyURI: 'urn:x', token: ' a  b ', dateTimeStamp: '2026-12-29T10:00:00.120+02:00',
}).map(([type, text]) => `"${text}"^^<${XSD}${type}>`);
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

/** A peer: gives the rows of a page that begins at a row. */
function askAsPeer(limit: number): (offset: number) => Promise<string[]> {
  const peer = registerTestSyncHandler(store, {
    syncPageSize: limit,
    snapshotBudget: { maxRows: 1_000, maxBytesEstimate: 10_000_000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 10_000_000 },
  });
  return async offset => linesFromNquads(await peer.invoke({
    contextGraphId: CG, includeSharedMemory: false, phase: 'data', offset, limit, syncSessionId: `pages of ${limit}`,
  }));
}

async function pull(limit: number): Promise<string[]> {
  const page = askAsPeer(limit);
  const got: string[] = [];
  for (;;) {
    const some = await page(got.length);
    got.push(...some);
    if (some.length < limit) return got;
  }
}

describe('a peer that gets a large graph in pages', () => {
  it.each([1, 2, 3, 4, 5, 7, 11, 25])('gets every row once, wherever a page of %i rows ends', async (limit) => {
    await store.insert([...entities(1), ...rows(2, 'urn:list', 'urn:item', LIST), ...entities(3)]);
    const all = await pull(500);
    expect(new Set(all).size).toBe(await store.countQuads());
    const query = vi.spyOn(store, 'query');
    expect(await pull(limit)).toEqual(all);
    const skipped = Math.max(...query.mock.calls.map(([sparql]) => Number(/OFFSET (\d+)/.exec(sparql)?.[1] ?? 0)));
    // Blazegraph skips all rows of the graph before the page. The others skip
    // only values with the letters of the last one sent, such as "1", "1"@en and 1.
    if (sparqlEngineOf(store) === 'blazegraph') expect(skipped).toBeGreaterThan(LIST.length);
    else expect(skipped).toBeLessThan(4);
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

  it.each([1, 2, 3, 5, 8])('finds its place by the letters of any value when rows before it moved (pages of %i rows)', async (limit) => {
    // The stores sort "～" and "🙂" in two ways. The long ones begin with the same 200 letters.
    const texts = ['', 'a', 'é', '～', '🙂', '\\\\', '\\\\u0041', '\\t', '\\"',
      ...['\\"', '\\n', '🙂'].flatMap(end => [1, 2, 3, 4].map(i => 'x'.repeat(199) + end + i))];
    await store.insert([
      ...['urn:a', 'urn:b'].flatMap(subject => rows(1, subject, 'urn:value', ['"first"'])), ...entities(1),
      ...rows(1, 'urn:list', 'urn:item', ['_:one', '_:two', ...KINDS, ...texts.map(text => `"${text}"`)]),
      ...TYPED.flatMap((value, i) => rows(1, 'urn:typed', `urn:kind:${i}`, [value, '"~"'])),
    ]);
    const all = await pull(500);
    expect(new Set(all).size).toBe(await store.countQuads());
    const page = askAsPeer(limit);
    const got = await page(0);
    if (limit === 1) got.push(...await page(1));

    await store.deleteByPattern({ graph: graph(1), subject: 'urn:a' });
    await store.insert(rows(1, 'urn:aa', 'urn:value', ['"first"']));
    const query = vi.spyOn(store, 'query');
    while (got.length < all.length) got.push(...await page(got.length));
    expect(got).toEqual(all);
    // By their number, up to a hundred rows would be skipped.
    expect(Math.max(...query.mock.calls.map(([sparql]) => Number(/OFFSET (\d+)/.exec(sparql)?.[1] ?? 0)))).toBeLessThan(8);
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
    ['one before', 'about one property', 'b', '', 'all'],
    ['a new one before', 'about one property', '', 'a', 'all'],
    ['one before and a new one before', 'about one property', 'b', 'aa', 'all'],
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
    else await store.insert((come === 'hh' || come === 'aa' ? [come] : [...come]).map(rowOf));

    const rest = async (): Promise<string[]> => [...await page(4), ...await page(6), ...await page(8)];
    if (end === 'changed') {
      await expect(rest()).rejects.toThrow(/plan changed/);
      return;
    }
    got.push(...await rest());
    expect(got.map(nameOf).sort()).toEqual(NAMES);
  });
});
