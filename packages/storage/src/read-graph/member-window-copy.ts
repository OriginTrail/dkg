// SPDX-License-Identifier: Apache-2.0

/**
 * The copy of one member graph that holds more triples than one copy may move
 * (`triplesPerCopy`): in windows of at most that many triples, one lock hold
 * each. A window is copied by keys that name its triples
 * ({@link planMemberWindow}), and each copy is counted before it is sent: no
 * copy names more triples than the budget. A copy joins against the graph as
 * it is when it runs, so it moves only triples the graph still holds, and
 * between two holds the layer maintains writes to the graph. Only the count
 * that ends a copy from a streamed read can do without a hold.
 *
 * How a copy finds its windows depends on the store
 * (`ReadGraphAdapterCapabilities.memberPages`). Where the store reads an
 * unchanged graph in one order on every request, a window is a page in that
 * order, read in its hold ({@link MemberWindowCopy}). Where it keeps no
 * position in a graph, as Blazegraph, the windows are taken in turn from one
 * read of the whole graph, streamed ({@link MemberStreamCopy}).
 *
 * One limit stays: a key that blank nodes keep together cannot be cut, so a
 * graph in which more than the budget of triples with a blank-node subject
 * share a predicate, or more than the budget with a blank-node object share a
 * subject and predicate, fails its build, every time, naming the graph.
 * Queries of the read graph's scope that ask for merged semantics are then
 * answered "not ready"; per-asset queries, the default, read the members.
 * Only a working-memory assertion written as it is holds blank nodes:
 * publishing, sharing and importing a file skolemize them. It takes one such
 * assertion over the budget, as many nested objects without an `@id` under one
 * parent would make it.
 */

import { noteStoreRequestFailure, storeRequestFailureOf } from '../store-request-failure.js';
import type { QueryOptions, QueryResult, TripleStore } from '../triple-store.js';
import type { ReadGraphStreamingAdapter, SelectRowStream } from './adapter-contract.js';
import type { ReadGraphBuildTrace } from './build-trace.js';
import { ReadGraphJobError } from './lifecycle.js';
import { copyKeyCount, copyKeyParts, planMemberWindow, spreadKeysNotDone, type MemberTriple } from './member-windows.js';
import {
  readGraphCopyKeyed,
  readGraphHeldTripleCount,
  readGraphKeyedTriplesHeld,
  readGraphKeyedTriplesWithin,
  readGraphMemberPageQuery,
  readGraphMemberStreamQuery,
  type ReadGraphCopyKeys,
  type ReadGraphFence,
} from './statements.js';

/**
 * Starts of a copy of one graph in windows: by pages, after which it copies
 * the rest of the graph in one lock hold; from a stream, after which the job
 * fails.
 */
export const WINDOWED_STARTS = 2;
/** The most keys one copy of a window names, so no operation's text grows with the window. */
const KEYS_PER_COPY = 5_000;
/** Rows a streamed read hands over at a time. */
const STREAM_BATCH = 1_000;
/** Times a streamed read may break off in a row, with no copy sent between, before the job fails. */
const STREAM_BREAKS = 3;
/**
 * While the copy works on a window or waits for its lock, how often its streamed read takes one more batch: a stock
 * Blazegraph closes a connection whose answer waits unread for 30 s. The rate is set so the connection stays alive also
 * on hosts with large TCP send buffers, of 16 MB, where the store writes again only once a good part of the buffer has
 * been read.
 */
const STREAM_KEEP_ALIVE_MS = 1_000;
/**
 * The most rows a streamed read takes ahead of the copy beyond a window: three minutes of those batches, about 75 MB at
 * about 410 bytes of heap a row. Past it the read waits for the copy.
 */
