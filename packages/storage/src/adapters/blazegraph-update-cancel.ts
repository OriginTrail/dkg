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

const CANCEL_TIMEOUT_MS = 5_000;

/** The endpoint URL for one update, carrying a fresh ID the update can be cancelled by. */
export function blazegraphUpdateRequest(url: string): { readonly url: string; readonly id: string } {
  const id = randomUUID();
  return { url: `${url}${url.includes('?') ? '&' : '?'}queryId=${id}`, id };
}

/** Ask Blazegraph to cancel the update with this ID. Never throws; gives up after {@link CANCEL_TIMEOUT_MS}. */
export async function cancelBlazegraphUpdate(url: string, id: string): Promise<void> {
  try {
    const response = await fetch(`${url}${url.includes('?') ? '&' : '?'}cancelQuery&queryId=${id}`, {
      method: 'POST',
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    });
    await response.body?.cancel();
  } catch {
    // Best effort: an unreachable store cannot run the update either way.
  }
}
