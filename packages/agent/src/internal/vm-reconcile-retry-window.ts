// SPDX-License-Identifier: Apache-2.0

/**
 * How long after its first interrupted pass a graph is still asked again shortly.
 * It outlasts the stretches in which a node's own start-up reads were seen to
 * keep its background reads from being admitted: about a minute on a node
 * with few graphs (#3028), four to five on one with several hundred saved
 * subscriptions (#3118).
 */
export const VM_RECONCILE_RETRY_WINDOW_MS = 5 * 60_000;

/**
 * One window bounds automatic retries for both local admission refusals and
 * overtaken passes. An interrupted pass may report partial success. Only
 * a successful pass with no interruption gives the graph a fresh window.
 */
export class VmReconcileRetryWindow {
  /** When each graph's window opened. */
  readonly #openedAt = new Map<string, number>();
  /** Graphs whose running pass was interrupted. */
  readonly #interruptedPasses = new Set<string>();

  constructor(
    /**
     * Bound on graphs remembered. Past it the window that opened first is
     * forgotten, which at worst gives that graph a new one.
     */
    private readonly maxGraphs: number,
    private readonly windowMs = VM_RECONCILE_RETRY_WINDOW_MS,
  ) {}

  /**
   * The graph's running pass was interrupted, whether or not the graph is
   * asked again for it. True while the graph is inside its window, so it may
   * be asked again shortly.
   */
  interrupted(key: string): boolean {
    const now = Date.now();
    this.#interruptedPasses.add(key);
    let openedAt = this.#openedAt.get(key);
    if (openedAt === undefined) {
      if (this.#openedAt.size >= this.maxGraphs) {
        const [first] = this.#openedAt.keys();
        if (first !== undefined) this.#openedAt.delete(first);
      }
      openedAt = now;
      this.#openedAt.set(key, openedAt);
    }
    return now - openedAt < this.windowMs;
  }

  /**
   * The pass ended. One that succeeded without interruption closes
   * the graph's window.
   */
  passEnded(key: string, succeeded: boolean): void {
    const interrupted = this.#interruptedPasses.delete(key);
    if (succeeded && !interrupted) this.#openedAt.delete(key);
  }
}
