// SPDX-License-Identifier: Apache-2.0

/** Whether and when a batch of a read-graph job (`./rebuild.ts`) that failed, or another step of a build, goes again. */

import { setTimeout as sleep } from 'node:timers/promises';
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import { isStoreOperationTimeoutError } from '../store-operation-timeout.js';
import { isStoreSchedulerBusyError } from '../store-priority-scheduler.js';
import type { ReadGraphBatching } from './batching.js';

/**
 * Whether a request waited for its turn in the node's store queue for as long as it may, and was never sent. A queue
 * that takes no more requests is another matter: work in the background then backs off for longer than a batch waits.
 */
function expiredInStoreQueue(error: unknown): boolean {
  return isStoreSchedulerBusyError(error) && error.reason === 'queue_wait_timeout';
}

/**
 * Whether a batch that failed with `error` may go again, because nothing of the failed send can land after the batches
 * that follow. That holds for a request that expired in the store queue, a batch's counts as well as its update. It
 * holds for one the store timed out on where the engine runs updates one at a time or the send never started.
 */
export type RetryStep = 'step' | 'probe' | 'batch';

export function mayGoAgain(error: unknown, serialUpdates: boolean, step: RetryStep = 'batch'): boolean {
  // Only batches can shrink and try again after an engine timeout.
  // A probe has an even narrower contract: an unsent query.
  if (step === 'probe') return expiredInStoreQueue(error) && isStoreOperationNotStarted(error, 'query');
  if (step === 'step') return expiredInStoreQueue(error);
  if (expiredInStoreQueue(error)) return true;
  return isStoreOperationTimeoutError(error) && (serialUpdates || isStoreOperationNotStarted(error, 'update'));
}

/** The wait before a batch goes again after its send number `attempt`: it doubles with each further send. */
export async function waitToGoAgain(attempt: number, batching: ReadGraphBatching, signal: AbortSignal | undefined): Promise<void> {
  await sleep(batching.retryDelayMs * 2 ** (attempt - 1), undefined, signal ? { signal } : undefined);
}
