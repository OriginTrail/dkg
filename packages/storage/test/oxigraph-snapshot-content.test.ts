import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import oxigraph from 'oxigraph';
import { captureOxigraphSnapshot, loadOxigraphSnapshot } from '../src/adapters/oxigraph-snapshot.js';
import { OxigraphSnapshotWriter } from '../src/adapters/oxigraph-snapshot-writer.js';

/** `take`: how many bytes the disk accepts of one write. `failAfter`: how many it accepts in all. */
const disk = vi.hoisted(() => ({ take: Infinity, failAfter: Infinity, taken: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    writeSync: (fd: number, bytes: Uint8Array, offset: number, length: number, position: number) => {
      if (disk.taken >= disk.failAfter) throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' });
      const count = fs.writeSync(fd, bytes, offset, Math.min(length, disk.take), position);
      disk.taken += count;
      return count;
    },
  };
});

const { namedNode, literal, blankNode, quad, defaultGraph } = oxigraph;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
let directory = '';

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(disk, { take: Infinity, failAfter: Infinity, taken: 0 });
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = '';
});

/** The engine writes the text of each graph, as in a large store, unless `maxRowsInMemory` says otherwise. */
async function save(store: oxigraph.Store, maxRowsInMemory = 0, letReadsIn = async () => true): Promise<string> {
  directory ||= mkdtempSync(join(tmpdir(), 'dkg-snapshot-content-'));
  const path = join(directory, 'store.nq');
  const fd = openSync(path, 'w');
  try {
    for (const text of await captureOxigraphSnapshot(store, fd, letReadsIn, maxRowsInMemory)) writeFileSync(fd, text);
  } finally { closeSync(fd); }
  return path;
}

/** One line per row, taken from the rows themselves: how releases up to 10.2.7 wrote this file. */
const rowByRow = (store: oxigraph.Store): string[] => store.match().map(row => `${row.toString()} .`).sort();

function linesOf(path: string): string[] {
  const text = readFileSync(path, 'utf8');
  expect(text === '' || text.endsWith(' .\n')).toBe(true);
  return text.split('\n').slice(0, -1).sort();
}

/** Blank nodes get new names on every load, so compare the rows without them. */
function shapeOf(store: oxigraph.Store): string[] {
  return store.match().map(row => row.toString().replace(/_:[A-Za-z0-9]+/g, '_:b')).sort();
}

function storeWithEveryKindOfTerm(): oxigraph.Store {
  const store = new oxigraph.Store();
  const texts = [
    '', ' ', 'plain', 'line\nbreak', 'carriage\r\nreturn\ttab', 'quote " and backslash \\', 'ends with a backslash\\',
    ' .\n', 'a row in a text .\n<urn:x> <urn:y> <urn:z> <urn:g> .\n', '\\u0041 \\n', '$& $1 $$',
    '\u0000\u0001\b\f\u007f', '\u0085\u2028\u2029', '\ufeffbyte order mark', 'é ü 漢字 💧 👩‍🔬',
  ];
  const graphs = [
    defaultGraph(), namedNode('urn:graph'), namedNode('http://example.org/graph?a=1&b=$&#part'), namedNode('urn:gräph:💧:%20'),
    namedNode('did:dkg:context-graph:example/_shared_memory_meta'), blankNode('graph'),
  ];
  for (const graph of graphs) {
    for (const text of texts) {
      store.add(quad(namedNode('urn:text'), namedNode('urn:plain'), literal(text), graph));
      store.add(quad(blankNode('shared'), namedNode('urn:language'), literal(text, 'en-GB'), graph));
      store.add(quad(namedNode('urn:text'), namedNode('urn:typed'), literal(text, namedNode('urn:type:é')), graph));
    }
    for (const [value, type] of [
      ['01', 'integer'], ['abc', 'integer'], ['1.50', 'decimal'], ['1e3', 'double'], ['NaN', 'double'], ['-INF', 'float'],
      ['true', 'boolean'], ['2020-01-01T00:00:00.000Z', 'dateTime'], ['P1DT2H', 'duration'],
      ['99999999999999999999999999999999', 'integer'],
    ] as const) {
      store.add(quad(namedNode('urn:value'), namedNode('urn:typed'), literal(value, namedNode(XSD + type)), graph));
    }
    store.add(quad(namedNode('urn:ünï:💧'), namedNode('urn:to'), namedNode('http://example.org/%7Ea/$&/(b)\'c'), graph));
    store.add(quad(namedNode('urn:to'), namedNode('urn:blank'), blankNode('shared'), graph));
  }
  // Texts longer than one written piece.
  for (const text of ['x'.repeat(100_000), '💧'.repeat(40_000)]) {
    store.add(quad(namedNode('urn:text'), namedNode('urn:long'), literal(text), namedNode('urn:graph')));
  }
  // Graphs smaller and larger than one written piece, and one that lost all its rows.
  for (let i = 0; i < 3_000; i++) store.add(quad(namedNode(`urn:row:${i}`), namedNode('urn:p'), literal(`value ${i}`), namedNode('urn:large')));
  for (let i = 0; i < 300; i++) store.add(quad(namedNode(`urn:row:${i}`), namedNode('urn:p'), literal(`value ${i}`), namedNode(`urn:small:${i}`)));
  const removed = quad(namedNode('urn:gone'), namedNode('urn:p'), literal('gone'), namedNode('urn:emptied'));
  store.add(removed);
  store.delete(removed);
  return store;
}

