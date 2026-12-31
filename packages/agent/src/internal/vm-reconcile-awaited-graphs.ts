// SPDX-License-Identifier: Apache-2.0

/**
 * Graphs whose published assets a user is waiting for: they have just
 * subscribed this node to them.
 *
 * Reconcile passes read the chain in the background share of the node's request
 * budget. For the periodic passes that is right. A join, though, spent most of
 * its time waiting for that share, beside the passes of graphs that were
 * complete already. The chain reads of an awaited graph may in addition take
 * requests that nothing else on the node needs at that moment.
 *
 * It ends when a pass finds nothing missing, and after two minutes in any case,
 * so a large graph or a peer that does not answer goes on as all others do.
 * Subscriptions restored at start, graphs found on chain and graphs a Core
 * hosts by itself are never awaited.
 */

const AWAITED_MS = 120_000;
/** Each entry is one explicit subscribe. More than this at once are no longer a user waiting for a graph. */
const MAX_AWAITED = 64;

export class VmReconcileAwaitedGraphs {
  readonly #until = new Map<string, number>();
  readonly #firstPassAsked = new Set<string>();
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) { this.#now = now; }

  /** `first`: no pass has looked at the graph before. */
  subscribed(contextGraphId: string, first = false): void {
    if (first) this.#firstPassAsked.add(contextGraphId);
    this.#until.delete(contextGraphId);
    this.#until.set(contextGraphId, this.#now() + AWAITED_MS);
    if (this.#until.size > MAX_AWAITED) {
      const oldest = this.#until.keys().next().value!;
      this.#until.delete(oldest);
      this.#firstPassAsked.delete(oldest);
    }
  }

  /** The catch-up of a graph's first subscribe is over, and its assets are not here yet. True once. */
  firstCatchupOver(contextGraphId: string): boolean {
    return this.#firstPassAsked.delete(contextGraphId) && this.#until.has(contextGraphId);
  }

  /** The admission of the chain reads of the graph's next pass. */
  admission(contextGraphId: string): { readonly admissionPriority?: 'awaited' } {
    const until = this.#until.get(contextGraphId);
    if (until === undefined) return {};
    if (this.#now() < until) return { admissionPriority: 'awaited' };
    this.#until.delete(contextGraphId);
    return {};
  }

  passEnded(contextGraphId: string, pending: number): void {
    if (pending === 0) this.#until.delete(contextGraphId);
  }
}

const owners = new WeakMap<object, VmReconcileAwaitedGraphs>();
export function vmReconcileAwaitedGraphsFor(owner: object): VmReconcileAwaitedGraphs {
  let awaited = owners.get(owner);
  if (!awaited) { awaited = new VmReconcileAwaitedGraphs(); owners.set(owner, awaited); }
  return awaited;
}
