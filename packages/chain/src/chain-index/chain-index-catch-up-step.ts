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

  constructor(
    private readonly regularBlocks: number,
    private readonly maxBlocks: number | undefined,
  ) {
    this.#blocks = regularBlocks;
  }

  /**
   * Highest block the next pass may fetch through. If that fetch fails, so that
   * {@link fetched} is not called, the pass after it gets the regular page.
   */
  through(settledBlockNumber: number, headBlockNumber: number): number {
    const max = this.maxBlocks;
    if (max === undefined || !Number.isSafeInteger(max) || max < 1) return headBlockNumber;
    const blocks = Math.min(max, this.#blocks);
    this.#blocks = this.regularBlocks;
    return Math.min(headBlockNumber, settledBlockNumber + blocks);
  }

  /** What a pass fetched; the next one goes by how dense those blocks were. */
  fetched(blocks: number, logs: number): void {
    this.#blocks = Math.max(this.regularBlocks, Math.floor(blocks * LOGS_PER_PASS / Math.max(1, logs)));
  }
}
