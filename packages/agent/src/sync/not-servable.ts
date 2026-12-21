// SPDX-License-Identifier: Apache-2.0
import { isSyncTransportFailure } from './error-tags.js';

/**
 * "This request cannot be served here right now": the reply of a sync responder
 * for a request it has just failed to serve within its own limits and will not
 * run again until a cooling period ends.
 *
 * Older peers use handler errors. Negotiating peers can also carry this
 * refusal in the page response. The text starts with the words every released
 * requester already classifies as a busy responder ("sync responder … busy"),
 * so a requester that does not know this reply keeps its existing retry and
 * backoff behaviour; one that does stops retrying the page and holds the graph
 * for that peer.
 */
const SYNC_NOT_SERVABLE_PREFIX = 'sync responder busy: request not servable';

export type SyncNotServableReason =
  /** A store query of the request ran into the store's deadline. */
  | 'store-deadline'
  /** The request is beyond what the responder can page within its bounds. */
  | 'too-large';

export interface SyncNotServable {
  readonly reason: SyncNotServableReason;
  /** The responder's own cooling time left, when it sent one. */
  readonly retryAfterMs?: number;
}

export function formatSyncNotServable(reason: SyncNotServableReason, retryAfterMs: number): string {
  return `${SYNC_NOT_SERVABLE_PREFIX} (reason=${reason}; retry-after-ms=${Math.max(0, Math.ceil(retryAfterMs))})`;
}

/**
 * Earlier responders report these two conditions as plain text. Reading them
 * as the same reply lets a requester apply its hold with them as well.
 */
const UNTYPED_STORE_DEADLINE = /exceeded its (?:store|server-side query) deadline/;
const UNTYPED_TOO_LARGE = /snapshot exceeds per-snapshot (?:rows|estimated bytes) budget/;

/** Read a not-servable text from a failure's message; `null` for every other message. */
export function readSyncNotServable(error: unknown): SyncNotServable | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const start = message.indexOf(SYNC_NOT_SERVABLE_PREFIX);
  if (start < 0) {
    if (UNTYPED_STORE_DEADLINE.test(message)) return { reason: 'store-deadline' };
    return UNTYPED_TOO_LARGE.test(message) ? { reason: 'too-large' } : null;
  }
  const detail = message.slice(start + SYNC_NOT_SERVABLE_PREFIX.length);
  const reason: SyncNotServableReason = /reason=too-large\b/.test(detail) ? 'too-large' : 'store-deadline';
  const retryAfter = /retry-after-ms=(\d{1,12})\b/.exec(detail);
  return retryAfter ? { reason, retryAfterMs: Number(retryAfter[1]) } : { reason };
}

/**
 * A not-servable reply that came back from the peer: the failure of a request
 * that was sent. The same words in a failure of this node's own making (building
 * a request can read the local store) say nothing about the peer.
 */
export function readSyncNotServableReply(error: unknown): SyncNotServable | null {
  if (error instanceof SyncRefusalResponse) return error.details;
  return isSyncTransportFailure(error) ? readSyncNotServable(error) : null;
}

// Reserved outside the N-Quads grammar. Never forward raw store error text.
const PREFIX = '__DKG_SYNC_REFUSAL_V1__';
export function encodeSyncRefusal(reply: SyncNotServable): Uint8Array {
  return new TextEncoder().encode(`${PREFIX}${reply.reason}:${reply.retryAfterMs ?? ''}`);
}

class SyncRefusalResponse extends Error {
  constructor(readonly details: SyncNotServable) {
    super(formatSyncNotServable(details.reason, details.retryAfterMs ?? 0));
  }
}

export function checkSyncRefusal(body: string): void {
  if (!body.startsWith(PREFIX)) return;
  const match = /^(too-large|store-deadline):(\d{0,12})$/.exec(body.slice(PREFIX.length));
  if (!match) throw new Error('Malformed sync refusal');
  throw new SyncRefusalResponse({
    reason: match[1] as SyncNotServableReason,
    ...(match[2] && { retryAfterMs: Number(match[2]) }),
  });
}
