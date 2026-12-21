// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

const drains = new AsyncLocalStorage<Promise<void>[]>();

/** Keep an outer admission slot through a worker's late reply or exit.
 * Callers own their own deadline. Ordinary worker callers keep the adapter timeout. */
export async function withWorkerReadDrain<T>(read: () => Promise<T>): Promise<T> {
  const pending: Promise<void>[] = [];
  try {
    return await drains.run(pending, read);
  } finally {
    if (pending.length) await Promise.all(pending);
  }
}

/** Replace a timed-out listener with only the drain signal. */
export function trackLateWorkerReply(): (() => void) | undefined {
  const pending = drains.getStore();
  if (!pending) return undefined;
  let done!: () => void;
  pending.push(new Promise<void>(resolve => { done = resolve; }));
  return done;
}
