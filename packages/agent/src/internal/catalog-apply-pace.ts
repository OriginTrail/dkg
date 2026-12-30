// SPDX-License-Identifier: Apache-2.0

/**
 * The pace at which one graph's author lists are applied again and again.
 *
 * Each applied head raises its graph's legacy SWM fence, and every live share
 * into the graph is refused while it is up. In a graph whose members share
 * steadily, a newer head of each author is there as soon as the last one is
 * applied. Applied back to back, they keep the fence up most of the time. So
 * once a graph's fence has dropped, FOLLOW-UP heads of that graph rest for
 * {@link RFC64_CATALOG_APPLY_REST_FACTOR_V1} times as long as it was up, at
 * most {@link RFC64_CATALOG_APPLY_MAX_REST_MS_V1}. While they rest, newer heads
 * replace them, and the newest is applied when the rest ends.
 *
 * Follow-up heads of one graph also take turns: a share that arrives while the
 * fence is up waits for its end, so two lists in a row cost the shares more
 * than twice as much as two lists with a rest between them. A turn includes
 * fetching the list, which is most of it where lists are quick to apply. So
 * heads run side by side while all their fences together are expected to take
 * less than {@link RFC64_CATALOG_APPLY_TOGETHER_MS_V1}. A list that takes half
 * of that or longer has its turn alone. None starts while the fence is up, so
 * one time under the fence never holds more than these.
 *
 * This record knows graphs and fences only. The receiver's scheduler and the
 * announced-head lane decide which work is a follow-up and ask here whether
 * its graph rests:
 * - the fence time is measured from asking for a receiver lease, which raises
 *   the fence, to its release. Leases that overlap count once, and a lease
 *   that comes during a rest adds to what is left of that rest;
 * - when a rest ends, the head that has waited longest runs, together with the
 *   next ones that fit beside it. The others wait for the end of these runs
 *   and the rest after them;
 * - a list is expected to take as long as its author's last applied one, or as
 *   the graph's last one if that took longer: when a node turns slow, it does
 *   so for all authors. When neither is known, it runs alone;
 * - no head waits longer than {@link RFC64_CATALOG_APPLY_MAX_WAIT_MS_V1}, also
 *   when a graph has more authors than turns in that time, and one that is
 *   quick to apply no longer than {@link RFC64_CATALOG_APPLY_MAX_QUICK_WAIT_MS_V1}.
 */

/** How many times longer a graph rests than its fence was up. */
export const RFC64_CATALOG_APPLY_REST_FACTOR_V1 = 3;
/** The longest rest after one list. */
export const RFC64_CATALOG_APPLY_MAX_REST_MS_V1 = 30_000;
/** Follow-up heads of a graph run side by side while their fences are expected to take less than this together. */
export const RFC64_CATALOG_APPLY_TOGETHER_MS_V1 = 2_000;
/** Authors of one graph whose last fence is remembered; the one that was updated longest ago goes first. */
const MAX_AUTHORS_PER_GRAPH_V1 = 1_024;
/** The longest a follow-up head is held back in all, while others have their turns. */
export const RFC64_CATALOG_APPLY_MAX_WAIT_MS_V1 = 60_000;
/** The same for a head whose fence is expected to take no longer than {@link RFC64_CATALOG_APPLY_TOGETHER_MS_V1}. */
export const RFC64_CATALOG_APPLY_MAX_QUICK_WAIT_MS_V1 = 20_000;

export interface Rfc64CatalogApplyPaceOptionsV1 {
  readonly restFactor?: number;
  readonly maxRestMs?: number;
  readonly maxWaitMs?: number;
  /** Monotonic milliseconds. */
  readonly now?: () => number;
}

