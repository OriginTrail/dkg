import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import { openBlazegraphSelectStream } from '../src/adapters/blazegraph-select-stream.js';
import type { ReadGraphStreamingAdapter, SelectRowStream } from '../src/read-graph/adapter-contract.js';
import { ReadGraphBuildTrace } from '../src/read-graph/build-trace.js';
import { MemberStreamCopy, StreamWindows, tripleHeapBytes, type MemberWindowCopyContext, type StreamKeepAlive } from '../src/read-graph/member-window-copy.js';
import type { MemberTriple } from '../src/read-graph/member-windows.js';
import type { QueryResult, TripleStore } from '../src/triple-store.js';

type StreamWindow = Awaited<ReturnType<StreamWindows['take']>>;

/** A row; with a `filler`, a wide literal, distinct in each row. */
const row = (i: number, filler = '') => ({ s: `urn:s${i}`, p: 'urn:p', o: filler === '' ? `"${i}"` : `"${i}-${filler}"` });
const triple = (i: number): MemberTriple => [`urn:s${i}`, 'urn:p', `"${i}"`];
const triples = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => triple(from + i));
/** A batch every 5 s, as by default, with a cap the tests reach; and no keep-alive. */
const KEEP: StreamKeepAlive = { intervalMs: 5_000, rows: 5_000 };
const OFF: StreamKeepAlive = { intervalMs: 5_000, rows: 0 };

/** Let every promise chain that waits on no timer run to where it waits. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Let `count` keep-alive waits of `ms` pass, each with what it starts. */
async function waits(count: number, ms = 5_000): Promise<void> {
  for (let wait = 0; wait < count; wait += 1) {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  }
}

/**
 * A streamed read of `total` rows in the store's order, handed over in batches of the size asked, or of `batch`, as the
 * consumer takes them. With `breakAt` it breaks off there, as a store that closed the connection; with `width`, each
 * literal is that many characters wider, or as many as `width` gives for its row.
 */
function fakeRead(total: number, { batch, breakAt, width = 0 }: { batch?: number; breakAt?: number; width?: Width } = {}) {
  const seen = { rows: 0, batches: 0, cancelled: false, ended: false };
  const fillerOf = fillers(width);
  const stream: SelectRowStream = {
    async read(size, consume) {
      try {
        const step = batch ?? size;
        for (let at = 0; at < total && !seen.cancelled; at += step) {
          if (breakAt !== undefined && at >= breakAt) throw new TypeError('terminated', { cause: new Error('other side closed') });
          const rows = Array.from({ length: Math.min(step, total - at) }, (_, i) => row(at + i, fillerOf(at + i)));
          seen.rows += rows.length;
          seen.batches += 1;
          await consume(rows);
        }
        return seen.rows;
      } finally {
        seen.ended = true;
      }
    },
    async cancel() {
      seen.cancelled = true;
    },
  };
  return { stream, seen };
}

/** Each window taken: where it starts, its size, its first triple and the one after it. */
const shape = ({ triples: taken, next, from }: StreamWindow) => ({ from, size: taken.length, first: taken[0], next });

