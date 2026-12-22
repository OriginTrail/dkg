// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';

// Storage decorators may compose cancellation signals. The read scope follows
// the operation through dispatch independently of its cancellation strategy.
const scopes = new AsyncLocalStorage<{ open: boolean; pending: Promise<void>[] }>();

export async function withWorkerReadDrain<T>(read: () => Promise<T>): Promise<T> {
  const scope = { open: true, pending: [] as Promise<void>[] };
  try {
    return await scopes.run(scope, read);
  } finally {
    scope.open = false;
    await Promise.all(scope.pending);
  }
}

/** Called at dispatch, after any respawn wait. Retired by reply, exit or failed post. */
export function registerWorkerRead(): (() => void) | undefined {
  const scope = scopes.getStore();
  if (!scope?.open) return;
  let retire!: () => void;
  scope.pending.push(new Promise<void>(done => { retire = done; }));
  return retire;
}