const STREAM_KEEP_ALIVE_ROWS = 180_000;
/**
 * The most heap the rows a streamed read holds may take while it reads ahead of the copy, as {@link tripleHeapBytes}
 * estimates it: the next window it reads before the copy asks, and the keep-alive's batches. Past it the read waits for
 * the copy, which still reads the window it asks for whole. A batch is counted in rows, so the batch that reaches it can
 * take the read past it by up to {@link STREAM_BATCH} rows of any width: no further. Rows of a few hundred characters
 * reach {@link STREAM_KEEP_ALIVE_ROWS} first; wider rows reach this, so the read waits sooner.
 */
const STREAM_AHEAD_BYTES = 128 * 1024 * 1024;
/** The heap a triple the read holds takes besides its characters: the array, and the headers of its three strings. */
const TRIPLE_HEAP_OVERHEAD = 200;

/** What a copy in windows works with: the job's store and read graph, and how it sends a copy. */
export interface MemberWindowCopyContext {
  readonly store: TripleStore;
  readonly options: QueryOptions;
  readonly readGraph: string;
  readonly fence: ReadGraphFence;
  /** The most triples one copy names. */
  readonly budget: number;
  /** Send one copy, as the job sends each of its batches. */
  readonly send: (update: string) => Promise<void>;
  /** Where the job is: each window, and the triples each copy names (`./build-trace.ts`). */
  readonly trace: ReadGraphBuildTrace;
}

/** Keys of one copy and the number of triples they name, counted up to the budget and one more. */
interface CountedKeys {
  readonly keys: ReadGraphCopyKeys;
  readonly named: number;
}

/**
 * The copy of windows by keys that both ways of finding them share: the keys
 * of a window in parts within the budget, each counted before it is sent, and
 * the wider keys, which name triples beyond one window, sent once.
 */
abstract class WindowKeysCopy {
  /** The last triple the window before copied. */
  protected previous: MemberTriple | undefined;
  protected readonly done = new Set<string>();
  /** Whether the copy reads the graph again: then it leaves out each part whose triples the read graph holds. */
  protected again = false;

  /**
   * `current`: whether a window's triples are read in the hold that copies
   * them, so that each is still in the graph when its copy runs.
   */
  constructor(protected readonly context: MemberWindowCopyContext, readonly graph: string, private readonly current: boolean) {}

  /**
   * Copy the triples of one window, `next` the one after it, and remember the last. Returns the copies sent. A copy
   * that fails leaves the copy where the window began, so the window can go again whole: the wider keys it planned
   * are not done.
   */
  protected async copy(triples: readonly MemberTriple[], last: MemberTriple, next: MemberTriple | undefined): Promise<number> {
    const { fence, readGraph } = this.context;
    const done = this.done.size;
    let sent = 0;
    try {
      for (const { keys, named } of await this.parts(triples, next)) {
        this.context.trace.more({ triples: named });
        if (this.again && await this.count(readGraphKeyedTriplesHeld(readGraph, this.graph, keys, named)) >= named) continue;
        await this.context.send(readGraphCopyKeyed(readGraph, fence, this.graph, keys));
        sent += 1;
      }
    } catch (error) {
      forgetAfter(this.done, done);
      throw error;
    }
    this.previous = last;
    return sent;
  }

  /**
   * The keys of a window in parts that each name at most the budget: whole
   * subjects and predicates where they name no more than the window's size in
   * all, else each triple by itself; the wider keys once per copy of the graph.
   */
  private async parts(triples: readonly MemberTriple[], next: MemberTriple | undefined): Promise<CountedKeys[]> {
    let keys = planMemberWindow(triples, this.previous, next);
    let exact = await this.counted(keys.exact, this.context.budget);
    if (exact === undefined) {
      keys = planMemberWindow(triples, this.previous, next, { byTriple: true });
      exact = await this.counted(keys.exact);
    }
    const spread = await this.counted(spreadKeysNotDone(keys.spread, this.done));
    return [...await this.fitted(spread ?? []), ...await this.fitted(exact ?? [])];
  }