describe('read-graph member stream keep-alive', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads one more batch every interval while the copy works on a window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { stream, seen } = fakeRead(20_000);
    const windows = new StreamWindows(stream, 2_500, KEEP);
    expect(shape(await windows.take())).toEqual({ from: 0, size: 2_500, first: triple(0), next: triple(2_500) });
    await settle();
    // The read stops once more than a window waits; the copy takes minutes over its window.
    expect(seen.rows).toBe(3_000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(4_999);
    await settle();
    expect(seen.rows).toBe(3_000);
    // The first wait reads on to more than a window, as the copy's next take would; then one batch a wait.
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(seen.rows).toBe(6_000);
    for (const rows of [7_000, 8_000, 9_000]) {
      await waits(1);
      expect(seen.rows).toBe(rows);
    }
    // The rows read meanwhile come in the read's order, as the copy takes them.
    const later: StreamWindow[] = [];
    for (let window = await windows.take(); ; window = await windows.take()) {
      later.push(window);
      if (window.next === undefined) break;
    }
    expect(later.map(({ from }) => from)).toEqual([2_500, 5_000, 7_500, 10_000, 12_500, 15_000, 17_500]);
    expect(later.flatMap(({ triples: taken }) => taken)).toEqual(triples(2_500, 20_000));
  });

  it('stops at its cap of rows beyond a window, and reads on once the copy takes rows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { stream, seen } = fakeRead(20_000);
    const windows = new StreamWindows(stream, 2_500, KEEP);
    await windows.take();
    await waits(5);
    // 7,500 rows wait: a window and the cap of 5,000 beyond it. No wait is set, and none reads more.
    expect(seen.rows).toBe(10_000);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(seen.rows).toBe(10_000);
    // The copy takes the next window from the rows that wait: the read is below its cap, and goes on.
    expect(shape(await windows.take())).toEqual({ from: 2_500, size: 2_500, first: triple(2_500), next: triple(5_000) });
    expect(vi.getTimerCount()).toBe(1);
    await waits(1);
    expect(seen.rows).toBe(11_000);
  });

  it('reads as it did before for a copy that takes each window within the interval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = async (keepAlive: StreamKeepAlive) => {
      const { stream, seen } = fakeRead(12_345);
      const windows = new StreamWindows(stream, 2_500, keepAlive);
      const taken: StreamWindow[] = [];
      const read: number[] = [];
      for (;;) {
        const window = await windows.take();
        await settle();
        taken.push(window);
        read.push(seen.rows);
        if (window.next === undefined) break;
        await vi.advanceTimersByTimeAsync(4_999);
        await settle();
      }
      return { taken, read };
    };
    const kept = await run(KEEP);
    expect(kept.taken.map(shape)).toEqual([
      { from: 0, size: 2_500, first: triple(0), next: triple(2_500) },
      { from: 2_500, size: 2_500, first: triple(2_500), next: triple(5_000) },
      { from: 5_000, size: 2_500, first: triple(5_000), next: triple(7_500) },
      { from: 7_500, size: 2_500, first: triple(7_500), next: triple(10_000) },
      { from: 10_000, size: 2_345, first: triple(10_000), next: undefined },
    ]);
    expect(kept.taken.flatMap(({ triples: taken }) => taken)).toEqual(triples(0, 12_345));
    // Each take reads until more than a window waits, and no more.
    expect(kept.read).toEqual([3_000, 6_000, 8_000, 11_000, 12_345]);
    expect(await run(OFF)).toEqual(kept);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears its wait when the copy cancels the read, and when the read ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { stream, seen } = fakeRead(20_000);
    const windows = new StreamWindows(stream, 2_500, KEEP);
    await windows.take();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    await windows.cancel();
    expect(vi.getTimerCount()).toBe(0);
    await settle();
    expect(seen).toMatchObject({ rows: 3_000, cancelled: true, ended: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(seen.rows).toBe(3_000);
    expect(vi.getTimerCount()).toBe(0);

    // A read that ends while it is held back: one that does not wait for its last batch to be taken.
    let fail!: () => void;
    const failing = new Promise<void>((resolve) => { fail = resolve; });
    const broken = new TypeError('terminated');
    const ending: SelectRowStream = {
      async read(_, consume) {
        await consume([row(0), row(1)]);
        void consume([row(2), row(3)]);
        await failing;
        throw broken;
      },
      async cancel() {},
    };
    const ended = new StreamWindows(ending, 3, KEEP);
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    fail();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    // Its whole window, with the row after it, comes first; then the break.
    expect(await ended.take()).toEqual({ triples: [triple(0), triple(1), triple(2)], next: triple(3), from: 0 });
    await expect(ended.take()).rejects.toMatchObject({ message: 'A streamed read broke off', cause: broken });

    // A read that ends with a batch the keep-alive took: its last window follows.
    const short = fakeRead(3_500);
    const last = new StreamWindows(short.stream, 2_500, KEEP);
    expect(shape(await last.take())).toEqual({ from: 0, size: 2_500, first: triple(0), next: triple(2_500) });
    await waits(1);
    expect(short.seen).toMatchObject({ rows: 3_500, ended: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(await last.take()).toEqual({ triples: triples(2_500, 3_500), next: undefined, from: 2_500 });
  });

  it('hands out the windows a read took whole before it broke off, then the break, and the copy reads the graph again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The read breaks off at row 6,000, in the second batch the keep-alive takes: a whole window and the row after it wait.
    const { stream, seen } = fakeRead(20_000, { breakAt: 6_000 });
    const windows = new StreamWindows(stream, 2_500, KEEP);
    await windows.take();
    await waits(2);
    expect(seen).toMatchObject({ rows: 6_000, ended: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(shape(await windows.take())).toEqual({ from: 2_500, size: 2_500, first: triple(2_500), next: triple(5_000) });
    // Less than a window and the row after it waits: the break comes now.
    await expect(windows.take()).rejects.toMatchObject({ message: 'A streamed read broke off', cause: expect.objectContaining({ message: 'terminated' }) });

    // A copy whose job stopped, or that cancelled its read, gets the break at once, though a whole window waits.
    for (const stop of ['abort', 'cancel'] as const) {
      const broken = fakeRead(20_000, { breakAt: 6_000 });
      const job = new AbortController();
      const stopped = new StreamWindows(broken.stream, 2_500, KEEP, job.signal);
      await stopped.take();
      await waits(2);
      expect(broken.seen).toMatchObject({ rows: 6_000, ended: true });
      if (stop === 'abort') job.abort();
      else await stopped.cancel();
      await expect(stopped.take()).rejects.toMatchObject({ message: 'A streamed read broke off' });
    }
  });

  const indices = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
  it.each([
    { batch: 5, breakAt: 15, opened: 1, windows: [indices(0, 6), indices(6, 12)] },
    { batch: 4, breakAt: 12, opened: 2, windows: [indices(0, 6)] },
  ])('reopens a read broken at $breakAt after copying a six-row window', async ({ batch, breakAt, opened, windows }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const graph = 'urn:graph:big';
    const readGraph = readGraphIri({ scope: readScope('keepalive'), layer: MemoryLayer.VerifiableMemory });
    const reads: Array<ReturnType<typeof fakeRead>> = [];
    const streaming: ReadGraphStreamingAdapter = {
      async streamSelect() {
        reads.push(fakeRead(20, { batch, breakAt: reads.length === 0 ? breakAt : undefined }));
        return reads.at(-1)!.stream;
      },
    };
    const { store, send, held, sent } = copyStore(readGraph);
    const context: MemberWindowCopyContext = {
      store, options: {}, readGraph, fence: { state: 'building', generation: 1 }, budget: 6, send, trace: new ReadGraphBuildTrace(),
    };
    const copy = new MemberStreamCopy(context, graph, streaming);
    expect(await copy.advance()).toBe(false);
    expect(sent).toEqual([indices(0, 6)]);
    // While the copy waits for its next hold, the keep-alive reads on, and the read breaks off.
    await waits(2);
    expect(reads[0]!.seen).toMatchObject({ rows: breakAt, ended: true });
    // Six waiting rows alone cannot prove EOF. A successor row lets
    // us commit the window, otherwise the copy has to reopen first.
    expect(await copy.advance()).toBe(false);
    expect(reads).toHaveLength(opened);
    expect(sent).toEqual(windows);
    // Reopening skips the rows the read graph already holds.
    let end = false;
    for (let hold = 0; hold < 6 && !end; hold += 1) end = await copy.advance();
    expect(end).toBe(true);
    expect(reads).toHaveLength(2);
    expect(reads[1]!.seen).toMatchObject({ rows: 20, ended: true });
    expect(sent).toEqual([indices(0, 6), indices(6, 12), indices(12, 18), indices(18, 20)]);
    expect([...held].sort((a, b) => a - b)).toEqual(indices(0, 20));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sends no window of a read that broke off once its job stopped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const readGraph = readGraphIri({ scope: readScope('keepalive'), layer: MemoryLayer.VerifiableMemory });
    const read = fakeRead(20, { batch: 5, breakAt: 15 });
    const streaming: ReadGraphStreamingAdapter = { streamSelect: async () => read.stream };
    const { store, send, sent } = copyStore(readGraph);
    const job = new AbortController();
    const context: MemberWindowCopyContext = {
      store, options: { signal: job.signal }, readGraph, fence: { state: 'building', generation: 1 }, budget: 6, send, trace: new ReadGraphBuildTrace(),
    };
    const copy = new MemberStreamCopy(context, 'urn:graph:big', streaming);
    expect(await copy.advance()).toBe(false);
    await waits(2);
    // A whole window and the row after it wait in the read that broke off, but the job stopped: the copy stops with it.
    expect(read.seen).toMatchObject({ rows: 15, ended: true });
    job.abort();
    await expect(copy.advance()).rejects.toMatchObject({ message: 'A streamed read broke off' });
    expect(sent).toEqual([[0, 1, 2, 3, 4, 5]]);
  });

  it('keeps a read alive with its defaults: a batch every second, up to 180,000 rows beyond a window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { stream, seen } = fakeRead(400_000);
    const windows = new StreamWindows(stream, 50_000);
    await windows.take();
    await settle();
    expect(seen.rows).toBe(51_000);
    const read: number[] = [];
    for (let wait = 0; wait < 182; wait += 1) {
      await waits(1, 1_000);
      read.push(seen.rows);
    }
    // The first wait reads the next window; then a batch every wait, for three minutes, until 180,000 rows lie beyond it.
    expect(read[0]).toBe(101_000);
    expect(read.slice(1, 180).every((rows, wait) => rows === read[wait]! + 1_000)).toBe(true);
    expect(read.slice(179)).toEqual([280_000, 280_000, 280_000]);
    expect(vi.getTimerCount()).toBe(0);
    await windows.cancel();
  });

  it('stops reading ahead at its bytes for wide literals, also before the next window is whole, and reads on once the copy takes rows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Literals of 1,000 characters, each distinct: about 2.2 kB a row as estimated, so 3 MB holds about 1,340 rows.
    const { stream, seen } = fakeRead(20_000, { width: 1_000 });
    const windows = new StreamWindows(stream, 2_500, { ...KEEP, bytes: 3_000_000 });
    const held = (from: number) => wideBytes(from, seen.rows);
    // The copy asks for its first window: the read takes it whole, over the bytes, and one batch more.
    expect(shape(await windows.take())).toMatchObject({ from: 0, size: 2_500 });
    await settle();
    expect(seen.rows).toBe(3_000);
    expect(vi.getTimerCount()).toBe(1);
    // Ahead of the copy the read stops at the bytes, after one batch: not at a window and a batch, as narrow rows do.
    await waits(1);
    expect(seen.rows).toBe(4_000);
    expect(held(2_500)).toBeGreaterThanOrEqual(3_000_000);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(seen.rows).toBe(4_000);
    // The copy asks for the next window: the read takes it whole, past the bytes, then reads ahead within them again.
    expect(shape(await windows.take())).toMatchObject({ from: 2_500, size: 2_500 });
    await settle();
    expect(seen.rows).toBe(6_000);
    expect(vi.getTimerCount()).toBe(1);
    await waits(1);
    expect(seen.rows).toBe(7_000);
    expect(vi.getTimerCount()).toBe(0);
    // Every row comes through in order.
    const rest: StreamWindow[] = [];
    for (let window = await windows.take(); ; window = await windows.take()) {
      rest.push(window);
      if (window.next === undefined) break;
    }
    expect(rest.map(({ from }) => from)).toEqual([5_000, 7_500, 10_000, 12_500, 15_000, 17_500]);
    expect(rest.flatMap(({ triples: taken }) => taken.map(([s]) => s))).toEqual(Array.from({ length: 15_000 }, (_, i) => `urn:s${5_000 + i}`));
  });

  it('keeps a read of wide literals within 128 MiB with its defaults: 10,000 rows past the next window, not 180,000', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { stream, seen } = fakeRead(400_000, { width: 1_000 });
    const windows = new StreamWindows(stream, 50_000);
    await windows.take();
    await settle();
    expect(seen.rows).toBe(51_000);
    const read: number[] = [];
    for (let wait = 0; wait < 30; wait += 1) {
      await waits(1, 1_000);
      read.push(seen.rows);
    }
    // The first wait reads the next window; then a batch every wait until the rows held take 128 MiB, not 180,000 rows on.
    expect(read[0]).toBe(101_000);
    const stopped = read.at(-1)!;
    expect(stopped).toBe(110_000);
    expect(read.indexOf(stopped)).toBe(9);
    expect(wideBytes(50_000, stopped)).toBeGreaterThanOrEqual(128 * 1024 * 1024);
    expect(wideBytes(50_000, stopped - 1_000)).toBeLessThan(128 * 1024 * 1024);
    expect(vi.getTimerCount()).toBe(0);
    await windows.cancel();
  });

  it('goes past its bytes by at most the batch that reaches them, also where that batch is far wider than the rows before it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Narrow rows, but for one batch of literals of 128 Ki characters each: about 256 KiB a row as estimated.
    const bytes = 128 * 1024 * 1024;
    const width = (i: number) => (i >= 51_000 && i < 52_000 ? 131_072 : 0);
    const { stream, seen } = fakeRead(200_000, { width });
    const windows = new StreamWindows(stream, 50_000);
    await windows.take();
    await settle();
    expect(seen.rows).toBe(51_000);
    // The 1,000 narrow rows ahead of the copy are far below the bytes, so the first wait reads one more batch: the wide one.
    expect(wideBytes(50_000, 51_000, width)).toBeLessThan(bytes / 100);
    await waits(1, 1_000);
    expect(seen.rows).toBe(52_000);
    // That batch takes what the read holds ahead of the copy to about 250 MiB: past the bytes by the batch, and no more.
    const held = wideBytes(50_000, 52_000, width);
    expect(held).toBeGreaterThan(bytes);
    expect(held).toBeLessThanOrEqual(bytes + wideBytes(51_000, 52_000, width));
    expect(held).toBeLessThan(251 * 1024 * 1024);
    expect(vi.getTimerCount()).toBe(0);
    await waits(30, 1_000);
    expect(seen.rows).toBe(52_000);
    // The copy asks for the next window: the read takes it whole, the wide rows in it, in order.
    const next = await windows.take();
    expect(shape(next)).toEqual({ from: 50_000, size: 50_000, first: triple(50_000), next: triple(100_000) });
    expect(next.triples.slice(999, 1_002).map(([s]) => s)).toEqual(['urn:s50999', 'urn:s51000', 'urn:s51001']);
    expect(next.triples[1_000]![2]).toHaveLength(131_080);
    await windows.cancel();
  });

  it('runs out of room ahead under repeated pauses: a window taken every two minutes stops the read 290 s in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // With the defaults, the copy takes a window of 50,000 rows every 120 s; the keep-alive reads 1,000 rows a second.
    const { stream, seen } = fakeRead(1_000_000);
    const windows = new StreamWindows(stream, 50_000);
    await windows.take();
    await settle();
    let taken = 50_000;
    const read: number[] = [];
    for (let second = 1; second <= 400; second += 1) {
      await waits(1, 1_000);
      if (second % 120 === 0) {
        taken += (await windows.take()).triples.length;
        await settle();
      }
      read.push(seen.rows);
    }
    // Each take makes room for only 50,000 more rows: 50 s of reading. The last read before the third take is at 290 s,
    // with a window and 180,000 rows held; a store that closes a connection after 30 idle seconds closes it at 320 s,
    // before that take at 360 s. The copy then copies the four whole windows it holds, and reads the graph again (the
    // reopen test above).
    let last = 0;
    for (let second = 2; second < 360; second += 1) if (read[second - 1] !== read[second - 2]) last = second;
    expect(last).toBe(290);
    expect(read[last - 1]! - 150_000).toBe(230_000);
    expect(read.slice(last - 1, 359).every((rows) => rows === read[last - 1])).toBe(true);
    // After the take at 360 s, the read goes on again.
    expect(taken).toBe(200_000);
    expect(read[399]).toBeGreaterThan(read[358]!);
    await windows.cancel();
  });
});

