// SPDX-License-Identifier: Apache-2.0

/**
 * The copy of one member graph that holds more triples than one copy may move
 * (`triplesPerCopy`): in windows of at most that many triples, in the store's
 * order of the graph, one lock hold each. A window is copied by keys that name
 * its triples ({@link planMemberWindow}), and each copy is counted before it
 * is sent: no copy names more triples than the budget.
 *
 * Between two holds the layer maintains writes to the graph, and one that
 * removes triples before the next window moves triples the copy has not
 * reached behind its start. So a hold first reads the triple just before its
 * window, which has to be the last one the window before copied: then every
 * triple after it is still ahead, and each one before it was copied or
 * written through the layer since. When it is not, the copy starts the graph
 * over, and after {@link WINDOWED_STARTS} starts copies the rest of it in one
 * hold.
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

import type { QueryOptions, QueryResult, TripleStore } from '../triple-store.js';
import { ReadGraphJobError } from './lifecycle.js';
import { copyKeyCount, copyKeyParts, planMemberWindow, spreadKeysNotDone, type MemberTriple } from './member-windows.js';
import {
  readGraphCopyKeyed,
  readGraphKeyedTriplesWithin,
  readGraphMemberPageQuery,
  readGraphMemberSizeQuery,
  type ReadGraphCopyKeys,
  type ReadGraphFence,
  type ReadGraphPageForm,
} from './statements.js';

/** Starts of a copy of one graph in windows, after which it copies the rest of the graph in one lock hold. */
export const WINDOWED_STARTS = 2;
/** The most keys one copy of a window names, so no operation's text grows with the window. */
const KEYS_PER_COPY = 5_000;

/** What a copy in windows works with: the job's store and read graph, and how it sends a copy. */
export interface MemberWindowCopyContext {
  readonly store: TripleStore;
  readonly options: QueryOptions;
  readonly readGraph: string;
  readonly fence: ReadGraphFence;
  /** The most triples one copy names. */
  readonly budget: number;
  /** How the store reads a graph by position (`ReadGraphAdapterCapabilities.memberPages`). */
  readonly pages: ReadGraphPageForm;
  /** Send one copy, as the job sends each of its batches. */
  readonly send: (update: string) => Promise<void>;
}

/** Keys of one copy and the number of triples they name, counted up to the budget and one more. */
interface CountedKeys {
  readonly keys: ReadGraphCopyKeys;
  readonly named: number;
}

/**
 * Where a copy of one member graph in windows is: its next position, the last
 * triple it copied, and the wider keys it sent, which name triples beyond one
 * window. Each {@link advance} runs in one lock hold of the read graph.
 */
export class MemberWindowCopy {
  private position = 0;
  private previous: MemberTriple | undefined;
  private starts = 1;
  private readonly done = new Set<string>();

  constructor(private readonly context: MemberWindowCopyContext, readonly graph: string) {}

  /**
   * Under the lock: copy the next window, or every window left once the copy
   * has started over more than {@link WINDOWED_STARTS} times, while `inService`
   * holds. Returns whether the graph is copied to its end.
   */
  async advance(inService: () => boolean): Promise<boolean> {
    const pages = new MemberPages(this.context, this.graph);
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
    const { budget, fence, readGraph } = this.context;
    const triples = await pages.read(this.position, budget);
    if (triples.length === 0) return true;
    // The window's last triple and the one after it, each read alone: a read of more may come back in another order.
    const [last] = await pages.read(this.position + triples.length - 1, 1);
    const [next] = await pages.read(this.position + triples.length, 1);
    if (last === undefined) throw new Error(`A read-graph copy of ${this.graph} lost the end of its window`);
    for (const keys of await this.parts(triples, next)) await this.context.send(readGraphCopyKeyed(readGraph, fence, this.graph, keys));
    this.previous = last;
    this.position += triples.length;
    return next === undefined;
  }

  /**
   * The keys of a window in parts that each name at most the budget: whole
   * subjects and predicates where they name no more than the window's size in
   * all, else each triple by itself; the wider keys once per copy of the graph.
   */
  private async parts(triples: readonly MemberTriple[], next: MemberTriple | undefined): Promise<ReadGraphCopyKeys[]> {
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
   * them apart. So does a part of single triples that names fewer than its
   * keys, read in the same hold: the copy would leave some out. It may name
   * more, where a store holds a plain literal and the same typed `xsd:string`
   * as two terms that read alike.
   */
  private async fitted(parts: readonly CountedKeys[]): Promise<ReadGraphCopyKeys[]> {
    const { budget, readGraph } = this.context;
    const fit: ReadGraphCopyKeys[] = [];
    const visit = async ({ keys, named }: CountedKeys): Promise<void> => {
      if (named <= budget) {
        const single = (keys.triples?.length ?? 0) + (keys.literals?.length ?? 0);
        if (named < single) {
          throw new ReadGraphJobError(`A copy of ${this.graph}, a member of ${readGraph}, found ${named} of ${single} triples it read`);
        }
        if (named > 0) fit.push(keys);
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
    return countOf(await this.context.store.query(readGraphKeyedTriplesWithin(this.graph, keys, bound), this.context.options));
  }
}

/**
 * Reads by position of one member graph during one lock hold, in the store's
 * order of the graph: the triples at the positions, which a read of more than
 * a few triples may return in another order. With Blazegraph's positional
 * read a read finds its position in the index, and is kept within the graph's
 * size, read once per hold: the graph does not change while the hold lasts.
 */
class MemberPages {
  private size: Promise<number> | undefined;

  constructor(private readonly context: MemberWindowCopyContext, private readonly graph: string) {}

  /** Up to `count` triples from `position` on: fewer past the end of the graph. */
  async read(position: number, count: number): Promise<MemberTriple[]> {
    const { store, options, pages } = this.context;
    let limit = count;
    if (pages === 'slice') {
      this.size ??= store.query(readGraphMemberSizeQuery(this.graph), options).then(countOf);
      limit = Math.min(count, (await this.size) - position);
      if (limit < 1) return [];
    }
    const result = await store.query(readGraphMemberPageQuery(this.graph, { offset: position, limit }, pages), options);
    if (result.type !== 'bindings') throw new Error('A read-graph copy expected triples');
    return result.bindings.map((row) => {
      const { s, p, o } = row;
      if (s === undefined || p === undefined || o === undefined) throw new Error('A read-graph copy read a triple without a term');
      return [s, p, o] as const;
    });
  }
}

function sameTriple(a: MemberTriple | undefined, b: MemberTriple | undefined): boolean {
  return a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** The count a read-graph query returns as `?n`. */
export function countOf(result: QueryResult): number {
  const value = result.type === 'bindings' ? result.bindings[0]?.['n'] : undefined;
  const match = value === undefined ? null : /^"?(\d+)/.exec(value);
  if (!match) throw new Error('A read-graph copy expected a count');
  return Number(match[1]);
}
