// SPDX-License-Identifier: Apache-2.0

/**
 * What the graph-set index learns from writes, for its list and for the
 * presence reads and full listings in flight. A write that names its graphs
 * settles whether each of them still holds a triple, so its answer can be laid
 * over a listing it overtook, and neither that listing nor a presence read that
 * agrees has to run again. A graph is in doubt when a write to it ended without
 * such an answer: its answer was lost, it could not be read, or another write
 * may have come last. A read settles it before the list answers, or else a full
 * listing; the last list is used as it is only while the store answers neither.
 * Only a write whose graphs are unknown still discards the listings in flight.
 */

/** Whether a graph holds a triple, as a write or a presence read found it. */
export type GraphPresence = Readonly<{ graph: string; present: boolean }>;

/** What a write can change about the graphs it names. */
type WriteChange = Readonly<{ mayFill: boolean; mayEmpty: boolean }>;

/** How the index follows a write. Chosen where the write enters it, and never from its name later on. */
export type WritePolicy = WriteChange & Readonly<{
  /** Whether each of its graphs holds a triple once it is done. If not given, that is read. */
  leaves?: boolean;
  /** If its answer is lost, the store is listed again instead of its graphs being read. */
  relistWhenLost?: true;
}>;

export const INSERT_POLICY: WritePolicy = { mayFill: true, mayEmpty: false, leaves: true };
export const DROP_POLICY: WritePolicy = { mayFill: false, mayEmpty: true, leaves: false };
export const DELETE_POLICY: WritePolicy = { mayFill: false, mayEmpty: true };
export const UPDATE_POLICY: WritePolicy = { mayFill: true, mayEmpty: true };
export const REPLACE_POLICY: WritePolicy = { mayFill: true, mayEmpty: true, relistWhenLost: true };

/** The graphs a finished write has yet to settle. */
export type SettlingGraphs = Set<string>;

/** Graphs that a write may have changed since the last answer about them, by the answer it would contradict. */
class Doubts {
  readonly #empty = new Set<string>();
  readonly #present = new Set<string>();

  add(graph: string, { mayFill, mayEmpty }: WriteChange): void {
    if (mayFill) this.#empty.add(graph);
    if (mayEmpty) this.#present.add(graph);
  }

  settle(graph: string): void {
    this.#empty.delete(graph);
    this.#present.delete(graph);
  }

