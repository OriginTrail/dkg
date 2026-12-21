// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from 'node:async_hooks';
import { runBoundedOperation } from './bounded-operation.js';

export class VmRefreshCapacityError extends Error {}

/** Stop waiting on deadline but release capacity only when the physical work retires. */
export class VmRefreshWork {
  private readonly active = new Set<string>();

  constructor(private readonly limit: number, private readonly timeoutMs: number) {}

  async run<T>(asset: string, label: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return runBoundedOperation(async step => {
      if (this.active.size >= this.limit || this.active.has(asset)) throw new VmRefreshCapacityError(`${label} waiting for capacity`);
      this.active.add(asset);
      const pending = new Set<Promise<unknown>>();
      try {
        return await retirement.run(pending, () => start(step));
      } finally {
        while (pending.size) await Promise.allSettled(pending);
        this.active.delete(asset);
      }
    }, { label, timeoutMs: this.timeoutMs, ...(signal ? { signal } : {}) });
  }
}

// Page waiters can detach on abort, and a proof can reject while a sibling
// read is pending. Keep those physical promises with the owning refresh.
const retirement = new AsyncLocalStorage<Set<Promise<unknown>>>();
export function trackRefreshOperation<T>(work: Promise<T>): Promise<T> {
  const pending = retirement.getStore();
  if (pending) {
    pending.add(work);
    const done = () => pending.delete(work);
    void work.then(done, done);
  }
  return work;
}