  /**
   * `keys` in parts of at most {@link KEYS_PER_COPY} keys, one kind to a part,
   * each with the triples it names. With `total`: `undefined` once the parts
   * name more than that many in all, each then counted exactly.
   */
  private async counted(keys: ReadGraphCopyKeys, total = Number.POSITIVE_INFINITY): Promise<CountedKeys[] | undefined> {
    const parts: CountedKeys[] = [];
    let named = 0;
    for (const part of copyKeyParts(keys, KEYS_PER_COPY)) {
      const count = await this.named(part, Math.min(this.context.budget, total - named) + 1);
      named += count;
      if (named > total) return undefined;
      parts.push({ keys: part, named: count });
    }
    return parts;
  }

  /**
   * The parts cut in halves until each names at most the budget, those that
   * name nothing left out. A key that alone names more ends the job: blank
   * nodes keep those triples under it, and no copy within the budget can name
   * them apart. So does a part of single triples, read in the same hold, that
   * names fewer than its keys: the copy would leave some out. It may name
   * more, where a store holds a plain literal and the same typed `xsd:string`
   * as two terms that read alike. Triples read before the hold may be gone.
   */
  private async fitted(parts: readonly CountedKeys[]): Promise<CountedKeys[]> {
    const { budget, readGraph } = this.context;
    const fit: CountedKeys[] = [];
    const visit = async ({ keys, named }: CountedKeys): Promise<void> => {
      if (named <= budget) {
        const single = (keys.triples?.length ?? 0) + (keys.literals?.length ?? 0);
        if (this.current && named < single) {
          throw new ReadGraphJobError(`A copy of ${this.graph}, a member of ${readGraph}, found ${named} of ${single} triples it read`);
        }
        if (named > 0) fit.push({ keys, named });
        return;
      }
      const size = copyKeyCount(keys);
      if (size === 1) {
        throw new ReadGraphJobError(`${this.graph}, a member of ${readGraph}, holds more than ${budget} triples that blank nodes keep under one key, which no copy within the budget can name apart`);
      }
      for (const half of copyKeyParts(keys, Math.ceil(size / 2))) await visit({ keys: half, named: await this.named(half, budget + 1) });
    };
    for (const part of parts) await visit(part);
    return fit;
  }

  /** The triples of the graph that `keys` name, counted up to `bound`. */
  private async named(keys: ReadGraphCopyKeys, bound: number): Promise<number> {
    return this.count(readGraphKeyedTriplesWithin(this.graph, keys, bound));
  }

  private async count(sparql: string): Promise<number> {
    return countOf(await this.context.store.query(sparql, this.context.options));
  }
}

/**
 * A copy in windows by pages, for a store that reads an unchanged graph in one
 * order on every request (`memberPages: 'offset'`): where it is, its next
 * position and the last triple it copied. Each {@link advance} runs in one
 * lock hold of the read graph.
 *
 * Between two holds the layer maintains writes to the graph, and one that
 * removes triples before the next window moves triples the copy has not
 * reached behind its start. So a hold first reads the triple just before its
 * window, which has to be the last one the window before copied: then every
 * triple after it is still ahead, and each one before it was copied or
 * written through the layer since. When it is not, the copy starts the graph
 * over, and after {@link WINDOWED_STARTS} starts copies the rest of it in one
 * hold, still a window at a time.
 */
export class MemberWindowCopy extends WindowKeysCopy {
  private position = 0;
  private starts = 1;

  constructor(context: MemberWindowCopyContext, graph: string) {
    super(context, graph, true);
  }

  /**
   * Under the lock: copy the next window, or every window left once the copy
   * has started over more than {@link WINDOWED_STARTS} times, while `inService`
   * holds. Returns whether the graph is copied to its end.
   */
  async advance(inService: () => boolean): Promise<boolean> {
    const pages = new MemberPages(this.context, this.graph);
    this.place();
    if (this.position > 0 && !sameTriple((await pages.read(this.position - 1, 1))[0], this.previous)) {
      this.starts += 1;
      this.position = 0;
      this.previous = undefined;
    }
    for (;;) {
      if (await this.window(pages)) return true;
      if (this.starts <= WINDOWED_STARTS || !inService()) return false;
    }
  }

