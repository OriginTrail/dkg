// SPDX-License-Identifier: Apache-2.0

// Each listing admission owns a fresh deadline signal. Store decorators
// forward it as usual. Unrelated reads in the same async context stay separate.
const scopes = new WeakMap<AbortSignal, Promise<void>[]>();

export async function withWorkerReadDrain<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  if (scopes.has(signal)) return read();
  const pending: Promise<void>[] = [];
  scopes.set(signal, pending);
  try {
    return await read();
  } finally {
    scopes.delete(signal);
    await Promise.all(pending);
  }
}

/** Called at dispatch, after any respawn wait. Only a reply, exit or failed post retires the operation. */
export function registerWorkerRead(signal?: AbortSignal): (() => void) | undefined {
  const pending = signal && scopes.get(signal);
  if (!pending) return;
  let retire!: () => void;
  pending.push(new Promise<void>(done => { retire = done; }));
  return retire;
}
