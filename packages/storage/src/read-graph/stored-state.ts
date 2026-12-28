// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { readGraphLifecycleState, type ReadGraphStateRow } from './state.js';
import { readStoredReadGraphSnapshot } from './stored-snapshot.js';

/**
 * The stored lifecycle of one read graph, read below the layer. `damaged` when its
 * row is damaged or misplaced.
 */
export async function readStoredReadGraphRow(
  store: TripleStore,
  readGraph: string,
  options: QueryOptions = {},
): Promise<{ readonly row: ReadGraphStateRow | undefined; readonly damaged: boolean }> {
  const stored = await readStoredReadGraphSnapshot(readGraph, sparql => store.query(sparql, options));
  if (!stored) throw new Error('A read-graph state read expected bindings');
  return { row: stored.row && readGraphLifecycleState(stored.row), damaged: stored.damaged };
}
