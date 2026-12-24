/**
 * Unit tests for IncrementalEventScan:
 * - a repeat read covers only the blocks since the last one, plus a reorg tail;
 * - a page read again replaces the events it held, so a reorged-away event drops out;
 * - a head that moves back drops the events above it and reads those blocks again later;
 * - reads that overlap share one scan;
 * - a scan that fails part-way keeps the pages it finished;
 * - a change of anchor neither drops nor misses events;
 * - with a file, a scan goes on after a restart instead of starting over, and
 *   what the file holds is checked first.
 */
import { describe, expect, it } from 'vitest';
import {
  IncrementalEventScan,
  type EventScanFile,
  type IncrementalEventScanProgress,
  type ScannedEvent,
} from '../src/incremental-event-scan.js';

type Page = [number, number];
type Range = { anchor: number; head: number };
type ReadPage = (lo: number, hi: number) => Promise<ScannedEvent<string>[]>;

/** A fake chain: `events` maps a block to the ids logged there; edit it to simulate new blocks or a reorg. */
function chainOf(events: Record<number, string[]>) {
  const pages: Page[] = [];
  const readPage: ReadPage = async (lo, hi) => {
    pages.push([lo, hi]);
    const found: ScannedEvent<string>[] = [];
    for (const [block, ids] of Object.entries(events)) {
      if (Number(block) >= lo && Number(block) <= hi) for (const item of ids) found.push({ item, block: Number(block) });
    }
    return found;
  };
  return { pages, readPage };
}

const id = (item: string): string => item;
const isItem = (value: unknown): value is string => typeof value === 'string';
const sorted = (items: string[]): string[] => [...items].sort();

/** A scan of string items, kept in `file` when there is one. */
const scanOf = (pageBlocks: number, tailBlocks: number, file?: EventScanFile) => new IncrementalEventScan<string>({
  pageBlocks, tailBlocks, idOf: id, ...(file ? { saved: { file, isItem } } : {}),
});

/** One read: its range from `range`, its pages from `readPage`. */
function read(
  scan: IncrementalEventScan<string>,
  key: string,
  range: (progress: IncrementalEventScanProgress | undefined) => Promise<Range>,
  readPage: ReadPage,
): Promise<string[]> {
  return scan.read(key, async (progress) => ({ ...(await range(progress)), readPage }));
}

