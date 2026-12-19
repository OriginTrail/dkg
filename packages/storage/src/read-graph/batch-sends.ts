// SPDX-License-Identifier: Apache-2.0

/**
 * When a read-graph job (`./rebuild.ts`) sends its batches: how long it waits after one, so that it never takes the
 * store from foreground work for long, and whether and when one that failed goes again.
 */

import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import { isStoreOperationTimeoutError } from '../store-operation-timeout.js';
import { isStoreSchedulerBusyError } from '../store-priority-scheduler.js';
import type { TripleStore } from '../triple-store.js';
import type { ReadGraphBatching } from './batching.js';

const MAX_PAUSE_MS = 2_000;
const PRESSURE_POLL_MS = 50;
const MAX_PRESSURE_WAIT_MS = 5_000;

/**
 * Whether a request waited for its turn in the node's store queue for as long as it may, and was never sent. A queue
 * that takes no more requests is another matter: work in the background then backs off for longer than a batch waits.
 */
export function expiredInStoreQueue(error: unknown): boolean {
  return isStoreSchedulerBusyError(error) && error.reason === 'queue_wait_timeout';
}

/**
 * Whether a batch that failed with `error` may go again, because nothing of the failed send can land after the batches
 * that follow. That holds for a request that expired in the store queue, a batch's counts as well as its update. It
 * holds for one the store timed out on where the engine runs updates one at a time or the send never started.
 */
export function mayGoAgain(error: unknown, serialUpdates: boolean): boolean {
  if (expiredInStoreQueue(error)) return true;
  return isStoreOperationTimeoutError(error) && (serialUpdates || isStoreOperationNotStarted(error, 'update'));
}

/** The wait before a batch goes again after its send number `attempt`: it doubles with each further send. */
export async function waitToGoAgain(attempt: number, batching: ReadGraphBatching, signal: AbortSignal | undefined): Promise<void> {
  await sleep(batching.retryDelayMs * 2 ** (attempt - 1), undefined, signal ? { signal } : undefined);
}

/** A turn for the event loop, then a batch's share of time, and longer while foreground work waits on the store. */
export async function pauseAfterBatch(store: TripleStore, elapsedMs: number, batching: ReadGraphBatching, signal: AbortSignal | undefined): Promise<void> {
  const options = signal ? { signal } : undefined;
  await nextTurn(undefined, options);
  const wait = Math.min(elapsedMs * batching.pauseRatio, MAX_PAUSE_MS);
  if (wait >= 1) await sleep(wait, undefined, options);
  for (let waited = 0; foregroundQueued(store) && waited < MAX_PRESSURE_WAIT_MS; waited += PRESSURE_POLL_MS) {
    await sleep(PRESSURE_POLL_MS, undefined, options);
  }
}

function foregroundQueued(store: TripleStore): boolean {
  const pressure = store.getPressureSnapshot?.();
  return pressure !== undefined && pressure.normalQueued + pressure.ackQueued + (pressure.healthQueued ?? 0) > 0;
}
