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
  /** Widest page to ask for, once a wide one has failed. */
  #widest = Infinity;
  /** Width of the page that was asked for and has not come back. */
  #pending = 0;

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
   * gets the regular page. No later one gets wider than half of the failed page
   * until the node has caught up: with an endpoint that cannot serve such a
   * width, every second pass would fail otherwise.
   */
  through(settledBlockNumber: number, headBlockNumber: number): number {
    const max = this.maxBlocks;
    if (max === undefined || !Number.isSafeInteger(max) || max < 1) return headBlockNumber;
    if (this.#pending > this.regularBlocks) {
      this.#widest = Math.max(this.regularBlocks, Math.floor(this.#pending / 2));
    }
    const through = Math.min(headBlockNumber, settledBlockNumber + Math.min(max, this.#widest, this.#blocks));
    // This page settles all there is to settle, so the next catch-up is a new one.
    if (through >= headBlockNumber - this.holdbackBlocks) this.#widest = Infinity;
    this.#blocks = this.regularBlocks;
    this.#pending = through - settledBlockNumber;
    return through;
  }

  /** What a pass fetched; the next one goes by how dense those blocks were. */
  fetched(blocks: number, logs: number): void {
    this.#pending = 0;
    this.#blocks = Math.max(this.regularBlocks, Math.floor(blocks * LOGS_PER_PASS / Math.max(1, logs)));
  }
}
