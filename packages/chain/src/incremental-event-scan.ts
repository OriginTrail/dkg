// SPDX-License-Identifier: Apache-2.0

import { KeyedSerializer } from './keyed-mutex.js';
import { KeyedSingleFlight } from './keyed-ttl-single-flight-cache.js';

/**
 * An event-log scan that remembers what it read, per key.
 *
 * - The first read of a key covers its range, from the anchor (such as the
 *   contract's deployment block) to the head.
 * - Each later read covers only the blocks after the last block read, plus a
 *   tail that it reads again in case of a reorg.
 * - The scan keeps each event with its block. A page that is read again
 *   replaces the events it held before, so an event that a reorg removed
 *   drops out. An item stays listed while any event still kept names it.
 * - A head below the last block read (a reorg onto a shorter chain, or a
 *   backend that lags) drops the events above it, and those blocks are read
 *   again once the head passes them.
 * - A read that fails part-way keeps the pages it finished, and the next read
 *   goes on from there.
 * - Reads of one key that overlap share one scan (`KeyedSingleFlight`).
 * - With a file (`saved`), the progress outlives the process: the first read
 *   after a restart is a later read like any other, from the progress saved
 *   last. A key whose saved progress is not usable is read from its anchor.
 */

/** How far a key's scan has read: from `anchor` through `through`. */
export interface IncrementalEventScanProgress {
  readonly anchor: number;
  readonly through: number;
}

/** One event a page held: the item it names, and the block it is in. */
export interface ScannedEvent<T> {
  readonly item: T;
  readonly block: number;
}

/** What one read covers, and how it reads a page. */
export interface IncrementalEventScanPlan<T> {
  /** The first block that can hold the events. */
  readonly anchor: number;
  /** The newest block to read up to. */
  readonly head: number;
  /** Reads one page, both bounds inclusive, and returns every event found there. */
  readonly readPage: (fromBlock: number, toBlock: number) => Promise<Iterable<ScannedEvent<T>>>;
}