interface GraphPaceV1 {
  /** Leases asked for and not released yet. */
  leases: number;
  /** When the fence went up; meaningful while `leases` is above zero. */
  raisedAt: number;
  restUntil: number;
  /** How long the fence was up for the list applied last, and for the last one of each author. */
  lastFenceMs?: number;
  readonly fenceMsByAuthor: Map<string, number>;
  /** Per author, the last lease that was released; its list hasn't settled yet. */
  readonly releasedFenceMs: Map<string, number>;
  /** For each follow-up head that runs now, how long its fence is expected to take. */
  readonly turns: Set<Readonly<{ fenceMs: number }>>;
  /** When the first of the heads that wait now has waited too long. */
  heldUntil?: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class Rfc64CatalogApplyPaceV1 {
  readonly maxRestMs: number;
  readonly #maxWaitMs: number;
  readonly #maxQuickWaitMs: number;
  readonly now: () => number;
  readonly #restFactor: number;
  readonly #graphs = new Map<string, GraphPaceV1>();
  /** When a lease of any graph was released last: the leases of all graphs are granted one at a time. */
  #releasedAt = Number.NEGATIVE_INFINITY;
  #onRestOver: ((contextGraphId: string) => void) | undefined;
  #closed = false;

  constructor(options: Rfc64CatalogApplyPaceOptionsV1 = {}) {
    this.#restFactor = options.restFactor ?? RFC64_CATALOG_APPLY_REST_FACTOR_V1;
    this.maxRestMs = options.maxRestMs ?? RFC64_CATALOG_APPLY_MAX_REST_MS_V1;
    this.#maxWaitMs = options.maxWaitMs ?? RFC64_CATALOG_APPLY_MAX_WAIT_MS_V1;
    this.#maxQuickWaitMs = Math.min(this.#maxWaitMs, RFC64_CATALOG_APPLY_MAX_QUICK_WAIT_MS_V1);
    this.now = options.now ?? (() => performance.now());
  }

  /** The one owner of held heads; called when the next of the heads held in a graph may run. */
  onRestOver(listener: (contextGraphId: string) => void): void {
    this.#onRestOver = listener;
  }

  /** Take a receiver lease and count its graph's fence as up until the release. */
  async duringLease<TLease extends { readonly release: () => void }>(
    scope: Readonly<{ contextGraphId: string; subGraphName: string | null; authorAddress: string }>,
    acquire: () => Promise<TLease>,
  ): Promise<TLease> {
    // The lease of a sub-graph scope raises no fence.
    if (scope.subGraphName !== null) return acquire();
    const dropped = this.fenceRaised(scope.contextGraphId, scope.authorAddress);
    try {
      const lease = await acquire();
      return Object.freeze({
        ...lease,
        release: () => {
          try { lease.release(); } finally { dropped(); }
        },
      });
    } catch (cause) {
      dropped(false);
      throw cause;
    }
  }

  /** The graph's fence goes up now for a list of this author; the returned function says when it dropped, and whether the lease was granted. */
  fenceRaised(contextGraphId: string, authorAddress: string): (granted?: boolean) => void {
    const entry = this.#recordOf(contextGraphId);
    const askedAt = this.now();
    if (entry.leases === 0) entry.raisedAt = askedAt;
    entry.leases += 1;
    this.#arm(contextGraphId, entry);
    let dropped = false;
    return (granted = true) => {
      if (dropped) return;
      dropped = true;
      entry.leases -= 1;
      const now = this.now();
      if (granted) {
        // Without the wait for the leases before this one, which other lists or other graphs had.
        rememberAuthor(entry.releasedFenceMs, authorAddress, now - Math.max(askedAt, this.#releasedAt));
        this.#releasedAt = now;
      }
      if (entry.leases > 0) return;
      const left = Math.max(0, entry.restUntil - entry.raisedAt);
      entry.restUntil = now + Math.min(
        this.maxRestMs,
        left + this.#restFactor * (now - entry.raisedAt),
      );
      this.#arm(contextGraphId, entry);
    };
  }

  /** A follow-up head of this author runs now, and those that don't fit beside it wait; the returned function says when it has ended. */
  takeTurn(contextGraphId: string, authorAddress: string): () => void {
    const entry = this.#recordOf(contextGraphId);
    const turn = { fenceMs: this.#expectedFenceMs(entry, authorAddress) };
    entry.turns.add(turn);
    // The heads that still wait are held again, each with its own time.
    this.#endHold(entry);
    return () => {
      if (entry.turns.delete(turn)) this.#arm(contextGraphId, entry);
    };
  }

  /**
   * A list of this author has settled. When it was applied, the next one is expected to take what its lease took.
   * The lease of a list that failed, or was there already, says nothing about the next one.
   */
  listSettled(contextGraphId: string, authorAddress: string, applied: boolean): void {
    const graph = this.#graphs.get(contextGraphId);
    const fenceMs = graph?.releasedFenceMs.get(authorAddress);
    if (graph === undefined || fenceMs === undefined) return;
    graph.releasedFenceMs.delete(authorAddress);
    if (!applied) return;
    graph.lastFenceMs = fenceMs;
    rememberAuthor(graph.fenceMsByAuthor, authorAddress, fenceMs);
  }

  /** Whether a follow-up head of this author waits now: the graph's fence is up, it rests, or others run that it doesn't fit beside. */
  rests(contextGraphId: string, authorAddress: string): boolean {
    const graph = this.#graphs.get(contextGraphId);
    if (graph === undefined || this.#closed) return false;
    if (graph.leases > 0 || this.now() < graph.restUntil) return true;
    if (graph.turns.size === 0) return false;
    let together = this.#expectedFenceMs(graph, authorAddress);
    for (const { fenceMs } of graph.turns) together += fenceMs;
    return together >= RFC64_CATALOG_APPLY_TOGETHER_MS_V1;
  }

  /** Whether a head of this author that has been held back since then runs now, whatever its graph does. */
  waitedTooLong(contextGraphId: string, authorAddress: string, since: number): boolean {
    const graph = this.#graphs.get(contextGraphId);
    return graph === undefined || this.now() >= this.#limitOf(graph, authorAddress, since);
  }

  /** A follow-up head of this author has been held back since then: wake its owner when it may run, or has waited too long. */
  hold(contextGraphId: string, authorAddress: string, since: number): void {
    const graph = this.#graphs.get(contextGraphId);
    if (graph === undefined || this.#closed) return;
    const limit = this.#limitOf(graph, authorAddress, since);
    if ((graph.heldUntil ?? Number.POSITIVE_INFINITY) <= limit) return;
    graph.heldUntil = limit;
    this.#arm(contextGraphId, graph);
  }

  /** The graph is left: nothing waits in it any more. */
  forget(contextGraphId: string): void {
    const graph = this.#graphs.get(contextGraphId);
    if (graph !== undefined) this.#endHold(graph);
    this.#graphs.delete(contextGraphId);
  }

  close(): void {
    this.#closed = true;
    for (const contextGraphId of this.#graphs.keys()) this.forget(contextGraphId);
  }

  #recordOf(contextGraphId: string): GraphPaceV1 {
    let graph = this.#graphs.get(contextGraphId);
    if (graph === undefined) {
      graph = {
        leases: 0,
        raisedAt: 0,
        restUntil: Number.NEGATIVE_INFINITY,
        fenceMsByAuthor: new Map(),
        releasedFenceMs: new Map(),
        turns: new Set(),
      };
      this.#graphs.set(contextGraphId, graph);
    }
    return graph;
  }

  #expectedFenceMs(graph: GraphPaceV1, authorAddress: string): number {
    // No list of the graph was applied yet: whatever this one takes, it fits beside no other.
    if (graph.lastFenceMs === undefined) return Number.POSITIVE_INFINITY;
    return Math.max(graph.lastFenceMs, graph.fenceMsByAuthor.get(authorAddress) ?? 0);
  }

  #limitOf(graph: GraphPaceV1, authorAddress: string, since: number): number {
    const quick = this.#expectedFenceMs(graph, authorAddress) <= RFC64_CATALOG_APPLY_TOGETHER_MS_V1;
    return since + (quick ? this.#maxQuickWaitMs : this.#maxWaitMs);
  }

  #endHold(graph: GraphPaceV1): void {
    if (graph.timer !== undefined) clearTimeout(graph.timer);
    graph.timer = undefined;
    graph.heldUntil = undefined;
  }

  /** One timer per graph with held heads: the end of its rest, or the upper limit. */
  #arm(contextGraphId: string, graph: GraphPaceV1): void {
    // A graph that was left or closed meanwhile has a new record or none.
    if (graph.heldUntil === undefined || this.#graphs.get(contextGraphId) !== graph) return;
    if (graph.timer !== undefined) clearTimeout(graph.timer);
    // A head that waits although the rest is over doesn't fit beside those that run: the end of a run arms this again.
    const waitsForRun = graph.leases > 0 || (graph.turns.size > 0 && this.now() >= graph.restUntil);
    const wakeAt = waitsForRun ? graph.heldUntil : Math.min(graph.restUntil, graph.heldUntil);
    graph.timer = setTimeout(() => {
      graph.timer = undefined;
      graph.heldUntil = undefined;
      this.#onRestOver?.(contextGraphId);
    }, Math.max(0, Math.ceil(wakeAt - this.now())));
    (graph.timer as { unref?: () => void }).unref?.();
  }
}

function rememberAuthor(fenceMsByAuthor: Map<string, number>, authorAddress: string, fenceMs: number): void {
  fenceMsByAuthor.delete(authorAddress);
  fenceMsByAuthor.set(authorAddress, fenceMs);
  if (fenceMsByAuthor.size > MAX_AUTHORS_PER_GRAPH_V1) fenceMsByAuthor.delete(fenceMsByAuthor.keys().next().value!);
}