/** How many characters wider each row's literal is: the same for every row, or as given for each. */
type Width = number | ((index: number) => number);

/** The filler of each row's literal: one string for each width, which the rows of that width share. */
function fillers(width: Width): (index: number) => string {
  const made = new Map<number, string>();
  return (index) => {
    const size = typeof width === 'number' ? width : width(index);
    let filler = made.get(size);
    if (filler === undefined) made.set(size, (filler = 'x'.repeat(size)));
    return filler;
  };
}

/** The heap the rows `from` up to `to` take, as the read estimates it: wide rows, by default, of 1,000 characters more. */
function wideBytes(from: number, to: number, width: Width = 1_000): number {
  const fillerOf = fillers(width);
  let bytes = 0;
  for (let i = from; i < to; i += 1) {
    const { s, p, o } = row(i, fillerOf(i));
    bytes += tripleHeapBytes([s, p, o]);
  }
  return bytes;
}

/** A store that holds the graph's one triple of each subject, and in `readGraph` the triples of each copy sent. */
function copyStore(readGraph: string) {
  const subjectsIn = (sparql: string) => [...new Set([...sparql.matchAll(/<urn:s(\d+)>/g)].map(([, i]) => Number(i)))].sort((a, b) => a - b);
  const held = new Set<number>();
  const sent: number[][] = [];
  const store = {
    async query(sparql: string): Promise<QueryResult> {
      const named = subjectsIn(sparql);
      const n = sparql.includes(`GRAPH <${readGraph}>`) ? named.filter((i) => held.has(i)).length : named.length;
      return { type: 'bindings', bindings: [{ n: `"${n}"` }] };
    },
  } as unknown as TripleStore;
  const send = async (update: string) => {
    const copied = subjectsIn(update);
    sent.push(copied);
    for (const i of copied) held.add(i);
  };
  return { store, send, held, sent };
}

