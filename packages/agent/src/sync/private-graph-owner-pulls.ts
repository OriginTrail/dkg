import { rememberBounded } from '../bounded-map.js';

const MAX_DUE = 1_024;
/** How many graphs' owners are looked for and asked at the same time. */
export const OWNER_PULLS_AT_ONCE = 4;
/** After this many pulls in vain, the regular passes over the owner's peer are enough. */
export const OWNER_PULL_ATTEMPTS = 3;

/** `unreached`: the owner is not known yet, or none of its peers could be reached. */
export type OwnerPullOutcome = 'complete' | 'in-vain' | 'unreached';

/**
 * One agent's private graphs that still wait for a pull from their owner. A
 * graph stays due while the owner is not reached, until a pull was complete or
 * {@link OWNER_PULL_ATTEMPTS} were in vain. A restart forgets it.
 */
export class PrivateGraphOwnerPulls {
  /** The due graphs, with the number of their pulls in vain. */
  readonly #due = new Map<string, number>();
  readonly #waiting = new Set<string>();
  readonly #running = new Set<string>();

  markDue(contextGraphId: string): void {
    if (!this.#due.has(contextGraphId)) rememberBounded(this.#due, contextGraphId, 0, MAX_DUE);
  }

  isDue(contextGraphId: string): boolean {
    return this.#due.has(contextGraphId);
  }

  /**
   * Makes an attempt for a due graph: at once, or in its turn after those of
   * the graphs that were asked for earlier. A graph has one attempt at a time.
   */
  async request(contextGraphId: string, attempt: (contextGraphId: string) => Promise<OwnerPullOutcome>): Promise<void> {
    if (!this.#due.has(contextGraphId) || this.#running.has(contextGraphId)) return;
    this.#waiting.add(contextGraphId);
    if (this.#running.size >= OWNER_PULLS_AT_ONCE) return;
    for (const next of this.#waiting) {
      this.#waiting.delete(next);
      this.#running.add(next);
      try {
        this.#settle(next, await attempt(next).catch((): OwnerPullOutcome => 'in-vain'));
      } finally {
        this.#running.delete(next);
      }
    }
  }

  #settle(contextGraphId: string, outcome: OwnerPullOutcome): void {
    const inVain = this.#due.get(contextGraphId);
    if (inVain === undefined || outcome === 'unreached') return;
    if (outcome === 'complete' || inVain + 1 >= OWNER_PULL_ATTEMPTS) this.#due.delete(contextGraphId);
    else this.#due.set(contextGraphId, inVain + 1);
  }
}

const pullsByAgent = new WeakMap<object, PrivateGraphOwnerPulls>();

export function privateGraphOwnerPullsOf(agent: object): PrivateGraphOwnerPulls {
  const pulls = pullsByAgent.get(agent) ?? new PrivateGraphOwnerPulls();
  pullsByAgent.set(agent, pulls);
  return pulls;
}