/** Where a scan keeps its progress between runs of the node: one text, replaced whole. */
export interface EventScanFile {
  /** Rejects before the first write. */
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

export interface IncrementalEventScanOptions<T> {
  /** Blocks per page. */
  readonly pageBlocks: number;
  /** Blocks before the last block read that a later read covers again. */
  readonly tailBlocks: number;
  /** Names an item, so one named by several events is listed once. */
  readonly idOf: (item: T) => string;
  /** The file to save the progress in, if any. The items must then be JSON values, and `isItem` tells one read back. */
  readonly saved?: { readonly file: EventScanFile; readonly isItem: (value: unknown) => value is T };
}

interface ScanEntry<T> {
  /** The anchor the kept progress was read from; -1 before the first read. */
  anchor: number;
  /** The last block read; below `anchor` before the first page. */
  through: number;
  /** The last block read when the progress was last saved; -1 before that. */
  savedThrough: number;
  /** Whether this is progress from the file that no read has held against the chain's head yet. */
  unchecked: boolean;
  /** Each event kept, by `${id}@${block}`. */
  readonly events: Map<string, ScannedEvent<T>>;
}

/** A key's progress as the file holds it. */
type SavedScan<T> = IncrementalEventScanProgress & { readonly events: ReadonlyArray<ScannedEvent<T>> };

const isBlock = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export class IncrementalEventScan<T> {
  readonly #entries = new Map<string, ScanEntry<T>>();
  readonly #flight = new KeyedSingleFlight<string>();
  readonly #writes = new KeyedSerializer();
  readonly #pageBlocks: number;
  readonly #tailBlocks: number;
  readonly #idOf: (item: T) => string;
  readonly #saved: IncrementalEventScanOptions<T>['saved'];
  #restored: Promise<void> | undefined;

  constructor(options: IncrementalEventScanOptions<T>) {
    if (!Number.isSafeInteger(options.pageBlocks) || options.pageBlocks < 1) {
      throw new RangeError(`pageBlocks must be a positive integer, got ${options.pageBlocks}`);
    }
    if (!Number.isSafeInteger(options.tailBlocks) || options.tailBlocks < 0) {
      throw new RangeError(`tailBlocks must be a non-negative integer, got ${options.tailBlocks}`);
    }
    this.#pageBlocks = options.pageBlocks;
    this.#tailBlocks = options.tailBlocks;
    this.#idOf = options.idOf;
    this.#saved = options.saved;
  }

  /**
   * The items named by the events from the anchor up to the head of this read.
   *
   * @param prepare - plans this read: its anchor, its head and its page reader. It gets the key's progress
   *   once a page has been read, so it can keep that anchor and only look up the head.
   */
  read(
    key: string,
    prepare: (progress: IncrementalEventScanProgress | undefined) => Promise<IncrementalEventScanPlan<T>>,
  ): Promise<T[]> {
    return this.#flight.run(key, key, () => this.#scan(key, prepare));
  }

  async #scan(
    key: string,
    prepare: (progress: IncrementalEventScanProgress | undefined) => Promise<IncrementalEventScanPlan<T>>,
  ): Promise<T[]> {
    await (this.#restored ??= this.#restore());
    let scan = this.#entries.get(key);
    if (!scan) {
      scan = { anchor: -1, through: -1, savedThrough: -1, unchecked: false, events: new Map() };
      this.#entries.set(key, scan);
    }
    const progress = scan.anchor >= 0 && scan.through >= scan.anchor ? { anchor: scan.anchor, through: scan.through } : undefined;
    const { anchor, head, readPage } = await prepare(progress);
    if (scan.unchecked && head < scan.through - this.#tailBlocks) {
      // The file claims blocks this chain does not have, by more than a reorg takes away: read from the start.
      this.#entries.delete(key);
      return this.#scan(key, prepare);
    }
    scan.unchecked = false;
    if (scan.anchor < 0 || anchor < scan.anchor) {
      // The first read, or an anchor below the one the kept progress started at: that progress
      // does not cover the blocks in between, so read again from the new anchor.
      scan.anchor = anchor;
      scan.through = anchor - 1;
      scan.events.clear();
    } else if (anchor > scan.anchor) {
      // A later anchor narrows the range. What was read from the earlier one stays valid; the
      // events before the new anchor are outside the range now.
      scan.anchor = anchor;
      for (const [eventKey, event] of scan.events) if (event.block < anchor) scan.events.delete(eventKey);
    }
    if (head < scan.through) {
      // The head is below the last block read: drop what was kept above it, and read those blocks
      // again once the head passes them.
      for (const [eventKey, event] of scan.events) if (event.block > head) scan.events.delete(eventKey);
      scan.through = Math.max(head, scan.anchor - 1);
    }
    const from = Math.max(anchor, scan.through + 1 - this.#tailBlocks);
    for (let lo = from; lo <= head; lo += this.#pageBlocks) {
      const hi = Math.min(lo + this.#pageBlocks - 1, head);
      const found = await readPage(lo, hi);
      // The page as read now replaces what it held before, so an event a reorg removed drops out.
      for (const [eventKey, event] of scan.events) if (event.block >= lo && event.block <= hi) scan.events.delete(eventKey);
      for (const { item, block } of found) {
        scan.events.set(`${this.#idOf(item)}@${block}`, { item, block });
      }
      if (hi > scan.through) scan.through = hi;
      await this.#save(scan);
    }
    const items = new Map<string, T>();
    for (const { item } of scan.events.values()) {
      const id = this.#idOf(item);
      if (!items.has(id)) items.set(id, item);
    }
    return [...items.values()];
  }

  async #restore(): Promise<void> {
    if (!this.#saved) return;
    try {
      const { file, isItem } = this.#saved;
      for (const [key, value] of Object.entries(JSON.parse(await file.read()) as Record<string, unknown>)) {
        const scan = this.#entryOf(value, isItem);
        if (scan) this.#entries.set(key, scan);
      }
    } catch {
      // A file that cannot be read costs a scan from the start, and nothing else.
    }
  }

  /** A key's progress from what the file holds for it, or `undefined` if any of it is not what `#save` writes. */
  #entryOf(value: unknown, isItem: (value: unknown) => value is T): ScanEntry<T> | undefined {
    const { anchor, through, events } = (value ?? {}) as Partial<Record<keyof SavedScan<T>, unknown>>;
    if (!isBlock(anchor) || !isBlock(through) || through < anchor || !Array.isArray(events)) return undefined;
    const kept = new Map<string, ScannedEvent<T>>();
    for (const event of events as unknown[]) {
      const { item, block } = (event ?? {}) as Partial<Record<keyof ScannedEvent<T>, unknown>>;
      if (!isBlock(block) || block < anchor || block > through || !isItem(item)) return undefined;
      kept.set(`${this.#idOf(item)}@${block}`, { item, block });
    }
    return { anchor, through, savedThrough: through, unchecked: true, events: kept };
  }

  /** Once per page of progress: at the head a read moves on by a few blocks, which a restart soon reads again. */
  async #save(scan: ScanEntry<T>): Promise<void> {
    if (!this.#saved || scan.through < scan.savedThrough + this.#pageBlocks) return;
    const { file } = this.#saved;
    const read = [...this.#entries].filter(([, { anchor, through }]) => anchor >= 0 && through >= anchor);
    const text = JSON.stringify(Object.fromEntries(read.map(([key, { anchor, through, events }]) =>
      [key, { anchor, through, events: [...events.values()] } satisfies SavedScan<T>])));
    // One write after the other, so that an older state never replaces a newer one. A disk that takes no writes must
    // not fail the read; the next read tries again.
    await this.#writes.run('file', () => file.write(text)).then(() => { scan.savedThrough = scan.through; }, () => undefined);
  }
}
