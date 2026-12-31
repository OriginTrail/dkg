// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { noteUnstoredReadGraphMark } from './mark-journal.js';
import { endReadGraphFences } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { logReadGraphsMarkedDirty } from './service-log.js';
import { nextReadGraphState, readGraphStateCompareAndSet, readGraphStateMarkDirty, type ReadGraphStateRow } from './state.js';
import { readStoredReadGraphRow } from './stored-state.js';

/** Invalidate local rows under the target locks, and log why. Always send the corresponding
 * stored marks, including for rows another process published after startup. */
export function dirtyMarksUnderLock(runtime: ReadGraphBackendRuntime, graphs: readonly string[], reason: string) {
  logReadGraphsMarkedDirty(runtime, graphs, reason);
  endReadGraphFences(runtime, graphs);
  return graphs.map(readGraph => {
    const row = runtime.mirror.get(readGraph);
    if (row && row.state !== 'dirty') runtime.mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
    return { row, update: readGraphStateMarkDirty(readGraph) };
  });
}

/** A dirty mirror row may be one mark ahead of a ready stored row. */
export function noteUnstoredDirtyMark(runtime: ReadGraphBackendRuntime, row: ReadGraphStateRow): void {
  noteUnstoredReadGraphMark(runtime, row.readGraph, row.state === 'dirty' ? row.generation - 1 : row.generation);
}

/**
 * Caller holds the graph lock. Take it out of service before attempting storage,
 * and keep it out if storage fails or the expected row has moved. A retry after
 * an unknown write must mark whatever row is stored, even if the mirror is dirty.
 * The mark is logged with `reason`; a caller that logs it itself gives none.
 */
export async function markReadGraphDirtyUnderLock(
  runtime: ReadGraphBackendRuntime,
  store: TripleStore,
  expected: ReadGraphStateRow,
  options: QueryOptions,
  from: 'expected' | 'stored' = 'expected',
  reason?: string,
): Promise<{ readonly stored: true } | { readonly stored: false; readonly error: unknown }> {
  if (reason !== undefined) logReadGraphsMarkedDirty(runtime, [expected.readGraph], reason);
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
