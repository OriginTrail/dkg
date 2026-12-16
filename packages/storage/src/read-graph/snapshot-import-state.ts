// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { ReadGraphWriteTracker, type ReadGraphBackendRuntime } from './runtime.js';
import { importReadGraphs, type ReadGraphWrite } from './write-plan.js';

/** Small imports keep ordinary incremental maintenance. */
export const READ_GRAPH_IMPORT_INCREMENTAL_WRITES = 16;
interface ImportScope {
  readonly runtime: ReadGraphBackendRuntime;
  readonly contextGraphId: string;
  readonly pending: ReadGraphWriteTracker;
  readonly held: Set<string>;
  active: boolean;
  writes: number;
  dispatched: boolean;
}
const SCOPES = new AsyncLocalStorage<readonly ImportScope[]>();
const HELD = new WeakMap<ReadGraphBackendRuntime, Map<string, number>>();

export function isReadGraphSnapshotImportHeld(runtime: ReadGraphBackendRuntime, readGraph: string): boolean {
  return (HELD.get(runtime)?.get(readGraph) ?? 0) > 0;
}

/** The outermost import of this graph owns its writes and one completion wake. */
export async function runReadGraphSnapshotImport<T>(runtime: ReadGraphBackendRuntime, contextGraphId: string,
  work: () => Promise<T>, onWritesSettled: () => void): Promise<T> {
  const parents = SCOPES.getStore() ?? [];
  if (parents.some(scope => scope.active && scope.runtime === runtime && scope.contextGraphId === contextGraphId)) return work();
  const scope: ImportScope = { runtime, contextGraphId, pending: new ReadGraphWriteTracker(), held: new Set(), active: true, writes: 0, dispatched: false };
  try {
    return await SCOPES.run([scope, ...parents], work);
  } finally {
    scope.active = false;
    // A caller may throw while writes it started are still settling. Never lift
    // a build hold before those mutations (including indeterminate ones) drain.
    await scope.pending.settled();
    const counts = HELD.get(runtime);
    for (const graph of scope.held) {
      const left = (counts?.get(graph) ?? 1) - 1;
      if (left > 0) counts!.set(graph, left);
      else counts?.delete(graph);
    }
    if (counts?.size === 0) HELD.delete(runtime);
    if (scope.dispatched) onWritesSettled();
  }
}

export interface ReadGraphImportWrite {
  readonly readGraphs: readonly string[];
  readonly bulk: boolean;
  dispatched(): void;
  hold(graphs: readonly string[]): void;
}

/** Observe actual writes, not recovery statistics that also count already-held assets. */
export function withReadGraphImportWrite<T>(runtime: ReadGraphBackendRuntime, write: ReadGraphWrite,
  work: (importWrite?: ReadGraphImportWrite) => Promise<T>): Promise<T> {
  for (const scope of SCOPES.getStore() ?? []) {
    if (!scope.active || scope.runtime !== runtime) continue;
    const readGraphs = importReadGraphs(scope.contextGraphId, write);
    if (readGraphs.length === 0) continue;
    const operation = work({
      readGraphs, bulk: ++scope.writes > READ_GRAPH_IMPORT_INCREMENTAL_WRITES,
      dispatched: () => { scope.dispatched = true; },
      hold: graphs => {
        const counts = HELD.get(runtime) ?? new Map<string, number>();
        HELD.set(runtime, counts);
        for (const graph of graphs) {
          if (!scope.held.has(graph)) {
            scope.held.add(graph);
            counts.set(graph, (counts.get(graph) ?? 0) + 1);
          }
        }
      },
    });
    return scope.pending.track(operation);
  }
  return work();
}
