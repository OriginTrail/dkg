// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions, TripleStore } from '../triple-store.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { parseReadGraphStateRows, readGraphStateRowQuery, servingReadGraphGeneration } from './state.js';

/** Adopt another process's ready generation without undoing this process's dirty/building fences. */
export async function refreshReadyReadGraphState(
  store: TripleStore, runtime: ReadGraphBackendRuntime, readGraph: string, options?: QueryOptions,
): Promise<void> {
  await runtime.locks.withLocks([readGraph], async () => {
    const before = runtime.mirror.get(readGraph);
    if (before?.state !== 'ready') return;
    const result = await store.query(readGraphStateRowQuery(readGraph), options);
    options?.signal?.throwIfAborted();
    // Identity changes and recovery can fence the mirror synchronously, outside this lock.
    if (runtime.mirror.get(readGraph) !== before || result.type !== 'bindings') return;
    const { rows, damaged } = parseReadGraphStateRows(result.bindings);
    const stored = rows.find(row => row.readGraph === readGraph);
    if (damaged.length || servingReadGraphGeneration(stored) === undefined) return;
    runtime.mirror.set(stored!);
  });
}
