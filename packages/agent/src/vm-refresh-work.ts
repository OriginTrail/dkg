// SPDX-License-Identifier: Apache-2.0

import { runBoundedOperation } from './bounded-operation.js';

export class VmRefreshCapacityError extends Error {}

/** Stop waiting on deadline but release capacity only when the physical work retires. */
export class VmRefreshWork {
  private active = 0;

  constructor(private readonly limit: number, private readonly timeoutMs: number) {}

  async run<T>(label: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return runBoundedOperation(async step => {
      if (this.active >= this.limit) throw new VmRefreshCapacityError(`${label} waiting for capacity`);
      this.active++;
      try {
        return await start(step);
      } finally {
        this.active--;
      }
    }, { label, timeoutMs: this.timeoutMs, ...(signal ? { signal } : {}) });
  }
}