  about({ graph, present }: GraphPresence): boolean {
    return (present ? this.#present : this.#empty).has(graph);
  }

  /** The graphs that this list may have wrong. An insert that may have committed is no doubt about a listed graph. */
  within(members: ReadonlySet<string>): string[] {
    return [...[...this.#present].filter((graph) => members.has(graph)), ...[...this.#empty].filter((graph) => !members.has(graph))];
  }
}

/** One presence read, or one write whose effect on its graphs is known without a read. */
export class GraphPresenceObservation {
  readonly #graphs: ReadonlySet<string>;
  readonly #doubts = new Doubts();
  #unscoped = false;

  constructor(graphs: readonly string[]) {
    this.#graphs = new Set(graphs);
  }

  /** Whether an answer given during this observation still holds. */
  trusts(answer: GraphPresence): boolean {
    return !this.#unscoped && !this.#doubts.about(answer);
  }

  doubt(graph: string, change: WriteChange): void {
    if (this.#graphs.has(graph)) this.#doubts.add(graph, change);
  }

  noteUnscopedWrite(): void {
    this.#unscoped = true;
  }

  /** A listing may show changes made outside the index, in either direction. */
  notePublished(members: ReadonlySet<string>): void {
    for (const graph of this.#graphs) this.#doubts.add(graph, { mayFill: true, mayEmpty: !members.has(graph) });
  }
}

/** One full listing, with what the writes that finished during it settled or left in doubt. */
export class GraphListingObservation {
  readonly doubts = new Doubts();
  readonly #settling = new Set<ReadonlySet<string>>();
  readonly #settled = new Map<string, Readonly<{ present: boolean; inDoubt: boolean }>>();
  #discarded = false;

  /** A write of unknown scope may contradict this listing. */
  get discarded(): boolean {
    return this.#discarded;
  }

  noteUnscopedWrite(): void {
    this.#discarded = true;
  }

  noteFinished(settling: ReadonlySet<string>): void {
    this.#settling.add(settling);
  }

  /** The write has no graph left to settle, so nothing of it is kept. */
  release(settling: ReadonlySet<string>): void {
    this.#settling.delete(settling);
  }

  noteSettled({ graph, present }: GraphPresence, inDoubt: boolean): void {
    this.#settled.set(graph, { present, inDoubt });
    this.doubts.settle(graph);
  }

  /**
   * Lay the settled answers over what the listing found. A write still settling
   * is not in them: it corrects the published catalog before it returns to its
   * caller. If the listing found the opposite of a read of a graph in doubt, it
   * is used and the graph stays in doubt: the lost write may have committed after
   * that read.
   * Returns whether the store itself listed exactly these members, with no write
   * that finished meanwhile left to settle.
   */
  applyTo(members: Set<string>): boolean {
    let asListed = this.#settling.size === 0;
    for (const [graph, { present, inDoubt }] of this.#settled) {
      if (members.has(graph) === present) continue;
      if (inDoubt) this.doubts.add(graph, { mayFill: true, mayEmpty: true });
      else if (present) members.add(graph);
      else members.delete(graph);
      asListed = false;
    }
    return asListed;
  }
}

/** The observations in flight and the published list, told of every write the index sees. */
export class GraphPresenceTracker {
  readonly #reads = new Set<GraphPresenceObservation>();
  readonly #ownAnswers = new Set<GraphPresenceObservation>();
  readonly #listings = new Set<GraphListingObservation>();
  #published = new Doubts();

  get listing(): boolean {
    return this.#listings.size > 0;
  }

  beginRead(graphs: readonly string[]): GraphPresenceObservation {
    return begin(this.#reads, new GraphPresenceObservation(graphs));
  }

  /**
   * A write that may answer for its own graphs. Only another write can contradict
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

  /**
   * A write to these graphs finished, and settles them next. An answer "empty" given before that no longer holds.
   * "Present" does until the graph is found empty: this write tells if it emptied one.
   */
  noteFinished(graphs: readonly string[]): SettlingGraphs {
    const settling = new Set(graphs);
    for (const graph of settling) this.#doubtAnswers(graph, { mayFill: true, mayEmpty: false });
    for (const listing of this.#listings) listing.noteFinished(settling);
    return settling;
  }

  /** A write to unknown graphs finished, or may have. */
  noteUnscopedWrite(): void {
    for (const observation of [...this.#reads, ...this.#ownAnswers, ...this.#listings]) observation.noteUnscopedWrite();
  }

  /** `inDoubt` says that the graphs were read because they were in doubt, and not after a write to them finished. */
  noteSettled(settling: SettlingGraphs, answers: readonly GraphPresence[], inDoubt: boolean): void {
    for (const answer of answers) {
      settling.delete(answer.graph);
      if (!answer.present) this.#doubtAnswers(answer.graph, { mayFill: false, mayEmpty: true });
      for (const listing of this.#listings) listing.noteSettled(answer, inDoubt);
      this.#published.settle(answer.graph);
    }
    if (settling.size === 0) this.#release(settling);
  }

  /** A write that may have changed these graphs ended without settling them. */
  noteUnsettled(graphs: ReadonlySet<string>, change: WriteChange): void {
    for (const graph of graphs) {
      this.#doubtAnswers(graph, change);
      for (const listing of this.#listings) listing.doubts.add(graph, change);
      this.#published.add(graph, change);
    }
    this.#release(graphs);
  }

  notePublished(members: ReadonlySet<string>, listing: GraphListingObservation): void {
    this.#published = listing.doubts;
    for (const observation of this.#reads) observation.notePublished(members);
  }

  /** The graphs that the published list, with these members, may have wrong. */
  inDoubt(members: ReadonlySet<string>): string[] {
    return this.#published.within(members);
  }

  #doubtAnswers(graph: string, change: WriteChange): void {
    for (const observation of [...this.#reads, ...this.#ownAnswers]) observation.doubt(graph, change);
  }

  #release(settling: ReadonlySet<string>): void {
    for (const listing of this.#listings) listing.release(settling);
  }
}

function begin<T>(open: Set<T>, observation: T): T {
  open.add(observation);
  return observation;
}
