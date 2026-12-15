// SPDX-License-Identifier: Apache-2.0
import type { QueryResult } from '../triple-store.js';
import { isReadGraphStateGraph } from '../graph-enumeration-visibility.js';
import { parseReadGraphStateRows, readGraphStateRowQuery, type ReadGraphStoredStateRow } from './state.js';

/** One storage-owned decode boundary; callers keep their read lane and non-bindings policy. */
export async function readStoredReadGraphSnapshot(
  readGraph: string, read: (sparql: string) => Promise<QueryResult>,
): Promise<{ readonly row: ReadGraphStoredStateRow | undefined; readonly damaged: boolean } | undefined> {
  const result = await read(readGraphStateRowQuery(readGraph));
  if (result.type !== 'bindings') return undefined;
  const bindings = result.bindings.filter(binding => binding.readGraph === readGraph
    && binding.stateGraph !== undefined && isReadGraphStateGraph(binding.stateGraph));
  const { rows, damaged } = parseReadGraphStateRows(bindings);
  return { row: rows[0], damaged: damaged.length > 0 };
}
