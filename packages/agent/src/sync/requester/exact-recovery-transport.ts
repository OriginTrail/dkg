// SPDX-License-Identifier: Apache-2.0

/**
 * One transport decision for a bounded exact-recovery selection.
 * `legacy` keeps conservative/unknown footprints on the ordinary wire.
 * `stream-preferred` permits fallback before START within ordinary bounds.
 * `stream-required` never replays an enlarged stream selection through legacy.
 */
export type ExactRecoveryTransportMode = 'legacy' | 'stream-preferred' | 'stream-required';

/**
 * What an exact-batch stream exchange established about the peer as a stream
 * source. `complete`: it delivered everything asked. The other two settled
 * incomplete for a reason that says nothing about the peer's data: it answered
 * that it is busy, or the stream itself broke. Absent when the stream was not
 * used and for every other outcome (another refusal, an asset this node
 * rejected or could not store, a cancellation).
 */
export type ExactBatchStreamOutcome = 'complete' | 'responder-busy' | 'stream-interrupted';

/**
 * How a peer that answered BUSY is asked again inside the same fetch. Kept
 * short on purpose: the fetch holds this node's sync admission while it waits,
 * and a peer that stays busy longer is asked again by the recovery pass, which
 * can use other peers in between.
 */
export const EXACT_BATCH_STREAM_BUSY_RETRY = Object.freeze({
  /** The pause before each further exchange; one entry per exchange allowed. */
  backoffMs: Object.freeze([2_000, 5_000, 10_000] as const),
});

/** The two outcomes that leave the peer worth asking again. */
export type ExactBatchStreamSetback = Exclude<ExactBatchStreamOutcome, 'complete'>;