  /** Copy the window at the position and move past it. Returns whether it was the graph's last. */
  private async window(pages: MemberPages): Promise<boolean> {
    this.place();
    const triples = await pages.read(this.position, this.context.budget);
    if (triples.length === 0) return true;
    // The window's last triple and the one after it, each read alone: a read of more may come back in another order.
    const [last] = await pages.read(this.position + triples.length - 1, 1);
    const [next] = await pages.read(this.position + triples.length, 1);
    if (last === undefined) throw new Error(`A read-graph copy of ${this.graph} lost the end of its window`);
    await this.copy(triples, last, next);
    this.position += triples.length;
    return next === undefined;
  }

  /** The job is at the window at the position. */
  private place(): void {
    this.context.trace.at('member window', { graph: this.graph, window: { number: Math.floor(this.position / this.context.budget) + 1, from: this.position } });
  }
}

/**
 * A copy in windows taken from one streamed read of the graph, for a store
 * that keeps no position in a graph (`memberPages: 'stream'`). Blazegraph's
 * `OFFSET` pages take other triples from one request to the next, and its
 * positional read keeps where a graph starts in a cache that a write to a
 * graph before it makes stale: windows read there by position can leave
 * triples out.
 *
 * The read begins in the copy's first lock hold and reads the graph as it was
 * then; each {@link advance}, in a hold of its own, copies the next window of
 * its rows. A triple written to the graph later, the layer writes to the read
 * graph as well; one removed before its window is copied, the copy, which
 * joins against the graph, leaves out. So when the read ends, the read graph
 * holds every triple of the graph, and {@link MemberStreamCopy.countHeld}
 * counts that it does, with a join: an anti-join that looked for the triples
 * missing would hold the whole graph in the store's memory. Where the count
 * falls short, the copy starts over, and after {@link WINDOWED_STARTS} starts
 * the job fails, naming the graph.
 *
 * The count of a large graph can take minutes, so where the adapter has a read
 * for it (`ReadGraphStreamingAdapter.longSelect`) it holds no lock, which every
 * write to a member of the read graph waits for, and none of the store's slots.
 * It needs no lock: such a read answers from one state of the store, and the
 * layer sends a write to the graph and its read-graph operations as one change,
 * so the read graph holds the whole graph in every state after the last
 * window's copy.
 *
 * The store sends the rows only as fast as the read takes them, and closes a
 * read whose answer waits unread too long: Blazegraph after 30 s. So while the
 * copy works on a window, or waits for the lock between two, the read goes on
 * taking a batch of rows every {@link STREAM_KEEP_ALIVE_MS}, which reads the
 * answer on so the store sends again, until it holds
 * {@link STREAM_KEEP_ALIVE_ROWS} rows beyond a window, or rows of
 * {@link STREAM_AHEAD_BYTES} of heap ({@link StreamWindows}). A copy that
 * waits longer than those reads last, at most about three minutes and less
 * for wide rows or once earlier waits have filled that room, can still lose
 * its read. The copy then copies the windows the read took whole before it
 * broke off, reads the graph again, and leaves out
 * each part of a window whose triples the read graph holds already, until it
 * reaches triples it has not copied. After {@link STREAM_BREAKS} breaks with
 * no copy sent between, the job fails.
 */
export class MemberStreamCopy extends WindowKeysCopy {
  private windows: StreamWindows | undefined;
  /** A window taken from the read whose copy failed: the next advance copies it again before it takes another. */
  private failed: StreamWindow | undefined;
  private breaks = 0;

  /** `starts` is how many reads of the graph reached its end before: one, for a copy an earlier job left only the count of. */
  constructor(context: MemberWindowCopyContext, graph: string, private readonly reads: ReadGraphStreamingAdapter, private starts = 0) {
    super(context, graph, false);
  }

