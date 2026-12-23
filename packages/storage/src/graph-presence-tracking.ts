// SPDX-License-Identifier: Apache-2.0

/**
 * What the graph-set index learns while a presence read or a full listing is
 * in flight. A write that names its graphs settles whether each of them still
 * holds a triple, so its answer can be laid over a listing it overtook: neither
 * that listing nor a presence read that agrees has to run again. A write whose
 * graphs are unknown still discards both, and so does one whose effect could
 * not be read for the graphs it wrote.
 */

import { isStoreOperationNotStarted } from './store-operation-outcome.js';

/** Whether a graph holds a triple, as a write or a presence read found it. */
export type GraphPresence = Readonly<{ graph: string; present: boolean }>;

/** The graphs a finished write has yet to settle: its owner removes each one as it does. */
export type SettlingGraphs = Set<string>;

/** One presence read, or one write whose effect on its graphs is known without a read. */
export class GraphPresenceObservation {
  readonly #graphs: ReadonlySet<string>;
  readonly #written = new Set<string>();
  readonly #emptied = new Set<string>();
  #unscoped = false;

  constructor(graphs: readonly string[]) {
    this.#graphs = new Set(graphs);
  }

  /**
   * Whether an answer given during this observation still holds. "Present" holds
   * unless the graph was, or may have been, found empty since: a later write that
   * empties it reads its own answer. "Absent" holds only if no write to it finished.
   */
  trusts({ graph, present }: GraphPresence): boolean {
    return !this.#unscoped && !(present ? this.#emptied : this.#written).has(graph);
  }

