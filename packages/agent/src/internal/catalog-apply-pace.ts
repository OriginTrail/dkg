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
 * than twice as much as two lists with a rest between them.
 *
 * This record knows graphs and fences only. The receiver's scheduler and the
 * announced-head lane decide which work is a follow-up and ask here whether
 * its graph rests:
 * - the fence time is measured from asking for a receiver lease, which raises
 *   the fence, to its release. Leases that overlap count once, and a lease
 *   that comes during a rest adds to what is left of that rest;
 * - when a rest ends, the head that has waited longest runs, and the next one
 *   waits for the end of that run and the rest after it;
 * - no head waits longer than {@link RFC64_CATALOG_APPLY_MAX_WAIT_MS_V1}, also
 *   when a graph has more authors than turns in that time.
 */

/** How many times longer a graph rests than its fence was up. */
export const RFC64_CATALOG_APPLY_REST_FACTOR_V1 = 3;
/** The longest rest after one list. */
export const RFC64_CATALOG_APPLY_MAX_REST_MS_V1 = 30_000;
/** The longest a follow-up head is held back in all, while others have their turns. */
export const RFC64_CATALOG_APPLY_MAX_WAIT_MS_V1 = 60_000;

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
  /** Follow-up heads that run now. */
  turns: number;
  /** When the first of the heads that wait now was held back. */
  heldSince?: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class Rfc64CatalogApplyPaceV1 {
  readonly maxRestMs: number;
  readonly #maxWaitMs: number;
  readonly now: () => number;
  readonly #restFactor: number;
  readonly #graphs = new Map<string, GraphPaceV1>();
  #onRestOver: ((contextGraphId: string) => void) | undefined;
  #closed = false;

  constructor(options: Rfc64CatalogApplyPaceOptionsV1 = {}) {
    this.#restFactor = options.restFactor ?? RFC64_CATALOG_APPLY_REST_FACTOR_V1;
    this.maxRestMs = options.maxRestMs ?? RFC64_CATALOG_APPLY_MAX_REST_MS_V1;
    this.#maxWaitMs = options.maxWaitMs ?? RFC64_CATALOG_APPLY_MAX_WAIT_MS_V1;
    this.now = options.now ?? (() => performance.now());
  }

  /** The one owner of held heads; called when the next of the heads held in a graph may run. */
  onRestOver(listener: (contextGraphId: string) => void): void {
    this.#onRestOver = listener;
  }

  /** Take a receiver lease and count its graph's fence as up until the release. */
  async duringLease<TLease extends { readonly release: () => void }>(
    scope: Readonly<{ contextGraphId: string; subGraphName: string | null }>,
    acquire: () => Promise<TLease>,
  ): Promise<TLease> {
    // The lease of a sub-graph scope raises no fence.
    if (scope.subGraphName !== null) return acquire();
    const dropped = this.fenceRaised(scope.contextGraphId);
    try {
      const lease = await acquire();
      return Object.freeze({
        ...lease,
        release: () => {
          try { lease.release(); } finally { dropped(); }
        },
      });
    } catch (cause) {
      dropped();
      throw cause;
    }
  }

  /** The graph's fence goes up now; the returned function says when it dropped. */
  fenceRaised(contextGraphId: string): () => void {
    const entry = this.#recordOf(contextGraphId);
    if (entry.leases === 0) entry.raisedAt = this.now();
    entry.leases += 1;
    this.#arm(contextGraphId, entry);
    let dropped = false;
    return () => {
      if (dropped) return;
      dropped = true;
      entry.leases -= 1;
      if (entry.leases > 0) return;
      const now = this.now();
      const left = Math.max(0, entry.restUntil - entry.raisedAt);
      entry.restUntil = now + Math.min(
        this.maxRestMs,
        left + this.#restFactor * (now - entry.raisedAt),
      );
      this.#arm(contextGraphId, entry);
    };
  }

  /** A follow-up head of the graph runs now, and the others wait; the returned function says when it has ended. */
  takeTurn(contextGraphId: string): () => void {
    const entry = this.#recordOf(contextGraphId);
    entry.turns += 1;
    // The heads that still wait are held again, each with its own time.
    this.#endHold(entry);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      entry.turns -= 1;
      this.#arm(contextGraphId, entry);
    };
  }

  /** Whether follow-up heads of this graph wait now: one of them runs, its fence is up, or it rests. */
  rests(contextGraphId: string): boolean {
    const graph = this.#graphs.get(contextGraphId);
    if (graph === undefined || this.#closed) return false;
    return graph.turns > 0 || graph.leases > 0 || this.now() < graph.restUntil;
  }

  /** Whether a head that has been held back since then runs now, whatever its graph does. */
  waitedTooLong(since: number): boolean {
    return this.now() - since >= this.#maxWaitMs;
  }

  /** A follow-up head has been held back since then: wake its owner when the rest is over, or it has waited too long. */
  hold(contextGraphId: string, since: number): void {
    const graph = this.#graphs.get(contextGraphId);
    if (graph === undefined || this.#closed || (graph.heldSince ?? Number.POSITIVE_INFINITY) <= since) return;
    graph.heldSince = since;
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
      graph = { leases: 0, raisedAt: 0, restUntil: Number.NEGATIVE_INFINITY, turns: 0 };
      this.#graphs.set(contextGraphId, graph);
    }
    return graph;
  }

  #endHold(graph: GraphPaceV1): void {
    if (graph.timer !== undefined) clearTimeout(graph.timer);
    graph.timer = undefined;
    graph.heldSince = undefined;
  }

  /** One timer per graph with held heads: the end of its rest, or the upper limit. */
  #arm(contextGraphId: string, graph: GraphPaceV1): void {
    // A graph that was left or closed meanwhile has a new record or none.
    if (graph.heldSince === undefined || this.#graphs.get(contextGraphId) !== graph) return;
    if (graph.timer !== undefined) clearTimeout(graph.timer);
    const limit = graph.heldSince + this.#maxWaitMs;
    const wakeAt = graph.turns > 0 || graph.leases > 0 ? limit : Math.min(graph.restUntil, limit);
    graph.timer = setTimeout(() => {
      graph.timer = undefined;
      graph.heldSince = undefined;
      this.#onRestOver?.(contextGraphId);
    }, Math.max(0, Math.ceil(wakeAt - this.now())));
    (graph.timer as { unref?: () => void }).unref?.();
  }
}
