// SPDX-License-Identifier: Apache-2.0
import type { AsyncLocalStorage } from 'node:async_hooks';

/** A caller may stop waiting before transport or provider work retires. */
type PhysicalOwner = (operation: Promise<unknown>) => void;
// The browser UI imports abort-boundary. Only the node agent opens a scope.
let ownership: AsyncLocalStorage<PhysicalOwner | undefined> | undefined;

export function withPhysicalWork<T>(owner: PhysicalOwner | undefined, run: () => T): T {
  if (!ownership) {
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