  noteWritten(graphs: ReadonlySet<string>): void {
    for (const graph of graphs) if (this.#graphs.has(graph)) this.#written.add(graph);
  }

  noteUnscopedWrite(): void {
    this.#unscoped = true;
  }

  noteSettled({ graph, present }: GraphPresence): void {
    if (!present && this.#graphs.has(graph)) this.#emptied.add(graph);
  }

  /** A write whose effect was not read may have emptied its graphs, unless it was an insert. */
  noteUnread(graphs: ReadonlySet<string>, mayHaveEmptied: boolean): void {
    if (mayHaveEmptied) for (const graph of graphs) this.#emptied.add(graph);
  }

  /** A listing may show changes made outside the index, in either direction. */
  notePublished(members: ReadonlySet<string>): void {
    for (const graph of this.#graphs) {
      this.#written.add(graph);
      if (!members.has(graph)) this.#emptied.add(graph);
    }
  }
}

/** One full listing, with what the writes that finished during it settled. */
export class GraphListingObservation {
  readonly #writes = new Set<ReadonlySet<string>>();
  readonly #settled = new Map<string, boolean>();
  #discarded = false;

  /** A write of unknown scope, or one whose effect was not read, may contradict this listing or the answers laid over it. */
  get discarded(): boolean {
    return this.#discarded;
  }

  noteWritten(graphs: ReadonlySet<string>): void {
    this.#writes.add(graphs);
  }

  noteUnscopedWrite(): void {
    this.#discarded = true;
  }

  noteSettled({ graph, present }: GraphPresence): void {
    this.#settled.set(graph, present);
  }

  /**
   * The listing found the effect of a write that finished before it, but an answer
   * settled since may be older than that write, and would be laid over it.
   */
  noteUnread(graphs: ReadonlySet<string>): void {
    if (this.#writes.has(graphs)) this.#discarded = true;
    for (const graph of graphs) if (this.#settled.has(graph)) this.#discarded = true;
  }

  /** A failed write may have refilled these graphs, so an older answer that one of them is empty may not hold. */
  noteMaybeRefilled(graphs: ReadonlySet<string>): void {
    for (const graph of graphs) if (this.#settled.get(graph) === false) this.#discarded = true;
  }

  /**
   * Lay the settled answers over what the listing found. A write still settling
   * is not in them: it corrects the published catalog before it returns to its
   * caller. Returns whether the store itself listed exactly these members, with
   * no write that finished meanwhile left to settle.
   */
  applyTo(members: Set<string>): boolean {
    let asListed = [...this.#writes].every((settling) => settling.size === 0);
    for (const [graph, present] of this.#settled) {
      if (members.has(graph) === present) continue;
      if (present) members.add(graph);
      else members.delete(graph);
      asListed = false;
    }
    return asListed;
  }
}

/** The observations in flight, told of every write the index sees. */
export class GraphPresenceTracker {
  readonly #reads = new Set<GraphPresenceObservation>();
  readonly #ownAnswers = new Set<GraphPresenceObservation>();
  readonly #listings = new Set<GraphListingObservation>();

  get listing(): boolean {
    return this.#listings.size > 0;
  }

  beginRead(graphs: readonly string[]): GraphPresenceObservation {
    return begin(this.#reads, new GraphPresenceObservation(graphs));
  }

  /**
   * A write that answers for its own graphs. Only another write can contradict
   * it: a listing published meanwhile may just have read the store before it.
   */
  beginOwnAnswer(graphs: readonly string[]): GraphPresenceObservation {
    return begin(this.#ownAnswers, new GraphPresenceObservation(graphs));
  }

  beginListing(): GraphListingObservation {
    return begin(this.#listings, new GraphListingObservation());
  }

  end(observation: GraphPresenceObservation | GraphListingObservation): void {
    for (const open of [this.#reads, this.#ownAnswers, this.#listings]) (open as Set<unknown>).delete(observation);
  }

  /** A write to these graphs finished. Returns them, each to be removed once it is settled. */
  noteWritten(graphs: readonly string[]): SettlingGraphs {
    const settling = new Set(graphs);
    for (const observation of this.#open()) observation.noteWritten(settling);
    return settling;
  }

  /** A write to unknown graphs finished. */
  noteUnscopedWrite(): void {
    for (const observation of this.#open()) observation.noteUnscopedWrite();
  }

  noteSettled(answers: readonly GraphPresence[]): void {
    for (const observation of this.#open()) answers.forEach((answer) => observation.noteSettled(answer));
  }

  /** The effect of a write on the graphs it has yet to settle will not be read. */
  noteUnread(graphs: SettlingGraphs, mayHaveEmptied: boolean): void {
    for (const observation of this.#open()) observation.noteUnread(graphs, mayHaveEmptied);
  }

  /**
   * Run a write that can fill these graphs. If it fails it may still have
   * committed, so an answer "empty" given before that may no longer hold.
   */
  async refill(operation: 'insert' | 'update', graphs: readonly string[], write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (!isStoreOperationNotStarted(error, operation)) {
        const refilled = new Set(graphs);
        for (const observation of [...this.#reads, ...this.#ownAnswers]) observation.noteWritten(refilled);
        for (const listing of this.#listings) listing.noteMaybeRefilled(refilled);
      }
      throw error;
    }
  }

  notePublished(members: ReadonlySet<string>): void {
    for (const observation of this.#reads) observation.notePublished(members);
  }

  #open(): Array<GraphPresenceObservation | GraphListingObservation> {
    return [...this.#reads, ...this.#ownAnswers, ...this.#listings];
  }
}

/** Reads whether each graph holds a triple, all at once; the first failure fails them all. */
export function readPresence(graphs: readonly string[], probe: (graph: string) => Promise<boolean>): Promise<GraphPresence[]> {
  return Promise.all(graphs.map(async (graph) => ({ graph, present: await probe(graph) })));
}

/** How many presence reads the index has in flight at most for inserts and drops, all of them together. */
const MAX_OWN_ANSWER_PROBES = 8;

/**
 * The presence reads of writes that answer for their own graphs. An insert can
 * name hundreds of graphs, and a read for each would fill the store's queue and
 * have other writes refused. A graph over the limit is not read, and nothing
 * waits for a place: the write can fall back on its own answer.
 */
export class OwnAnswerProbes {
  #inFlight = 0;

  /** Returns the answers it got. A graph whose read failed or was not sent has none, and costs the others nothing. */
  async readPresence(graphs: readonly string[], probe: (graph: string) => Promise<boolean>): Promise<GraphPresence[]> {
    const sent = graphs.slice(0, Math.max(0, MAX_OWN_ANSWER_PROBES - this.#inFlight));
    this.#inFlight += sent.length;
    const answers = await Promise.all(sent.map(async (graph) => {
      try {
        return { graph, present: await probe(graph) };
      } catch {
        return null;
      } finally {
        this.#inFlight -= 1;
      }
    }));
    return answers.filter((answer) => answer !== null);
  }
}

function begin<T>(open: Set<T>, observation: T): T {
  open.add(observation);
  return observation;
}
