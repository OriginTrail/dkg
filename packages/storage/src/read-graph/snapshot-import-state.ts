// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  MemoryLayer, compareCodePoint, contextGraphDataGraphUri, readGraphIri, readScope, validateSubGraphName,
} from '@origintrail-official/dkg-core';
import { endReadGraphFences } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { nextReadGraphState, readGraphStateMarkDirty } from './state.js';
import { readGraphWriteGraphs, type ReadGraphWrite } from './write-plan.js';

/** Small imports keep ordinary incremental maintenance. */
export const READ_GRAPH_IMPORT_INCREMENTAL_WRITES = 16;
interface ImportScope {
  readonly runtime: ReadGraphBackendRuntime;
  readonly contextGraphId: string;
  readonly pending: Set<Promise<unknown>>;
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
  const scope: ImportScope = { runtime, contextGraphId, pending: new Set(), held: new Set(), active: true, writes: 0, dispatched: false };
  try {
    return await SCOPES.run([scope, ...parents], work);
  } finally {
    scope.active = false;
    // A caller may throw while writes it started are still settling. Never lift
    // a build hold before those mutations (including indeterminate ones) drain.
    await Promise.allSettled(scope.pending);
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
  /** Called only under every candidate lock; returns the same-request durable fences. */
  markDirty(): readonly string[];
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
      markDirty: () => {
        endReadGraphFences(runtime, readGraphs);
        const counts = HELD.get(runtime) ?? new Map<string, number>();
        HELD.set(runtime, counts);
        for (const graph of readGraphs) {
          if (!scope.held.has(graph)) {
            scope.held.add(graph);
            counts.set(graph, (counts.get(graph) ?? 0) + 1);
          }
          const row = runtime.mirror.get(graph);
          if (row && row.state !== 'dirty') runtime.mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
        }
        // These indexed operations also fence rows another process created,
        // even where this runtime has never seen them. No local mirror is proof
        // that the backend holds no ready read graph.
        return readGraphs.map(readGraphStateMarkDirty);
      },
    });
    scope.pending.add(operation);
    void operation.then(() => scope.pending.delete(operation), () => scope.pending.delete(operation));
    return operation;
  }
  return work();
}

/** Conservative root/subgraph candidates, derived without a process-local registry. */
function importReadGraphs(contextGraphId: string, write: ReadGraphWrite): string[] {
  const prefix = `${contextGraphDataGraphUri(contextGraphId)}/`;
  const graphs = new Set<string>();
  for (const graph of readGraphWriteGraphs(write)) {
    if (!graph.startsWith(prefix)) continue;
    const parts = graph.slice(prefix.length).split('/');
    const layerAt = parts.indexOf('_shared_memory');
    if (layerAt !== 0 && (layerAt !== 1 || !validateSubGraphName(parts[0]!).valid)) continue;
    graphs.add(readGraphIri({ scope: readScope(contextGraphId), layer: MemoryLayer.SharedWorkingMemory }));
    if (layerAt === 1) graphs.add(readGraphIri({ scope: readScope(contextGraphId, parts[0]!), layer: MemoryLayer.SharedWorkingMemory }));
  }
  return [...graphs].sort(compareCodePoint);
}