  /** Under the lock: copy the next window, or again the one whose copy failed. Returns whether the read reached the graph's end. */
  async advance(): Promise<boolean> {
    const { budget, options, readGraph } = this.context;
    for (;;) {
      if (this.windows === undefined) {
        this.previous = undefined;
        this.context.trace.at('member window', { graph: this.graph, action: this.breaks > 0 ? 'reopen' : 'open' });
        this.windows = new StreamWindows(await this.reads.streamSelect(readGraphMemberStreamQuery(this.graph), options), budget, undefined, options.signal);
        // A read is a start once it opened, unless it goes on from one that broke off.
        if (this.breaks === 0) {
          this.starts += 1;
          this.again = this.starts > 1;
          this.done.clear();
        }
      }
      let window: StreamWindow;
      try {
        // A window whose copy failed came from this read, which stays open until the window is copied.
        if (this.failed === undefined) this.context.trace.at('member window', { graph: this.graph, action: 'read' });
        window = this.failed ?? await this.windows.take();
      } catch (error) {
        if (!(error instanceof StreamBrokeOff) || options.signal?.aborted) throw error;
        this.windows = undefined;
        this.again = true;
        if ((this.breaks += 1) >= STREAM_BREAKS) {
          const failure = new ReadGraphJobError(`The read of ${this.graph}, a member of ${readGraph}, broke off ${this.breaks} times with no copy between: ${String(error.cause)}`);
          const request = storeRequestFailureOf(error.cause);
          if (request) noteStoreRequestFailure(failure, request);
          throw failure;
        }
        this.context.trace.passed(error.cause);
        continue;
      }
      this.failed = undefined;
      const { triples, next, from } = window;
      this.context.trace.at('member window', { graph: this.graph, window: { number: Math.floor(from / budget) + 1, from } });
      const last = triples.at(-1);
      try {
        if (last !== undefined && await this.copy(triples, last, next) > 0) this.breaks = 0;
      } catch (error) {
        this.failed = window;
        throw error;
      }
      if (next !== undefined) return false;
      this.windows = undefined;
      this.breaks = 0;
      return true;
    }
  }

  /** Whether {@link countHeld} needs the lock: without a long read, the adapter does not say that a query reads one state of the store. */
  get countsLocked(): boolean {
    return this.reads.longSelect === undefined;
  }

  /**
   * Once the read reached the graph's end: count that the read graph holds every triple of the graph. Returns whether
   * it does, so the graph is copied; where it does not, the next advance reads the graph again. Fails once it has no
   * start left. A count without the lock can also fall short, or fail, because the row moved on.
   */
  async countHeld(): Promise<boolean> {
    const { options, readGraph, store } = this.context;
    this.context.trace.at('member window', { action: 'count after the last window', graph: this.graph });
    const count = readGraphHeldTripleCount(readGraph, this.graph);
    const { size, held } = heldOf(await (this.reads.longSelect?.(count, options) ?? store.query(count, options)));
    if (held < size && this.starts >= WINDOWED_STARTS) {
      throw new ReadGraphJobError(`A copy of ${this.graph}, a member of ${readGraph}, left ${size - held} of its ${size} triples out of the read graph, in each of ${this.starts} starts`);
    }
    return held >= size;
  }

  /** Stop the read, where one is open: the copy ends before the graph's end. */
  async close(): Promise<void> {
    const windows = this.windows;
    this.windows = undefined;
    await windows?.cancel();
  }
}

/** A window of a streamed read: its triples, the triple after it, none after the last window, and the triples of the read before it. */
interface StreamWindow {
  readonly triples: MemberTriple[];
  readonly next: MemberTriple | undefined;
  readonly from: number;
}

/** A streamed read that failed before its end, with what it failed on. */
class StreamBrokeOff extends Error {
  constructor(override readonly cause: unknown) {
    super('A streamed read broke off', { cause });
  }
}

/**
 * How a streamed read held back for the copy goes on reading: one more batch every `intervalMs`, while it holds fewer
 * than `rows` rows beyond a window and rows of less than `bytes` of heap in all ({@link STREAM_AHEAD_BYTES} where it is
 * left out). `rows: 0` turns it off.
 */
export interface StreamKeepAlive {
  readonly intervalMs: number;
  readonly rows: number;
  readonly bytes?: number;
}

