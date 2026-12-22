// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

/** A waiter can be cancelled before a send, dependent lookup or RPC retires. */
const owners = new AsyncLocalStorage<PhysicalWork>();
export class PhysicalWork {
  private readonly pending = new Set<Promise<unknown>>();
  run<T>(start: () => Promise<T>): Promise<T> { return owners.run(this, start); }
  readonly track = (operation: Promise<unknown>): void => {
    this.pending.add(operation);
    const done = () => this.pending.delete(operation);
    void operation.then(done, done);
  };
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}

/** Capture the registering scope before work moves to a shared queue. */
export function physicalOwner() { return owners.getStore()?.track; }

export function trackPhysical<T>(operation: Promise<T>): Promise<T> {
  physicalOwner()?.(operation);
  return operation;
}
