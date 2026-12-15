// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { noteUnstoredReadGraphMark } from './mark-journal.js';
import { endReadGraphFences } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { nextReadGraphState, readGraphStateCompareAndSet, readGraphStateMarkDirty, type ReadGraphStateRow } from './state.js';
import { readStoredReadGraphRow } from './stored-state.js';

/** Under the target locks, retire registry fences and invalidate local rows.
 * The returned operations fence externally created rows in the write itself. */
export function bulkInvalidationUnderLock(runtime: ReadGraphBackendRuntime, graphs: readonly string[]): string[] {
  if (!graphs.length) return [];
  endReadGraphFences(runtime, graphs);
  for (const graph of graphs) {
    const row = runtime.mirror.get(graph);
    if (row && row.state !== 'dirty') runtime.mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
  }
  return graphs.map(readGraphStateMarkDirty);
}

/** A dirty mirror row may be one mark ahead of a ready stored row. */
export function noteUnstoredDirtyMark(runtime: ReadGraphBackendRuntime, row: ReadGraphStateRow): void {
  noteUnstoredReadGraphMark(runtime, row.readGraph, row.state === 'dirty' ? row.generation - 1 : row.generation);
}

/**
 * Caller holds the graph lock. Take it out of service before attempting storage,
 * and keep it out if storage fails or the expected row has moved. A retry after
 * an unknown write must mark whatever row is stored, even if the mirror is dirty.
 */
export async function markReadGraphDirtyUnderLock(
  runtime: ReadGraphBackendRuntime,
  store: TripleStore,
  expected: ReadGraphStateRow,
  options: QueryOptions,
  from: 'expected' | 'stored' = 'expected',
): Promise<{ readonly stored: true } | { readonly stored: false; readonly error: unknown }> {
  endReadGraphFences(runtime, [expected.readGraph]);
  const dirty = expected.state === 'dirty' ? expected : nextReadGraphState(expected, { kind: 'mark-dirty' })!;
  runtime.mirror.set(dirty);
  let journal = expected;
  try {
    if (!store.update) throw new Error('The read-graph adapter has no update()');
    await store.update(from === 'stored'
      ? readGraphStateMarkDirty(expected.readGraph)
      : readGraphStateCompareAndSet(expected, dirty), options);
    const result = await readStoredReadGraphRow(store, expected.readGraph, options);
    if (!result.damaged && result.row?.state === 'dirty') return { stored: true };
    // A successful UPDATE can be a no-op after a compare-and-set loses. Do not
    // report the mark as stored or let a restart serve that newer ready row.
    if (result.row?.state === 'ready') journal = result.row;
    throw new Error('The read-graph dirty mark did not read back as dirty');
  } catch (error) {
    noteUnstoredDirtyMark(runtime, journal);
    return { stored: false, error };
  }
}