/** A Blazegraph-like answer: SPARQL JSON, about 300 bytes a row, written in parts of 16 KB. */
function* sparqlJson(rows: number): Generator<string> {
  const filler = 'x'.repeat(150);
  let part = '{\n  "head" : {\n    "vars" : [ "s", "p", "o" ]\n  },\n  "results" : {\n    "bindings" : [ ';
  for (let i = 0; i < rows; i += 1) {
    part += `${i > 0 ? ', ' : ''}{\n      "s" : { "type" : "uri", "value" : "urn:s${i}" },\n`
      + '      "p" : { "type" : "uri", "value" : "http://schema.org/description" },\n'
      + `      "o" : { "type" : "literal", "value" : "${filler}" }\n    }`;
    if (part.length >= 16_384) {
      yield part;
      part = '';
    }
  }
  yield `${part} ]\n  }\n}\n`;
}

// The stand-in server and the client share an event loop. Count delivered
// timer turns, not wall time when CI suspends both of them. No catch-up ticks.
const STEP_MS = 50;
function afterIntervals(steps: number, done: () => void) {
  const timer = setInterval(() => {
    if (--steps > 0) return;
    clearInterval(timer);
    done();
  }, STEP_MS);
  return () => clearInterval(timer);
}

/**
 * A store that answers a SELECT with `rows` rows, written only as fast as the connection takes them, and closes the
 * connection once a write has waited `idleSteps` turns, as Jetty's idle timeout does in a stock Blazegraph.
 */
