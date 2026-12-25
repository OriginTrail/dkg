// SPDX-License-Identifier: Apache-2.0
import { resolveWithinAbort } from './abort-boundary.js';
import type { AsyncLocalStorage } from 'node:async_hooks';

/** A caller may stop waiting before transport or provider work retires. */
type PhysicalOwner = (operation: Promise<unknown>) => void;
let ownership: AsyncLocalStorage<PhysicalOwner | undefined> | undefined;

export function withPhysicalWork<T>(owner: PhysicalOwner | undefined, run: () => T): T {
  if (!ownership) {
    if (typeof process === 'undefined' || !process.getBuiltinModule) return run();
    const { AsyncLocalStorage } = process.getBuiltinModule('node:async_hooks');
    ownership = new AsyncLocalStorage<PhysicalOwner | undefined>();
  }
  return ownership.run(owner, run);
}

export function activePhysicalOwner(): PhysicalOwner | undefined { return ownership?.getStore(); }

export function trackPhysical<T>(work: Promise<T>): Promise<T> {
  activePhysicalOwner()?.(work);
  return work;
}

export function resolveOwnedWithinAbort<T>(
  work: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal,
): Promise<T | null> {
  return resolveWithinAbort(child => trackPhysical(work(child)), signal);
}

export interface TrackedOperation<T> {
  readonly result: Promise<T>;
  readonly retirement: Promise<void>;
}

/** A waiter can be cancelled before a send, dependent lookup or RPC retires. */
export class PhysicalWork {
  private readonly pending = new Set<Promise<unknown>>();
  get runs(): ReadonlySet<Promise<unknown>> { return this.pending; }
  readonly track = <T>(operation: Promise<T>): Promise<T> => {
    this.pending.add(operation);
    const done = () => this.pending.delete(operation);
    void operation.then(done, done);
    return operation;
  };
  /** Share only the drain promise with callers, including work registered after dispatch. */
  static start<T>(run: () => Promise<T>): TrackedOperation<T> {
    const scope = new PhysicalWork();
    return scope.operation(scope.run(run));
  }
  run<T>(run: () => T): T { return withPhysicalWork(this.track, run); }
  operation<T>(result: Promise<T>, onRetired?: () => void): TrackedOperation<T> {
    // Release synchronously in the result reaction when work is already
    // drained so a dependent read can immediately use the last free slot.
    const retire = () => this.pending.size === 0 ? onRetired?.() : this.drain().then(onRetired);
    return { result, retirement: result.then(retire, retire) };
  }
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}
