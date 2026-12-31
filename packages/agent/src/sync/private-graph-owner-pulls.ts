import { rememberBounded } from '../bounded-map.js';

const MAX_DUE = 1_024;
/** How many graphs' owners are searched for at the same time. */
export const OWNER_SEARCHES_AT_ONCE = 4;
/** After this many pulls in vain, the regular passes over the owner's peer are enough. */
export const OWNER_PULL_ATTEMPTS = 3;

export interface OwnerPullPorts {
  /** Finds the graph's owner and connects to it. Undefined when it is not known yet, or none of its peers was reached. */
  readonly search: (contextGraphId: string) => Promise<readonly string[] | undefined>;
  /** Whether one of the peers that the search named gave a complete answer. */
  readonly pull: (peerIds: readonly string[], contextGraphId: string) => Promise<boolean>;
}

/**
 * One agent's private graphs that still wait for a pull from their owner. A
 * graph stays due while the owner is not reached, until a pull was complete or
 * {@link OWNER_PULL_ATTEMPTS} were in vain. A restart forgets it.
 */
export class PrivateGraphOwnerPulls {
  /** The due graphs, with the number of their pulls in vain. */
  readonly #due = new Map<string, number>();
  /** The graphs with a search or pull that waits or runs. */
  readonly #active = new Set<string>();
  readonly #waiting = new Set<string>();
  #searches = 0;

  markDue(contextGraphId: string): void {
    if (!this.#due.has(contextGraphId)) rememberBounded(this.#due, contextGraphId, 0, MAX_DUE);
  }

  isDue(contextGraphId: string): boolean {
    return this.#due.has(contextGraphId);
  }

  /**
   * Makes an attempt for a due graph: at once, or in its turn after the graphs
   * that were asked for earlier. A graph has one attempt at a time. Only the
   * search takes a place: a long pull does not keep other owners from being found.
   */
  async request(contextGraphId: string, ports: OwnerPullPorts): Promise<void> {
    if (!this.#due.has(contextGraphId) || this.#active.has(contextGraphId)) return;
    this.#active.add(contextGraphId);
    this.#waiting.add(contextGraphId);
    if (this.#searches >= OWNER_SEARCHES_AT_ONCE) return;
    this.#searches += 1;
    const pulls: Promise<void>[] = [];
    for (const next of this.#waiting) {
      this.#waiting.delete(next);
      const peerIds = await ports.search(next).catch(() => undefined);
      pulls.push(this.#pull(next, peerIds, ports));
    }
    this.#searches -= 1;
    await Promise.all(pulls);
  }

  async #pull(contextGraphId: string, peerIds: readonly string[] | undefined, ports: OwnerPullPorts): Promise<void> {
    const complete = peerIds && await ports.pull(peerIds, contextGraphId).catch(() => false);
    this.#active.delete(contextGraphId);
    if (complete === undefined) return;
    const inVain = (this.#due.get(contextGraphId) ?? 0) + 1;
    if (complete || inVain >= OWNER_PULL_ATTEMPTS) this.#due.delete(contextGraphId);
    else if (this.#due.has(contextGraphId)) this.#due.set(contextGraphId, inVain);
  }
}

const pullsByAgent = new WeakMap<object, PrivateGraphOwnerPulls>();

export function privateGraphOwnerPullsOf(agent: object): PrivateGraphOwnerPulls {
  const pulls = pullsByAgent.get(agent) ?? new PrivateGraphOwnerPulls();
  pullsByAgent.set(agent, pulls);
  return pulls;
}
