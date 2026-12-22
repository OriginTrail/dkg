// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

/** A caller may stop waiting before transport or provider work retires. */
type PhysicalOwner = (operation: Promise<unknown>) => void;
const ownership = new AsyncLocalStorage<PhysicalOwner | undefined>();

export function withPhysicalWork<T>(owner: PhysicalOwner | undefined, run: () => T): T {
  return ownership.run(owner, run);
}

export function activePhysicalOwner(): PhysicalOwner | undefined { return ownership.getStore(); }

export function trackPhysical<T>(work: Promise<T>): Promise<T> {
  activePhysicalOwner()?.(work);
  return work;
}
