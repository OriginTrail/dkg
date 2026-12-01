// SPDX-License-Identifier: Apache-2.0
import { parseReadGraphIri } from '@origintrail-official/dkg-core';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import type { ReadGraphStore } from './read-graph-store.js';
import { parseReadGraphStateRows, readGraphStateRowQuery, servingReadGraphGeneration } from './state.js';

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
  const { refreshReadGraphRegistry } = await import('./rebuild.js');
  await refreshReadGraphRegistry({ store: layer, signal: options?.signal, source: options?.source }, key.scope.contextGraphId);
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
  const result = await store.query(readGraphStateRowQuery(readGraph), options);
  options?.signal?.throwIfAborted();
  if (result.type !== 'bindings') return undefined;
  const { rows, damaged } = parseReadGraphStateRows(result.bindings);
  const stored = rows.find(row => row.readGraph === readGraph);
  return damaged.length || servingReadGraphGeneration(stored) === undefined ? undefined : stored;
}
