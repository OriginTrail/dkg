// SPDX-License-Identifier: Apache-2.0

/**
 * Whether and when a batch of a read-graph job (`./rebuild.ts`) that failed goes again, and which of a build's other
 * requests do.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import { isStoreOperationTimeoutError } from '../store-operation-timeout.js';
import { isStoreSchedulerBusyError } from '../store-priority-scheduler.js';
import type { ReadGraphBatching } from './batching.js';

/** The sends in all of one request that {@link untilDispatched} sends. */
const DISPATCH_ATTEMPTS = 3;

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

/**
 * `request`, sent again at once when it expired in the store queue. It is for the few requests that a build sends
 * under its read graph's lock and cannot lose without losing what it copied: the changes of its row, the reads that
 * confirm them, and the record of progress it carries to a new row. Writes to the member graphs wait meanwhile, so it
 * gives up after a few sends.
 */
export async function untilDispatched<T>(request: () => Promise<T>, passed: (error: unknown) => void): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= DISPATCH_ATTEMPTS || !expiredInStoreQueue(error)) throw error;
      passed(error);
    }
  }
}

/** The wait before a batch goes again after its send number `attempt`: it doubles with each further send. */
export async function waitToGoAgain(attempt: number, batching: ReadGraphBatching, signal: AbortSignal | undefined): Promise<void> {
  await sleep(batching.retryDelayMs * 2 ** (attempt - 1), undefined, signal ? { signal } : undefined);
}
