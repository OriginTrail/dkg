// SPDX-License-Identifier: Apache-2.0
import { parseReadGraphIri } from '@origintrail-official/dkg-core';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import type { ReadGraphStore } from './read-graph-store.js';
import { reconcileReadGraphRegistry } from './registry-reconciliation.js';
import { servingReadGraphGeneration } from './state.js';
import { readStoredReadGraphSnapshot } from './stored-snapshot.js';

/** Adopt another process's ready generation without undoing this process's dirty/building fences. */
export async function refreshReadyReadGraphState(
  layer: ReadGraphStore, readGraph: string, options?: QueryOptions,
): Promise<void> {
  const { innerStore: store, runtime } = layer;
  const key = parseReadGraphIri(readGraph);
  if (!key || runtime.mirror.get(readGraph)?.state !== 'ready') return;
  const candidate = await storedReadyRow(store, readGraph, options);
  if (!candidate) return;
  // Reconcile under every affected read-graph lock before adopting a ready row.
  // A changed membership needs a local rebuild: writes through our stale registry
  // may already have escaped maintenance, even after the external build finished.
  await reconcileReadGraphRegistry({ store, runtime, options }, key.scope.contextGraphId);
  await runtime.locks.withLocks([readGraph], async () => {
    const before = runtime.mirror.get(readGraph);
    if (before?.state !== 'ready') return;
    const stored = await storedReadyRow(store, readGraph, options);
    // A registry read must belong to the generation we adopt. Another process
    // can register and rebuild while that read is in flight, outside our locks.
    if (runtime.mirror.get(readGraph) !== before || stored?.generation !== candidate.generation) return;
    runtime.mirror.set(stored!);
  });
}

async function storedReadyRow(store: TripleStore, readGraph: string, options?: QueryOptions) {
  const snapshot = await readStoredReadGraphSnapshot(readGraph, sparql => store.query(sparql, options));
  options?.signal?.throwIfAborted();
  return !snapshot || snapshot.damaged || servingReadGraphGeneration(snapshot.row) === undefined ? undefined : snapshot.row;
}