async function idleClosingStore(rows: number, idleSteps: number) {
  const answer = { completed: false, closedIdle: false };
  const server: Server = createServer((request, response) => {
    request.resume();
    if (request.url?.includes('cancelQuery')) {
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/sparql-results+json' });
    const closed = new Promise<void>((resolve) => response.on('close', resolve));
    void (async () => {
      for (const part of sparqlJson(rows)) {
        const written = new Promise<void>((resolve) => response.write(part, () => resolve()));
        const cancelIdle = afterIntervals(idleSteps, () => {
          answer.closedIdle = true;
          response.socket?.destroy();
        });
        await Promise.race([written, closed]);
        cancelIdle();
        if (response.destroyed) return;
      }
      response.end(() => { answer.completed = true; });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/bigdata/namespace/kb/sparql`,
    answer,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

describe('read-graph member stream keep-alive over HTTP', () => {
  const ROWS = 60_000;
  const IDLE_STEPS = 40;
  // Over twice as many opportunities for a keep-alive as an idle write gets.
  const WAIT_STEPS = 100;
  const admit = <T>(send: (admitted: AbortSignal) => Promise<T>) => send(new AbortController().signal);

  /** Take the first window, wait, then take the rest: the windows taken, and the failure that ended them, if one did. */
  async function copyWith(keepAlive: StreamKeepAlive) {
    const store = await idleClosingStore(ROWS, IDLE_STEPS);
    try {
      const windows = new StreamWindows(await openBlazegraphSelectStream({ url: store.url, sparql: 'SELECT ?s ?p ?o WHERE { ?s ?p ?o }', admit }), 2_000, keepAlive);
      const taken = [await windows.take()];
      await new Promise<void>(resolve => afterIntervals(WAIT_STEPS, resolve));
      let failure: unknown;
      try {
        while (taken.at(-1)!.next !== undefined) taken.push(await windows.take());
      } catch (error) {
        failure = error;
      }
      await windows.cancel();
      return { taken, failure, answer: { ...store.answer } };
    } finally {
      await store.close();
    }
  }

  it('keeps a read through a wait longer than the store lets a connection idle, which loses it without the keep-alive', async (ctx) => {
    // Without the keep-alive first: the store must close the read on this host, or the run with it would prove nothing.
    const without = await copyWith({ intervalMs: STEP_MS, rows: 0 });
    if (without.answer.completed && !without.answer.closedIdle && without.failure === undefined) {
      ctx.skip('the socket buffers on this host held the whole answer, so the store never waited and the idle close cannot be shown here');
    }
    expect(without.answer).toEqual({ completed: false, closedIdle: true });
    expect(without.failure).toMatchObject({ message: 'A streamed read broke off' });
    expect(without.taken.reduce((rows, window) => rows + window.triples.length, 0)).toBeLessThan(ROWS);

    // The same answer and the same wait with the keep-alive: the read reaches the answer's end.
    const { taken, failure, answer } = await copyWith({ intervalMs: STEP_MS, rows: 100_000 });
    expect(failure).toBeUndefined();
    expect(answer).toEqual({ completed: true, closedIdle: false });
    expect(taken.map(({ from }) => from)).toEqual(Array.from({ length: ROWS / 2_000 }, (_, i) => i * 2_000));
    expect(taken.flatMap(({ triples: rows }) => rows.map(([s]) => s))).toEqual(Array.from({ length: ROWS }, (_, i) => `urn:s${i}`));
  }, 60_000);
});
