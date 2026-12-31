// SPDX-License-Identifier: Apache-2.0

/**
 * Registry fences. Where only a read after a registry write tells what it
 * changed, the layer takes the ready read graphs of the write's context graphs
 * out of service until that read, in the backend's mirror only: no query
 * takes a union that the store's new registry may no longer give. The stored
 * rows stay `ready`, and every write goes on being maintained under the cached
 * registry. So the read that finds a read graph with the membership it was
 * fenced under puts it back in service as it is, with nothing rebuilt.
 *
 * When that read fails, the fences stay and the registry is unread
 * ({@link isRegistryUnread}): its read graphs are paused until a later read
 * succeeds, by the next write that may change the registry or by the builder.
 * Until then nothing says that their contents are wrong, so they are not
 * marked dirty. One whose build ends meanwhile is published, and paused too.
 * The registry is unread as well while a write that got no answer may still
 * change it: a read counts only once the store has shown, by the updates it
 * answers after that write, that it is done with it
 * (`./registry-reconciliation.ts`).
 *
 * Any other change of a fenced row ends its fence, an explicit dirty mark
 * above all, and that read graph stays out of service. So does one with
 * another membership by then: the refresh that moved it marks it, as does the
 * installation of a working-memory identity rule that gives it other drafts.
 */

import { parseReadGraphIri } from '@origintrail-official/dkg-core';
import { readGraphMembership } from './membership.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { isReadGraphSnapshotImportHeld } from './snapshot-import-state.js';
import { nextReadGraphState, type ReadGraphStateRow } from './state.js';

/** A ready read graph taken out of service in the mirror. */
interface ReadGraphFence {
  /** The ready row it was, and is in the store. */
  readonly row: ReadGraphStateRow;
  /** The very row the mirror holds while the fence stands: any other change of the row replaces it. */
  readonly held: ReadGraphStateRow;
  /** What it was the union of then; `undefined` when its registry was not known. */
  readonly membership: string | undefined;
}

/** The fences set on each backend's read graphs and not lifted, by read graph. */
const FENCES = new WeakMap<ReadGraphBackendRuntime, Map<string, ReadGraphFence>>();

/** Take the ready ones of `readGraphs` out of service, in the mirror only. Returns them. */
export function fenceReadGraphs(runtime: ReadGraphBackendRuntime, readGraphs: readonly string[]): string[] {
  return readGraphs.filter((readGraph) => {
    const row = runtime.mirror.get(readGraph);
    if (row?.state !== 'ready') return false;
    runtime.mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
    let fences = FENCES.get(runtime);
    if (!fences) FENCES.set(runtime, fences = new Map());
    fences.set(readGraph, { row, held: runtime.mirror.get(readGraph)!, membership: membershipOf(runtime, readGraph) });
    return true;
  });
}

/**
 * Lift the fences on `readGraphs`, under their locks, once the registry cached
 * now is the one the store holds. Each read graph the mirror still holds as
 * fenced, and whose membership is the one it was fenced under, is in service
 * again. Returns those; any other stays out of service.
 */
export function liftReadGraphFences(runtime: ReadGraphBackendRuntime, readGraphs: readonly string[]): string[] {
  return readGraphs.filter((readGraph) => {
    const fence = FENCES.get(runtime)?.get(readGraph);
    if (!fence) return false;
    endReadGraphFences(runtime, [readGraph]);
    if (runtime.mirror.get(readGraph) !== fence.held) return false;
    if (fence.membership === undefined || fence.membership !== membershipOf(runtime, readGraph)) return false;
    runtime.mirror.set(fence.row);
    return true;
  });
}

/** End the fences on `readGraphs`: they were marked dirty, and stay out of service. */
export function endReadGraphFences(runtime: ReadGraphBackendRuntime, readGraphs: Iterable<string>): void {
  for (const readGraph of readGraphs) FENCES.get(runtime)?.delete(readGraph);
}

/**
 * End every fence on the runtime's read graphs, as when its store went back
 * to an earlier state: none of the rows the fences saved may come back into
 * service.
 */
export function endAllReadGraphFences(runtime: ReadGraphBackendRuntime): void {
  FENCES.delete(runtime);
}

/**
 * Whether a context graph's registry is to be read before its read graphs serve:
 * a write may have changed it since it was last read, or may still change it.
 * The cache keeps the snapshot that writes are maintained by.
 */
export function isRegistryUnread(runtime: ReadGraphBackendRuntime, contextGraphId: string): boolean {
  return runtime.registries.get(contextGraphId) !== undefined && runtime.registries.isUnread(contextGraphId);
}

/** Whether a fence holds a read graph out of service, with no other change of its row since. */
export function isReadGraphFenced(runtime: ReadGraphBackendRuntime, readGraph: string): boolean {
  const fence = FENCES.get(runtime)?.get(readGraph);
  return fence !== undefined && runtime.mirror.get(readGraph) === fence.held;
}

/** Whether a read graph is out of service only because its registry is unread. */
export function isReadGraphPaused(runtime: ReadGraphBackendRuntime, readGraph: string): boolean {
  const contextGraphId = parseReadGraphIri(readGraph)?.scope.contextGraphId;
  return contextGraphId !== undefined && isReadGraphFenced(runtime, readGraph) && isRegistryUnread(runtime, contextGraphId);
}

/** Fence a read graph that became ready while its registry is unread. Returns it when it did. */
export function pauseWhileRegistryUnread(runtime: ReadGraphBackendRuntime, readGraph: string): string[] {
  const contextGraphId = parseReadGraphIri(readGraph)?.scope.contextGraphId;
  return contextGraphId !== undefined && isRegistryUnread(runtime, contextGraphId) ? fenceReadGraphs(runtime, [readGraph]) : [];
}

/** Whether a build of a read graph has to wait: for an import of its members, or for its registry to be read. */
export function isReadGraphBuildDeferred(runtime: ReadGraphBackendRuntime, readGraph: string): boolean {
  return isReadGraphSnapshotImportHeld(runtime, readGraph) || isReadGraphPaused(runtime, readGraph);
}

/** A read graph's membership under the cached registry and the runtime's identity rule, to compare. */
function membershipOf(runtime: ReadGraphBackendRuntime, readGraph: string): string | undefined {
  const key = parseReadGraphIri(readGraph);
  const registry = key && runtime.registries.get(key.scope.contextGraphId);
  return registry && JSON.stringify(readGraphMembership(key, registry, runtime.workingMemoryIdentity));
}
