// SPDX-License-Identifier: Apache-2.0

/**
 * Logs a pass that climbs further than the regular page aims for. They arrive
 * in one answer, and each blocks the event loop for about 0.1 ms.
 */
const LOGS_PER_PASS = 4_000;

/**
 * How far one pass of the chain index climbs while it is behind: the regular
 * page, and up to `maxBlocks` where the pass before brought few logs. What a
 * pass costs grows with its logs, not with its blocks.
 *
 * The caller asks for a page with {@link through} and reports what became of it
 * with {@link fetched} or {@link failed}.
 */
export class ChainIndexCatchUpStep {
  /** Width of the next page, as far as {@link #widest} allows it. */
  #blocks: number;
  /** Widest page to ask for, once wide ones have failed twice in a row. */
  #widest = Infinity;
  /**
   * Width of a wide page that failed; 0 again once one that wide has arrived, a
   * second one has failed, or the node has caught up.
   */
  #failedOnce = 0;

  constructor(
    private readonly regularBlocks: number,
    private readonly maxBlocks: number | undefined,
  ) {
    this.#blocks = regularBlocks;
  }

  /** Highest block the next page may go up to. */
  through(settledBlockNumber: number, headBlockNumber: number): number {
    const max = this.maxBlocks;
    if (max === undefined || !Number.isSafeInteger(max) || max < 1) return headBlockNumber;
    return Math.min(headBlockNumber, settledBlockNumber + Math.min(max, this.#widest, this.#blocks));
  }

  /**
   * A page of that many blocks failed, so the next one is a regular page.
   *
   * One failure can have any reason, such as a rate limit, so a wide page is
   * tried once more. If a wide page fails again before one as wide as the first
   * has arrived, no later page gets wider than half of it: with an endpoint that
   * cannot serve such a width, every second pass would fail otherwise. A regular
   * page that fails says nothing about wide ones.
   */
  failed(blocks: number): void {
    this.#blocks = this.regularBlocks;
    if (blocks <= this.regularBlocks) return;
    if (this.#failedOnce === 0) {
      this.#failedOnce = blocks;
    } else {
      this.#widest = Math.max(this.regularBlocks, Math.floor(blocks / 2));
      this.#failedOnce = 0;
    }
  }

  /**
   * A page of that many blocks arrived; the next one goes by how dense they were.
   * With `caughtUp` it was the last one there is to settle: the next catch-up is
   * a new one, and the failures of this one are forgotten.
   */
  fetched(blocks: number, logs: number, caughtUp: boolean): void {
    if (caughtUp) this.#widest = Infinity;
    if (caughtUp || blocks >= this.#failedOnce) this.#failedOnce = 0;
    this.#blocks = Math.max(this.regularBlocks, Math.floor(blocks * LOGS_PER_PASS / Math.max(1, logs)));
  }

  /** Forgets everything, for an index that starts over. */
  reset(): void {
    this.#blocks = this.regularBlocks;
    this.#widest = Infinity;
    this.#failedOnce = 0;
  }
}
