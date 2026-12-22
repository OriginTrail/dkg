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
  type Decision = { kind: 'refusal' | 'failure'; error: unknown };
  const batch: { decision?: Decision } = {};
  function finish(decision: Decision) {
    if (stop.signal.aborted) return;
    batch.decision = decision;
    stop.abort(decision.error);
  }
  function cancelSiblings() {
    if (!batch.decision) return;
    finish([...pending].every(waitingOnly => waitingOnly()) ? batch.decision
      : { kind: 'failure', error: new Error('slot read cancelled with unresolved sibling RPC') });
  }
  const worker = async () => {
    while (!batch.decision && !stop.signal.aborted && !parent?.aborted && next < count) {
      const index = next++;
      try {
        results[index] = await observeRpcAdmission(async waitingOnly => {
          pending.add(waitingOnly);
          try { return await read(index); }
          finally { pending.delete(waitingOnly); }
        });
      } catch (error) {
        if (!isRpcRequestGovernorQueueFullError(error)) finish({ kind: 'failure', error });
        else if (!batch.decision) {
          batch.decision = { kind: 'refusal', error };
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
  if (batch.decision) throw batch.decision.error;
  return results;
}