describe('IncrementalEventScan', () => {
  it('reads the whole range once, then only the blocks since the last read and the reorg tail', async () => {
    const scan = scanOf(100, 10);
    const chain = chainOf({ 105: ['a'], 230: ['b'] });
    let head = 250;
    const range = async () => ({ anchor: 100, head });

    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['a', 'b']);
    expect(chain.pages).toEqual([[100, 199], [200, 250]]);

    chain.pages.length = 0;
    head = 300;
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['a', 'b']);
    // From the last block read (250), less the 10-block tail.
    expect(chain.pages).toEqual([[241, 300]]);

    chain.pages.length = 0;
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['a', 'b']);
    expect(chain.pages).toEqual([[291, 300]]);
  });

  it('finds an item logged in a later block', async () => {
    const scan = scanOf(100, 0);
    const events: Record<number, string[]> = { 120: ['a'] };
    const chain = chainOf(events);
    let head = 150;
    const range = async () => ({ anchor: 100, head });
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
    events[160] = ['b'];
    head = 170;
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['a', 'b']);
  });

  it('drops an item whose only event a reorg removed from the tail, and keeps one an earlier event still names', async () => {
    const scan = scanOf(100, 50);
    // Block 100 is outside the 50-block tail of a read through 150, so it is not read again.
    const events: Record<number, string[]> = { 100: ['early'], 149: ['early', 'orphan'] };
    const chain = chainOf(events);
    const range = async () => ({ anchor: 100, head: 150 });
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['early', 'orphan']);

    // A reorg replaces block 149 with one that holds neither event.
    delete events[149];
    chain.pages.length = 0;
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['early']);
    expect(chain.pages).toEqual([[101, 150]]);
  });

  it('drops the events above a head that moved back, and reads those blocks again once the head passes them', async () => {
    const scan = scanOf(100, 50);
    const events: Record<number, string[]> = { 100: ['early'], 149: ['orphan'] };
    const chain = chainOf(events);
    let head = 150;
    const range = async () => ({ anchor: 100, head });
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['early', 'orphan']);

    // A reorg onto a shorter chain without the event at 149: the head is now 145.
    delete events[149];
    head = 145;
    chain.pages.length = 0;
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['early']);
    // From the new head less the tail: the blocks up to it are read again, and nothing above it.
    expect(chain.pages).toEqual([[100, 145]]);

    // The new chain grows past the old head, with an event of its own at 155.
    events[155] = ['b'];
    head = 160;
    chain.pages.length = 0;
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['b', 'early']);
    expect(chain.pages).toEqual([[100, 160]]);
  });

  it('keeps an item named by an event read twice once', async () => {
    const scan = scanOf(100, 50);
    const chain = chainOf({ 140: ['a'] });
    const range = async () => ({ anchor: 100, head: 150 });
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
    // The tail read covers block 140 again.
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
  });

  it('shares one scan between reads that overlap', async () => {
    const scan = scanOf(100, 0);
    const chain = chainOf({ 110: ['a'] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let prepared = 0;
    const range = async () => { prepared += 1; await gate; return { anchor: 100, head: 299 }; };
    const first = read(scan, 'k', range, chain.readPage);
    const second = read(scan, 'k', range, chain.readPage);
    release();
    expect(await first).toEqual(['a']);
    expect(await second).toEqual(['a']);
    // One plan, and each page read once.
    expect(prepared).toBe(1);
    expect(chain.pages).toEqual([[100, 199], [200, 299]]);
  });

  it('keeps the pages a failed read finished, and goes on from there', async () => {
    const scan = scanOf(100, 0);
    const chain = chainOf({ 150: ['a'], 250: ['b'] });
    let failAt: number | undefined = 200;
    const readPage: ReadPage = async (lo, hi) => {
      if (lo === failAt) throw new Error('rate limited');
      return chain.readPage(lo, hi);
    };
    const range = async () => ({ anchor: 100, head: 299 });
    await expect(read(scan, 'k', range, readPage)).rejects.toThrow('rate limited');
    expect(chain.pages).toEqual([[100, 199]]);

    failAt = undefined;
    chain.pages.length = 0;
    expect(sorted(await read(scan, 'k', range, readPage))).toEqual(['a', 'b']);
    expect(chain.pages).toEqual([[200, 299]]);
  });

  it('starts a new read after a failure instead of sharing the failed one', async () => {
    const scan = scanOf(100, 0);
    let fail = true;
    const range = async () => {
      if (fail) throw new Error('no backend');
      return { anchor: 100, head: 120 };
    };
    const readPage: ReadPage = async () => [{ item: 'a', block: 110 }];
    await expect(read(scan, 'k', range, readPage)).rejects.toThrow('no backend');
    fail = false;
    expect(await read(scan, 'k', range, readPage)).toEqual(['a']);
  });

  it('reads again from a lower anchor, and keeps its progress for a higher one', async () => {
    const scan = scanOf(100, 0);
    const chain = chainOf({ 50: ['early'], 150: ['a'] });
    let anchor = 100;
    const range = async () => ({ anchor, head: 199 });
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);

    // An anchor below the one the progress started at: the blocks in between were never read.
    anchor = 0;
    chain.pages.length = 0;
    expect(sorted(await read(scan, 'k', range, chain.readPage))).toEqual(['a', 'early']);
    expect(chain.pages).toEqual([[0, 99], [100, 199]]);

    // A higher anchor only narrows the range: nothing is read again, and events before it fall outside.
    anchor = 120;
    chain.pages.length = 0;
    expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
    expect(chain.pages).toEqual([]);
  });

  it('gives the plan the progress once a page is read, and none before', async () => {
    const scan = scanOf(100, 0);
    const seen: Array<IncrementalEventScanProgress | undefined> = [];
    let failFirstPage = true;
    const range = async (progress: IncrementalEventScanProgress | undefined) => { seen.push(progress); return { anchor: 100, head: 150 }; };
    const readPage: ReadPage = async () => {
      if (failFirstPage) { failFirstPage = false; throw new Error('rate limited'); }
      return [];
    };
    await expect(read(scan, 'k', range, readPage)).rejects.toThrow('rate limited');
    await read(scan, 'k', range, readPage);
    await read(scan, 'k', range, readPage);
    // Nothing was read before the first failure, so the second read gets no progress either.
    expect(seen).toEqual([undefined, undefined, { anchor: 100, through: 150 }]);
  });

  it('keeps separate progress per key', async () => {
    const scan = scanOf(100, 0);
    const chain = chainOf({ 110: ['a'] });
    const range = async () => ({ anchor: 100, head: 150 });
    await read(scan, 'one', range, chain.readPage);
    chain.pages.length = 0;
    await read(scan, 'two', range, chain.readPage);
    expect(chain.pages).toEqual([[100, 150]]);
  });

  describe('with a file', () => {
    /** A file held in memory, as each run of the node finds it. */
    function fileWith(text?: string) {
      const file = {
        text,
        writes: 0,
        read: async () => {
          if (file.text === undefined) throw new Error('no such file');
          return file.text;
        },
        write: async (next: string) => {
          file.writes += 1;
          file.text = next;
        },
      };
      return file;
    }
    /** The scan of one run of the node, whose tail is a page. */
    const scanIn = (file: EventScanFile) => scanOf(100, 100, file);

    it('goes on after a restart as a later read does: from the last block saved, less the tail', async () => {
      const file = fileWith();
      const chain = chainOf({ 105: ['a'], 230: ['b'], 460: ['c'] });
      expect(sorted(await read(scanIn(file), 'k', async () => ({ anchor: 100, head: 399 }), chain.readPage))).toEqual(['a', 'b']);
      expect(chain.pages).toEqual([[100, 199], [200, 299], [300, 399]]);

      chain.pages.length = 0;
      const seen: Array<IncrementalEventScanProgress | undefined> = [];
      const range = async (progress: IncrementalEventScanProgress | undefined) => { seen.push(progress); return { anchor: 100, head: 470 }; };
      expect(sorted(await read(scanIn(file), 'k', range, chain.readPage))).toEqual(['a', 'b', 'c']);
      expect(seen).toEqual([{ anchor: 100, through: 399 }]);
      expect(chain.pages).toEqual([[300, 399], [400, 470]]);
    });

    it('goes on after a restart in the middle of a first scan', async () => {
      const file = fileWith();
      const chain = chainOf({ 105: ['a'], 450: ['b'] });
      const range = async () => ({ anchor: 100, head: 499 });
      const failing: ReadPage = async (lo, hi) => {
        if (lo === 400) throw new Error('rate limited');
        return chain.readPage(lo, hi);
      };
      await expect(read(scanIn(file), 'k', range, failing)).rejects.toThrow('rate limited');

      chain.pages.length = 0;
      expect(sorted(await read(scanIn(file), 'k', range, chain.readPage))).toEqual(['a', 'b']);
      expect(chain.pages).toEqual([[300, 399], [400, 499]]);
    });

    it('saves once per page of progress, and not on each read at the head', async () => {
      const file = fileWith();
      const chain = chainOf({ 105: ['a'] });
      const scan = scanIn(file);
      let head = 299;
      const range = async () => ({ anchor: 100, head });
      await read(scan, 'k', range, chain.readPage);
      expect(file.writes).toBe(2);
      for (head = 310; head < 399; head += 10) await read(scan, 'k', range, chain.readPage);
      expect(file.writes).toBe(2);
      head = 399;
      await read(scan, 'k', range, chain.readPage);
      expect(file.writes).toBe(3);
    });

    it('keeps the progress of two keys whose reads overlap, though the first write takes longer', async () => {
      const file = fileWith();
      const { write } = file;
      const waiting: Array<() => void> = [];
      let started = 0;
      // The first write is held back; every later one is done at once.
      file.write = async (text) => {
        started += 1;
        if (started === 1) await new Promise<void>((resolve) => { waiting.push(resolve); });
        await write(text);
      };
      const chain = chainOf({ 105: ['a'] });
      const range = async () => ({ anchor: 100, head: 199 });
      const scan = scanIn(file);
      const one = read(scan, 'one', range, chain.readPage);
      await expect.poll(() => started).toBe(1);
      const two = read(scan, 'two', range, chain.readPage);
      // Time for the second write to overtake the first, if nothing holds it.
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      waiting[0]!();
      expect(await Promise.all([one, two])).toEqual([['a'], ['a']]);

      const seen: Array<IncrementalEventScanProgress | undefined> = [];
      const again = async (progress: IncrementalEventScanProgress | undefined) => { seen.push(progress); return { anchor: 100, head: 199 }; };
      const next = scanIn(file);
      expect(await read(next, 'one', again, chain.readPage)).toEqual(['a']);
      expect(await read(next, 'two', again, chain.readPage)).toEqual(['a']);
      expect(seen).toEqual([{ anchor: 100, through: 199 }, { anchor: 100, through: 199 }]);
    });

    it('costs only another read from the anchor when two nodes share the file and one replaces what the other saved', async () => {
      const file = fileWith();
      const chain = chainOf({ 105: ['a'], 250: ['b'] });
      const range = async () => ({ anchor: 100, head: 299 });
      // Both started before either saved, so neither knows the other's key.
      const [one, two] = [scanIn(file), scanIn(file)];
      await read(two, 'warm-up', async () => ({ anchor: 100, head: 90 }), chain.readPage);
      await read(one, 'one', range, chain.readPage);
      await read(two, 'two', range, chain.readPage);

      const next = scanIn(file);
      chain.pages.length = 0;
      expect(sorted(await read(next, 'two', range, chain.readPage))).toEqual(['a', 'b']);
      expect(chain.pages).toEqual([[200, 299]]);
      chain.pages.length = 0;
      expect(sorted(await read(next, 'one', range, chain.readPage))).toEqual(['a', 'b']);
      expect(chain.pages).toEqual([[100, 199], [200, 299]]);
    });

    it.each([['nothing', undefined], ['a torn text', '{"k":{"anchor":100,'], ['no keys', 'null'], ['a list', '[1]']])(
      'starts from the anchor when the file holds %s',
      async (_what, text) => {
        const chain = chainOf({ 105: ['a'] });
        expect(await read(scanIn(fileWith(text)), 'k', async () => ({ anchor: 100, head: 199 }), chain.readPage)).toEqual(['a']);
        expect(chain.pages).toEqual([[100, 199]]);
      },
    );

    it.each([
      ['null', 'null'],
      ['no events', '{"anchor":100,"through":299}'],
      ['events that are no list', '{"anchor":100,"through":299,"events":{}}'],
      ['no last block', '{"anchor":100,"events":[]}'],
      ['no anchor', '{"through":299,"events":[]}'],
      ['a last block that is no number', '{"anchor":100,"through":"299","events":[]}'],
      ['a last block that is no whole number', '{"anchor":100,"through":299.5,"events":[]}'],
      ['a last block too large to count with', '{"anchor":100,"through":1e300,"events":[]}'],
      ['a last block far above the head', '{"anchor":100,"through":9000000000,"events":[]}'],
      ['an anchor and a last block far above the head', '{"anchor":8000000000,"through":9000000000,"events":[]}'],
      ['an anchor below zero', '{"anchor":-1,"through":350,"events":[]}'],
      ['an anchor above the last block', '{"anchor":450,"through":440,"events":[]}'],
      ['an event that is null', '{"anchor":100,"through":299,"events":[null]}'],
      ['an event without a block', '{"anchor":100,"through":299,"events":[{"item":"x"}]}'],
      ['an event before the anchor', '{"anchor":100,"through":299,"events":[{"item":"x","block":99}]}'],
      ['an event after the last block', '{"anchor":100,"through":299,"events":[{"item":"x","block":300}]}'],
      ['an item that is none', '{"anchor":100,"through":299,"events":[{"item":7,"block":150}]}'],
    ])('reads a key again from the anchor when the file holds %s for it, and goes on with the other keys', async (_what, bad) => {
      const file = fileWith(`{"k":${bad},"good":{"anchor":100,"through":299,"events":[{"item":"a","block":105}]}}`);
      const chain = chainOf({ 105: ['a'] });
      const range = async (progress: IncrementalEventScanProgress | undefined) => ({ anchor: progress?.anchor ?? 100, head: 399 });
      const scan = scanIn(file);
      expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
      expect(chain.pages).toEqual([[100, 199], [200, 299], [300, 399]]);

      // What replaced it in the file is good.
      chain.pages.length = 0;
      expect(await read(scanIn(file), 'k', range, chain.readPage)).toEqual(['a']);
      expect(chain.pages).toEqual([[300, 399]]);

      chain.pages.length = 0;
      expect(await read(scan, 'good', range, chain.readPage)).toEqual(['a']);
      expect(chain.pages).toEqual([[200, 299], [300, 399]]);
    });

    it('goes on from the file when the head is behind it by less than the tail', async () => {
      const file = fileWith('{"k":{"anchor":100,"through":399,"events":[{"item":"a","block":105},{"item":"b","block":390}]}}');
      const chain = chainOf({ 105: ['a'] });
      const scan = scanIn(file);
      let head = 350;
      const range = async () => ({ anchor: 100, head });
      expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
      expect(chain.pages).toEqual([[251, 350]]);

      // The file is on this chain, so a backend that lags further later on does not undo it.
      head = 240;
      chain.pages.length = 0;
      expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
      expect(chain.pages).toEqual([[141, 240]]);
    });

    it('answers all the same when the file cannot be written, and tries again with the next read', async () => {
      const file = fileWith();
      const { write } = file;
      file.write = async () => { throw new Error('disk full'); };
      const chain = chainOf({ 105: ['a'] });
      const scan = scanIn(file);
      const range = async () => ({ anchor: 100, head: 299 });
      expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
      expect(file.text).toBeUndefined();

      file.write = write;
      expect(await read(scan, 'k', range, chain.readPage)).toEqual(['a']);
      expect(JSON.parse(file.text!)).toEqual({ k: { anchor: 100, through: 299, events: [{ item: 'a', block: 105 }] } });
    });
  });

  it('refuses a page size or tail that is not a whole number of blocks', () => {
    expect(() => scanOf(0, 0)).toThrow(RangeError);
    expect(() => scanOf(10, -1)).toThrow(RangeError);
    expect(() => scanOf(1.5, 0)).toThrow(RangeError);
  });
});
