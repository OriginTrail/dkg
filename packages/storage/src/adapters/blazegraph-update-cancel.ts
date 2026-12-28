// SPDX-License-Identifier: Apache-2.0

/**
 * Cancelling a SPARQL update that Blazegraph may still run after its client
 * gave up on it.
 *
 * A client deadline or abort ends only the HTTP exchange: Blazegraph goes on
 * with the update and commits it, and every update sent after it waits behind
 * it on the store's one writer. Neither the query deadline header nor a closed
 * connection stops an update that runs, or rolls it back. Blazegraph's cancel
 * request does: sent with the `queryId` the update carried, it stops a running
 * update before it commits, and drops one still queued. So each update carries
 * an ID, and a client that gives up on one before its response asks Blazegraph
 * to cancel it, and waits for that answer, within a bound, before the update's
 * slot lets the next request go. The update's outcome stays indeterminate: the
 * cancel can come after the commit.
 */

import { randomUUID } from 'node:crypto';
import type { StoreUpdateCancel } from '../store-request-failure.js';

const CANCEL_TIMEOUT_MS = 5_000;

/** The endpoint URL for one update, carrying a fresh ID the update can be cancelled by. */
export function blazegraphUpdateRequest(url: string): { readonly url: string; readonly id: string } {
  const id = randomUUID();
  return { url: `${url}${url.includes('?') ? '&' : '?'}queryId=${id}`, id };
}

/** Ask Blazegraph to cancel the update with this ID, and say how that went. Never throws; gives up after {@link CANCEL_TIMEOUT_MS}. */
export async function cancelBlazegraphUpdate(url: string, id: string): Promise<StoreUpdateCancel> {
  const began = performance.now();
  const ms = () => Math.round(performance.now() - began);
  try {
    const response = await fetch(`${url}${url.includes('?') ? '&' : '?'}cancelQuery&queryId=${id}`, {
      method: 'POST',
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    });
    const answer: StoreUpdateCancel = { outcome: 'answered', status: response.status, ms: ms() };
    try {
      await response.body?.cancel();
    } catch {
      // The answer is in; the rest of its body does not matter.
    }
    return answer;
  } catch (error) {
    // Best effort: an unreachable store cannot run the update either way.
    if ((error as { name?: unknown } | null)?.name === 'TimeoutError') return { outcome: 'unanswered', ms: ms() };
    return { outcome: 'failed', reason: reasonOf(error), ms: ms() };
  }
}

/** A failed fetch's message, with the code of its cause where it has one, such as `fetch failed (ECONNREFUSED)`. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${error.message} (${code})` : error.message;
}
