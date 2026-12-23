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
 */
export class ChainIndexCatchUpStep {
  #blocks: number;
  /** Widest page to ask for, once wide ones have failed twice in a row. */
  #widest = Infinity;
  /** Width of the page that was asked for and has not come back. */
  #pending = 0;
  /** Whether that page settles all there is to settle. */
  #catchesUp = false;
  /**
   * Width of a wide page that failed; 0 again once one that wide has arrived, a
   * second one has failed, or the node has caught up.
   */
  #failedOnce = 0;

  constructor(
    private readonly regularBlocks: number,
    private readonly maxBlocks: number | undefined,
    /** Blocks the tick never settles below the head. */
    private readonly holdbackBlocks: number,
  ) {
    this.#blocks = regularBlocks;
  }

  /**
   * Highest block the next pass may fetch through.
   *
   * If that fetch fails, {@link fetched} is not called and the pass after it
   * gets the regular page. One failure can have any reason, such as a rate limit,
   * so the width is tried once more. If a wide page fails again before one as
   * wide as the first has arrived, no later page gets wider than half of it: with
   * an endpoint that cannot serve such a width, every second pass would fail
   * otherwise. Once the page that catches up has arrived, all of this is forgotten.
   */
  through(settledBlockNumber: number, headBlockNumber: number): number {
    const max = this.maxBlocks;
    if (max === undefined || !Number.isSafeInteger(max) || max < 1) return headBlockNumber;
    if (this.#pending > this.regularBlocks) {
      if (this.#failedOnce === 0) {
        this.#failedOnce = this.#pending;
      } else {
        this.#widest = Math.max(this.regularBlocks, Math.floor(this.#pending / 2));
        this.#failedOnce = 0;
      }
    }
    const through = Math.min(headBlockNumber, settledBlockNumber + Math.min(max, this.#widest, this.#blocks));
    this.#catchesUp = through >= headBlockNumber - this.holdbackBlocks;
    this.#blocks = this.regularBlocks;
    this.#pending = through - settledBlockNumber;
    return through;
  }

  /** What a pass fetched; the next one goes by how dense those blocks were. */
  fetched(blocks: number, logs: number): void {
    this.#pending = 0;
    // After the page that catches up, the next catch-up is a new one.
    if (this.#catchesUp) this.#widest = Infinity;
    if (this.#catchesUp || blocks >= this.#failedOnce) this.#failedOnce = 0;
    this.#blocks = Math.max(this.regularBlocks, Math.floor(blocks * LOGS_PER_PASS / Math.max(1, logs)));
  }
}
