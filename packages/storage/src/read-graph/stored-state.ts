// SPDX-License-Identifier: Apache-2.0
import { isReadGraphStateGraph } from '../graph-enumeration-visibility.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { parseReadGraphStateRows, readGraphStateRowQuery, type ReadGraphStateRow } from './state.js';

/**
 * The stored row of one read graph, read below the layer. `damaged` when its
 * row is damaged or misplaced.
 */
export async function readStoredReadGraphRow(
  store: TripleStore,
  readGraph: string,
  options: QueryOptions = {},
): Promise<{ readonly row: ReadGraphStateRow | undefined; readonly damaged: boolean }> {
  const result = await store.query(readGraphStateRowQuery(readGraph), options);
  if (result.type !== 'bindings') throw new Error('A read-graph state read expected bindings');
  const bindings = result.bindings.filter((binding) => binding.readGraph === readGraph
    && binding.stateGraph !== undefined && isReadGraphStateGraph(binding.stateGraph));
  const { rows, damaged } = parseReadGraphStateRows(bindings);
  return { row: rows[0], damaged: damaged.length > 0 };
}

