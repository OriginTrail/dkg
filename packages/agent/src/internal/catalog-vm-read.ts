// SPDX-License-Identifier: Apache-2.0
import { withMaterializationLock } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

// Catalog signing holds the VM writer lock to keep the confirmed content
// stable. Recovery can use that same read interval for its named lifecycle
// stamp, which only changes the name's metadata. Never join a VM mutation.
type Readers = Set<Promise<unknown>>;
const windows = new WeakMap<TripleStore, Map<string, Readers>>();
const key = (graph: string, ual: string) => JSON.stringify([graph, ual]);

export function withCatalogVmRead<T>(
  store: TripleStore, graph: string, ual: string, sign: () => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  return withMaterializationLock(graph, ual, async () => {
    const active = windows.get(store) ?? new Map<string, Readers>();
    windows.set(store, active);
    const id = key(graph, ual);
    const readers: Readers = new Set();
    active.set(id, readers);
    try {
      return await sign();
    } finally {
      // Close admission before draining. No subsequent VM writer can enter
      // between a joined confirmation check and its completed lifecycle write.
      active.delete(id);
      await Promise.allSettled(readers);
    }
  }, { signal });
}

export async function withRecoveryVmRead(
  store: TripleStore, graph: string, ual: string, stamp: () => Promise<void>,
  options: { signal?: AbortSignal; onBusy: () => never },
): Promise<void> {
  const readers = windows.get(store)?.get(key(graph, ual));
  if (!readers) return withMaterializationLock(graph, ual, stamp, options);
  return joinRead(readers, async () => {
    options.signal?.throwIfAborted();
    return stamp();
  });
}

async function joinRead<T>(readers: Readers, read: () => Promise<T>): Promise<T> {
  const work = Promise.resolve().then(read);
  readers.add(work);
  try { return await work; } finally { readers.delete(work); }
}

// Check an already-materialized version without waiting for a catalog signature.
// A missing or older version must still be rechecked under the writer lock.
export async function alreadyCurrentDuringSigning(
  store: TripleStore, graph: string, ual: string, check: () => Promise<boolean>,
): Promise<boolean> {
  const readers = windows.get(store)?.get(key(graph, ual));
  return readers ? joinRead(readers, check) : false;
}