describe('the content of a saved embedded store', () => {
  it('has exactly the rows, byte for byte, that a save row by row has', async () => {
    const store = storeWithEveryKindOfTerm();
    const match = vi.spyOn(oxigraph.Store.prototype, 'match');
    const path = await save(store);
    expect(match).not.toHaveBeenCalled(); // No row became a JavaScript object.
    match.mockRestore();
    const lines = linesOf(path);
    expect(lines).toHaveLength(store.size);
    expect(lines).toEqual(rowByRow(store));
  });

  it('has the same rows in a small store, which returns its text', async () => {
    const store = storeWithEveryKindOfTerm();
    const dump = vi.spyOn(oxigraph.Store.prototype, 'dump');
    const path = await save(store, store.size);
    expect(dump).not.toHaveBeenCalled();
    expect(linesOf(path)).toEqual(rowByRow(store));
  });

  it('loads back as the same data, and saves the same data again', async () => {
    const store = storeWithEveryKindOfTerm();
    const second = new oxigraph.Store();
    loadOxigraphSnapshot(second, await save(store));
    expect(second.size).toBe(store.size);
    expect(shapeOf(second)).toEqual(shapeOf(store));
    // One blank node stays one node in all graphs.
    const shared = 'SELECT (COUNT(DISTINCT ?b) AS ?n) { { <urn:to> <urn:blank> ?b } UNION { GRAPH ?g { <urn:to> <urn:blank> ?b } } }';
    expect((second.query(shared) as Map<string, oxigraph.Term>[])[0]!.get('n')!.value).toBe('1');
    const third = new oxigraph.Store();
    loadOxigraphSnapshot(third, await save(second));
    expect(shapeOf(third)).toEqual(shapeOf(store));
  });

  it.each([0, 1])('writes an empty store as an empty file (up to %s rows in memory)', async (maxRowsInMemory) => {
    expect(readFileSync(await save(new oxigraph.Store(), maxRowsInMemory), 'utf8')).toBe('');
  });

  it('writes a graph row by row when its text is too long for one string', async () => {
    const store = storeWithEveryKindOfTerm();
    const dump = oxigraph.Store.prototype.dump;
    let refused = 0;
    vi.spyOn(oxigraph.Store.prototype, 'dump').mockImplementation(function (this: oxigraph.Store, options) {
      const text = dump.call(this, options);
      if (text.length > 100_000) { refused++; throw new RangeError('Cannot create a string longer than 100000'); }
      return text;
    });
    const path = await save(store);
    expect(refused).toBeGreaterThan(1);
    expect(linesOf(path)).toEqual(rowByRow(store));
    // The engine may lose memory with every try, so the next save does not try these graphs again.
    const before = refused;
    expect(linesOf(await save(store))).toEqual(rowByRow(store));
    expect(refused).toBe(before);
  });

  it.each([
    ['a graph is missing', (text: string) => (text.includes('urn:row:2999') ? '' : text)],
    ['the last row is cut off', (text: string) => text.slice(0, -1)],
    ['a row is there twice', (text: string) => text + text.slice(0, text.indexOf('\n') + 1)],
  ])('starts over from a list of all rows when %s', async (_what, spoil) => {
    const store = storeWithEveryKindOfTerm();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dump = oxigraph.Store.prototype.dump;
    vi.spyOn(oxigraph.Store.prototype, 'dump').mockImplementation(function (this: oxigraph.Store, options) {
      return spoil(dump.call(this, options));
    });
    const path = await save(store);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(linesOf(path)).toEqual(rowByRow(store));
  });

  it('starts over from a list of all rows when the engine cannot read one graph at all', async () => {
    const store = storeWithEveryKindOfTerm();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failsFor = (graph: unknown) => { if (String(graph) === '<urn:large>') throw new WebAssembly.RuntimeError('unreachable'); };
    const { dump, match } = oxigraph.Store.prototype;
    vi.spyOn(oxigraph.Store.prototype, 'dump').mockImplementation(function (this: oxigraph.Store, options) {
      failsFor(options.from_graph_name);
      return dump.call(this, options);
    });
    vi.spyOn(oxigraph.Store.prototype, 'match').mockImplementation(function (this: oxigraph.Store, ...terms) {
      failsFor(terms[3]);
      return match.apply(this, terms);
    });
    const path = await save(store);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('unreachable');
    expect(linesOf(path)).toEqual(rowByRow(store));
  });

  it('lets reads in between two graphs, and starts over in one go if a write came through', async () => {
    const store = storeWithEveryKindOfTerm();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock += 1_000);
    let pauses = 0;
    expect(linesOf(await save(store, 0, async () => { pauses++; return true; }))).toEqual(rowByRow(store));
    expect(pauses).toBeGreaterThan(100);
    expect(warn).not.toHaveBeenCalled();

    // One row less and one more in a graph that is already written: the number of rows stays the same.
    let writes = 0;
    const path = await save(store, 0, async () => {
      writes++;
      store.delete(quad(namedNode('urn:value'), namedNode('urn:typed'), literal('true', namedNode(`${XSD}boolean`)), defaultGraph()));
      store.add(quad(namedNode('urn:late'), namedNode('urn:p'), literal('late'), defaultGraph()));
      return false;
    });
    expect(writes).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(linesOf(path)).toEqual(rowByRow(store));
  });

  it('writes everything when the disk takes only part of each write', async () => {
    const store = storeWithEveryKindOfTerm();
    disk.take = 10_000;
    expect(linesOf(await save(store))).toEqual(rowByRow(store));
    expect(disk.taken).toBeGreaterThan(100_000);
  });

  it('keeps the last good file when the disk is full half way, and saves everything later', async () => {
    const store = new oxigraph.Store();
    store.add(quad(namedNode('urn:first'), namedNode('urn:p'), literal('saved'), defaultGraph()));
    const path = await save(store);
    const lastGood = readFileSync(path, 'utf8');
    const full = storeWithEveryKindOfTerm();
    const writer = new OxigraphSnapshotWriter(path, (fd, letReadsIn) => captureOxigraphSnapshot(full, fd, letReadsIn, 0));
    writer.changing();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.assign(disk, { failAfter: 200_000, taken: 0 });
    await expect(writer.flush()).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(disk.taken).toBeGreaterThanOrEqual(200_000);
    expect(error).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, 'utf8')).toBe(lastGood);
    disk.failAfter = Infinity;
    await writer.flush();
    expect(linesOf(path)).toEqual(rowByRow(full));
  });

  it.each([['small', 1_000_000], ['large', 0]])('has no row written after the capture of a %s store', async (_size, maxRowsInMemory) => {
    const store = storeWithEveryKindOfTerm();
    const before = rowByRow(store);
    const late = quad(namedNode('urn:late'), namedNode('urn:p'), literal('late'), namedNode('urn:graph'));
    directory = mkdtempSync(join(tmpdir(), 'dkg-snapshot-content-'));
    const path = join(directory, 'store.nq');
    const writer = new OxigraphSnapshotWriter(path, async (fd, letReadsIn) => {
      const text = await captureOxigraphSnapshot(store, fd, letReadsIn, maxRowsInMemory);
      writer.changing();
      store.add(late);
      return text;
    });
    await writer.flush();
    expect(linesOf(path)).toEqual(before);
    await writer.flush();
    expect(linesOf(path)).toEqual([...before, `${late.toString()} .`].sort());
  });
});