/**
 * The rows of one streamed read, handed out a window at a time. The read takes
 * rows while no more than a window of them wait, so the store sends them no
 * faster than the copy takes them and the copy holds about one window. Once
 * more wait, the read is held back until the copy takes the next window, but
 * not only: the copy can take minutes over a window, and a store closes a read
 * whose answer waits unread too long. So every `keepAlive.intervalMs`, by
 * default a second, the read takes one more batch, until it holds
 * `keepAlive.rows` rows beyond a window, by default 180,000, and again once
 * the copy has taken rows. The answer's body is read only as its rows are
 * taken, with little of it parsed or buffered ahead of them
 * (`../sparql-json-select-stream.ts`), so the batches the read takes pull the
 * answer on through the connection, and the store can send again.
 *
 * What the read takes before the copy asks for it, the next window included,
 * also stops once it reaches `keepAlive.bytes` of heap, by default 128 MiB as
 * {@link tripleHeapBytes} estimates it: rows with wide literals reach it long
 * before the row cap. The batch that reaches it is the last, so the read goes
 * past it by at most that batch. A take that waits for its window reads on
 * past it until the window is whole. Room ahead comes back only as the copy
 * takes windows: a copy that takes rows more slowly than the keep-alive reads
 * them, over many windows, fills the room, and the read then waits, and can
 * lose its connection, as without the keep-alive.
 *
 * @internal Exported for tests; not part of the package's supported API.
 */
export class StreamWindows {
  private readonly waiting: MemberTriple[] = [];
  /** The heap the rows in {@link waiting} take, as {@link tripleHeapBytes} estimates it. */
  private waitingBytes = 0;
  /** The triples handed out in windows so far. */
  private handed = 0;
  private ended = false;
  private cancelled = false;
  private failure: { readonly error: unknown } | undefined;
  private wakeTaker: (() => void) | undefined;
  private wakeReader: (() => void) | undefined;
  /** The wait after which a read held back takes one more batch. */
  private keepingAlive: ReturnType<typeof setTimeout> | undefined;

  /** `signal` is the copy's job's: once it aborts, a read that broke off hands out no more windows. */
  constructor(
    private readonly stream: SelectRowStream,
    private readonly size: number,
    private readonly keepAlive: StreamKeepAlive = { intervalMs: STREAM_KEEP_ALIVE_MS, rows: STREAM_KEEP_ALIVE_ROWS },
    private readonly signal?: AbortSignal,
  ) {
    void stream.read(STREAM_BATCH, (rows) => this.receive(rows)).then(
      () => undefined,
      (error: unknown) => { this.failure = { error }; },
    ).finally(() => {
      this.ended = true;
      this.stopKeepAlive();
      this.wakeTaker?.();
    });
  }

  /**
   * The next window, and the triple after it: none after the last window. A read that broke off still hands out the
   * windows it read whole, each with the triple after it, and fails once fewer rows wait; it fails at once where the copy
   * cancelled it, or its job stopped.
   */
  async take(): Promise<StreamWindow> {
    while (this.waiting.length <= this.size && !this.ended) {
      await new Promise<void>((resolve) => {
        this.wakeTaker = resolve;
        this.resumeReader();
      });
      this.wakeTaker = undefined;
    }
    if (this.failure !== undefined && (this.waiting.length <= this.size || this.cancelled || this.signal?.aborted === true)) {
      throw new StreamBrokeOff(this.failure.error);
    }
    const triples = this.waiting.splice(0, this.size);
    for (const triple of triples) this.waitingBytes -= tripleHeapBytes(triple);
    const from = this.handed;
    this.handed += triples.length;
    // A read held back at the cap goes on once the copy has taken rows.
    this.keepReading();
    return { triples, next: this.waiting[0], from };
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.resumeReader();
    await this.stream.cancel();
  }

