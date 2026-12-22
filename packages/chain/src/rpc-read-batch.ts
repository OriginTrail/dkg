// SPDX-License-Identifier: Apache-2.0
import { isRpcRequestGovernorQueueFullError } from './rpc-request-governor.js';
import { activeRpcRequestAbortSignal, withRpcRequestContext } from './rpc-request-transport.js';

type Verdict = { kind: 'complete' } | { kind: 'refused' | 'failed'; reason: unknown };

/** Stop issuing reads on a local refusal. Give started siblings a short
 * window to supply a stronger error, then abort and drain before returning. */
export async function runRpcReadBatch<T>(count: number, limit: number, read: (index: number) => Promise<T>): Promise<T[]> {
  const parent = activeRpcRequestAbortSignal();
  parent?.throwIfAborted();
  const stop = new AbortController();
  const results: T[] = [];
  let next = 0;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let refusal: { reason: unknown } | undefined;
  const worker = async () => {
    while (!refusal && !stop.signal.aborted && !parent?.aborted && next < count) {
      const index = next++;
      try {
        results[index] = await read(index);
      } catch (error) {
        if (!isRpcRequestGovernorQueueFullError(error)) stop.abort(error);
        else if (!refusal && !stop.signal.aborted) {
          refusal = { reason: error };
          grace = setTimeout(() => stop.abort(new Error('slot read cancelled with unresolved sibling RPC')), 100);
        }
        return;
      }
    }
  };
  const verdict = (): Verdict => {
    if (parent?.aborted) return { kind: 'failed', reason: parent.reason };
    if (stop.signal.aborted) return { kind: 'failed', reason: stop.signal.reason };
    return refusal ? { kind: 'refused', reason: refusal.reason } : { kind: 'complete' };
  };
  try {
    await withRpcRequestContext({ signal: stop.signal }, () =>
      Promise.allSettled(Array.from({ length: Math.min(count, limit) }, worker)));
  } finally { clearTimeout(grace); }
  const outcome = verdict();
  if (outcome.kind !== 'complete') throw outcome.reason;
  return results;
}
