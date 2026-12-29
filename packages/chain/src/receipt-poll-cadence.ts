// SPDX-License-Identifier: Apache-2.0

/** Shortest span of head reads a block time is taken from. */
export const BLOCK_TIME_MIN_SPAN_MS = 30_000;

/** Head reads older than this no longer count. */
export const BLOCK_TIME_MAX_AGE_MS = 10 * 60_000;

/** Heads read closer together than this add nothing, and would only pile up. */
const HEAD_SPACING_MS = 10_000;

/** Moments inside the first receipt poll interval at which a fast chain is asked early. */
const EARLY_RECEIPT_LOOKUPS_MS = [250, 500, 1_000] as const;

/** A lookup is worth its requests once this many times its delay covers one block. */
const BLOCKS_WITHIN_LOOKUP_FACTOR = 2.5;

/**
 * When to ask for a receipt ahead of the first regular poll: only as early as
 * the chain can have made a block. 0.2 s blocks get all three lookups, 2 s
 * blocks the one after a second. Slower chains and an unknown block time get
 * none, so they are asked exactly as often as the regular interval says.
 */
export function earlyReceiptLookupsMs(blockTimeMs: number | undefined): readonly number[] {
  if (blockTimeMs === undefined) return [];
  return EARLY_RECEIPT_LOOKUPS_MS.filter((atMs) => atMs * BLOCKS_WITHIN_LOOKUP_FACTOR >= blockTimeMs);
}

/**
 * The chain's block time, taken from the head reads the node makes anyway (the
 * event poller's and the chain index's); it sends no request of its own. It is
 * the time between the oldest and the newest read of the last
 * {@link BLOCK_TIME_MAX_AGE_MS}, over the blocks made in between, once they are
 * {@link BLOCK_TIME_MIN_SPAN_MS} apart.
 *
 * A head below the newest one (an endpoint that is behind, a shallow reorg) is
 * skipped. A chain that stands still reads as ever slower.
 */
export class BlockTimeEstimator {
  readonly #heads: Array<{ readonly block: number; readonly atMs: number }> = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  observeHead(block: number): void {
    if (!Number.isSafeInteger(block) || block < 0) return;
    this.#forgetOld();
    const atMs = this.now();
    const newest = this.#heads[this.#heads.length - 1];
    if (newest && (block < newest.block || atMs - newest.atMs < HEAD_SPACING_MS)) return;
    this.#heads.push({ block, atMs });
  }

  /** Average block time, or undefined while the reads do not span enough time. */
  blockTimeMs(): number | undefined {
    this.#forgetOld();
    const oldest = this.#heads[0];
    const newest = this.#heads[this.#heads.length - 1];
    if (!oldest || !newest || newest.atMs - oldest.atMs < BLOCK_TIME_MIN_SPAN_MS) return undefined;
    // Without a new block this is Infinity: slower than anything asked early.
    return (newest.atMs - oldest.atMs) / (newest.block - oldest.block);
  }

  #forgetOld(): void {
    const oldestAllowed = this.now() - BLOCK_TIME_MAX_AGE_MS;
    while (this.#heads.length > 0 && this.#heads[0]!.atMs < oldestAllowed) this.#heads.shift();
  }
}