  private receive(rows: ReadonlyArray<Record<string, string>>): Promise<void> {
    for (const row of rows) {
      const triple = tripleOf(row);
      this.waiting.push(triple);
      this.waitingBytes += tripleHeapBytes(triple);
    }
    // A take that waits reads its window whole; ahead of the copy, the read stays within the bytes.
    const asked = this.wakeTaker !== undefined;
    this.wakeTaker?.();
    if (this.waiting.length <= this.size && (asked || this.waitingBytes < this.aheadBytes)) return Promise.resolve();
    return new Promise((resolve) => {
      this.wakeReader = resolve;
      this.keepReading();
    });
  }

  private get aheadBytes(): number {
    return this.keepAlive.bytes ?? STREAM_AHEAD_BYTES;
  }

  /** Where the read is held back, below both caps, and no wait is set: let it take one more batch after the interval. */
  private keepReading(): void {
    if (this.wakeReader === undefined || this.keepingAlive !== undefined || this.ended || this.cancelled) return;
    if (Math.max(0, this.waiting.length - this.size) >= this.keepAlive.rows || this.waitingBytes >= this.aheadBytes) return;
    this.keepingAlive = setTimeout(() => {
      this.keepingAlive = undefined;
      this.resumeReader();
    }, this.keepAlive.intervalMs);
    // A read whose job stops ends without it: it never keeps the process alive.
    this.keepingAlive.unref();
  }

  /** Let a read held back go on, and stop its keep-alive wait. */
  private resumeReader(): void {
    this.stopKeepAlive();
    const wake = this.wakeReader;
    this.wakeReader = undefined;
    wake?.();
  }

  private stopKeepAlive(): void {
    clearTimeout(this.keepingAlive);
    this.keepingAlive = undefined;
  }
}

/**
 * Reads by position of one member graph during one lock hold, in the store's
 * order of the graph: the triples at the positions, which a read of more than
 * a few triples may return in another order.
 */
class MemberPages {
  constructor(private readonly context: MemberWindowCopyContext, private readonly graph: string) {}

  /** Up to `count` triples from `position` on: fewer past the end of the graph. */
  async read(position: number, count: number): Promise<MemberTriple[]> {
    const { store, options } = this.context;
    const result = await store.query(readGraphMemberPageQuery(this.graph, { offset: position, limit: count }), options);
    if (result.type !== 'bindings') throw new Error('A read-graph copy expected triples');
    return result.bindings.map(tripleOf);
  }
}

function tripleOf(row: Readonly<Record<string, string>>): MemberTriple {
  const { s, p, o } = row;
  if (s === undefined || p === undefined || o === undefined) throw new Error('A read-graph copy read a triple without a term');
  return [s, p, o] as const;
}

/**
 * The heap a triple takes as a streamed read holds it, estimated from above: two bytes a character, as a string with a
 * character past Latin-1 takes, where most text takes one.
 *
 * @internal Exported for tests; not part of the package's supported API.
 */
export function tripleHeapBytes([s, p, o]: MemberTriple): number {
  return TRIPLE_HEAP_OVERHEAD + 2 * (s.length + p.length + o.length);
}

/** Take out of `done` each key after its first `size`, in the order they went in. */
function forgetAfter(done: Set<string>, size: number): void {
  let index = 0;
  for (const key of done) if (index++ >= size) done.delete(key);
}

function sameTriple(a: MemberTriple | undefined, b: MemberTriple | undefined): boolean {
  return a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** The count a read-graph query returns as `?n`. */
export function countOf(result: QueryResult): number {
  return countIn(result, 'n');
}

/** A member graph's size and the triples of it the read graph holds ({@link readGraphHeldTripleCount}). */
function heldOf(result: QueryResult): { readonly size: number; readonly held: number } {
  return { size: countIn(result, 'size'), held: countIn(result, 'n') };
}

function countIn(result: QueryResult, variable: string): number {
  const value = result.type === 'bindings' ? result.bindings[0]?.[variable] : undefined;
  const match = value === undefined ? null : /^"?(\d+)/.exec(value);
  if (!match) throw new Error('A read-graph copy expected a count');
  return Number(match[1]);
}
