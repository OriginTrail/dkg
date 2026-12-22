// SPDX-License-Identifier: Apache-2.0
import { isRpcRequestGovernorQueueFullError } from './rpc-request-governor.js';
import { activeRpcRequestAbortSignal, observeRpcAdmission, withRpcRequestContext } from './rpc-request-transport.js';

// Allow started slots to surface a stronger error before cancelling them.
const SLOT_REFUSAL_GRACE_MS = 100;

/** The slot reader must observe activeRpcRequestAbortSignal through validation and transport.
 * Stop dispatch on refusal, then drain every worker before advancing the range. */
export async function runSlotReadBatch<T>(count: number, limit: number, read: (index: number) => Promise<T>): Promise<T[]> {
  const parent = activeRpcRequestAbortSignal();
  parent?.throwIfAborted();
  const stop = new AbortController();
  const pending = new Set<() => boolean>();
  const results: T[] = [];
  let next = 0;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let refusal: unknown;
  function cancelSiblings() {
    const queuedOnly = [...pending].every(waitingOnly => waitingOnly());
    stop.abort(queuedOnly ? refusal : new Error('slot read cancelled with unresolved sibling RPC'));
  }
  const worker = async () => {
    while (!refusal && !stop.signal.aborted && !parent?.aborted && next < count) {
      const index = next++;
      try {
        results[index] = await observeRpcAdmission(async waitingOnly => {
          pending.add(waitingOnly);
          try { return await read(index); }
          finally { pending.delete(waitingOnly); }
        });
      } catch (error) {
        if (!isRpcRequestGovernorQueueFullError(error)) stop.abort(error);
        else if (!refusal && !stop.signal.aborted) {
          refusal = error;
          grace = setTimeout(cancelSiblings, SLOT_REFUSAL_GRACE_MS);
        }
        return;
      }
    }
  };
  try {
    await withRpcRequestContext({ signal: stop.signal }, () =>
      Promise.allSettled(Array.from({ length: Math.min(count, limit) }, worker)));
  } finally { clearTimeout(grace); }
  parent?.throwIfAborted();
  stop.signal.throwIfAborted();
  if (refusal) throw refusal;
  return results;
}
