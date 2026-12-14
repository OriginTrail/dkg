// SPDX-License-Identifier: Apache-2.0

/**
 * Bringing the runtime's registry of a context graph up to what is stored,
 * for the jobs that build read graphs (`./rebuild.ts`), which mark the read
 * graphs a changed registry leaves behind.
 */

import { parseReadGraphIri } from '@origintrail-official/dkg-core';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import type { QueryOptions } from '../triple-store.js';
import { ReadGraphJobError } from './job-error.js';
import { readGraphLayerOf } from './read-graph-store.js';
import type { ReadGraphJobContext } from './rebuild.js';
import { readReadGraphRegistryFacts, registrySnapshotOfFacts, sameRegistry, type ReadGraphRegistryFact } from './registry-recognition.js';
import { recordReadGraphRegistry } from './registry-record.js';
import type { InMemoryReadGraphStateMirror } from './runtime.js';
import { nextReadGraphState } from './state.js';

/**
 * Bring the runtime's registry of a context graph up to what is stored,
 * holding no lock on entry. The facts are read without locks, then installed,
 * snapshot and facts, under the locks of every read graph of the context
 * graph with a row: the locks the layer takes for every write that may change
 * the registry. If the cache changed meanwhile, the facts read are older than
 * that change, and they are read again. When the cache held another snapshot,
 * every one of those read graphs is marked dirty, by `markHeld` under the
 * locks held, before the new one is installed: the layer maintained it under
 * the old membership, and nothing may be built or served from the two mixed.
 * Facts that changed under the same membership are installed the same way,
 * without marks: the layer predicts later writes from them. The registry it
 * ends with is recorded (`./registry-record.ts`) before it returns, so nothing
 * is built under a registry that a start-up would not find recorded. Returns
 * whether the cached snapshot changed.
 */
export async function refreshReadGraphRegistryMarking(
  context: ReadGraphJobContext,
  contextGraphId: string,
  options: QueryOptions,
  markHeld: (readGraph: string) => Promise<unknown>,
): Promise<boolean> {
  const layer = readGraphLayerOf(context.store);
  if (!layer) throw new ReadGraphJobError('This store has no read-graph layer');
  const runtime = layer.runtime;
  const target = readGraphPartitionMaintenanceStore(context.store);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const version = runtime.registries.version(contextGraphId);
    const facts = await readReadGraphRegistryFacts(target, contextGraphId, options);
    const fresh = registrySnapshotOfFacts(contextGraphId, facts);
    const cached = runtime.registries.get(contextGraphId);
    const changed = cached !== undefined && !sameRegistry(cached, fresh);
    // The same membership can come from other facts, and the layer predicts later writes from the facts.
    const cachedFacts = runtime.registries.facts(contextGraphId);
    if (cached !== undefined && !changed && cachedFacts !== undefined && sameFacts(cachedFacts, facts)) {
      await recordReadGraphRegistry(target, runtime, fresh, options, context.dataDir);
      return false;
    }
    const affected = runtime.mirror.rows().map((row) => row.readGraph)
      .filter((readGraph) => parseReadGraphIri(readGraph)?.scope.contextGraphId === contextGraphId);
    const installed = await runtime.locks.withLocks(affected, async () => {
      if (runtime.registries.version(contextGraphId) !== version) return false;
      if (changed) await markAllDirtyHeld(runtime.mirror, affected, markHeld);
      runtime.registries.set(fresh, facts);
      // After the marks: every ready row of the context graph follows this registry.
      await recordReadGraphRegistry(target, runtime, fresh, options, context.dataDir);
      return true;
    });
    if (installed) return changed;
  }
  throw new ReadGraphJobError(`The registry of ${contextGraphId} kept changing while it was read`);
}

/**
 * Mark read graphs dirty under the locks the caller holds. Every ready one leaves service in the mirror before any
 * mark is sent, so one the store refuses leaves none serving. The first failure is thrown once all were tried.
 */
async function markAllDirtyHeld(
  mirror: InMemoryReadGraphStateMirror,
  readGraphs: readonly string[],
  markHeld: (readGraph: string) => Promise<unknown>,
): Promise<void> {
  for (const row of readGraphs.map((readGraph) => mirror.get(readGraph))) if (row?.state === 'ready') mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
  let failure: { readonly error: unknown } | undefined;
  for (const readGraph of readGraphs) {
    try {
      await markHeld(readGraph);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

/** Two lists of registry facts hold the same facts, in any order. */
function sameFacts(left: readonly ReadGraphRegistryFact[], right: readonly ReadGraphRegistryFact[]): boolean {
  const keys = (facts: readonly ReadGraphRegistryFact[]) => new Set(facts.map((fact) => JSON.stringify([fact.graph, fact.subject, fact.predicate, fact.object])));
  const [a, b] = [keys(left), keys(right)];
  return a.size === b.size && [...b].every((key) => a.has(key));
}
