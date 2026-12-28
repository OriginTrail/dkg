// SPDX-License-Identifier: Apache-2.0

/**
 * What the store layer knows about one request that failed, for an operator's
 * log: how long it waited in the node's store queue and how long it ran, and,
 * for an update the store may still run after the node gave up on it, the ID
 * the store knows it by and how its cancel went. It is kept beside the error,
 * which reaches the caller as it was. Each part is noted where it is known:
 * the adapter first, then the scheduler that ran the request. The scheduler's
 * queue time completes the note. A read-graph build's warning reads it
 * (`./read-graph/build-trace.ts`).
 */

/** How the cancel of an update the node gave up on went. */
export type StoreUpdateCancel =
  /** The store answered the cancel, with this HTTP status. */
  | { readonly outcome: 'answered'; readonly status: number; readonly ms: number }
  /** The store did not answer the cancel within its bound. */
  | { readonly outcome: 'unanswered'; readonly ms: number }
  /** The cancel failed without an answer, perhaps before it reached the store. */
  | { readonly outcome: 'failed'; readonly reason: string; readonly ms: number };

export interface StoreRequestFailure {
  /** The store operation, such as `update` or `query`. */
  readonly storeOperation?: string;
  /** The time the request waited in the node's store queue. */
  readonly queuedMs?: number;
  /** The time from its start until it failed; none for a request that never started. */
  readonly ranMs?: number;
  /** The ID the store knows an update by and can cancel it by: Blazegraph's `queryId`. */
  readonly queryId?: string;
  /** How the cancel of the update went, where one was sent. */
  readonly cancel?: StoreUpdateCancel;
}

const NOTES = new WeakMap<object, StoreRequestFailure>();

/** Keep adapter details within one request. A reused error starts fresh after the scheduler records its queue time. */
export function noteStoreRequestFailure(error: unknown, failure: StoreRequestFailure): void {
  if (typeof error !== 'object' || error === null) return;
  const noted = NOTES.get(error);
  NOTES.set(error, noted === undefined || noted.queuedMs !== undefined ? failure : { ...failure, ...noted });
}

/** What was noted about the request that failed with `error`. */
export function storeRequestFailureOf(error: unknown): StoreRequestFailure | undefined {
  return typeof error === 'object' && error !== null ? NOTES.get(error) : undefined;
}
