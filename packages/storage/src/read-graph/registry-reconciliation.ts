// SPDX-License-Identifier: Apache-2.0
import { parseReadGraphIri } from '@origintrail-official/dkg-core';
import { ReadGraphLifecycle, ReadGraphJobError, type ReadGraphLifecycleContext } from './lifecycle.js';
import { endReadGraphFences, liftReadGraphFences } from './registry-fences.js';
import { readReadGraphRegistryFacts, registrySnapshotOfFacts, sameRegistry, type ReadGraphRegistryFact } from './registry-recognition.js';
import { readGraphMembershipDiffers, recordReadGraphRegistry } from './registry-record.js';
import type { InMemoryReadGraphStateMirror } from './runtime.js';
import { REGISTRY_CHANGED, logReadGraphsMarkedDirty, logReadGraphsResumed } from './service-log.js';
import { nextReadGraphState } from './state.js';

/**
 * Bring the runtime's registry of a context graph up to what is stored,
 * holding no lock on entry. The facts are read without locks, then installed,
 * snapshot and facts, under the locks of every read graph of the context
 * graph with a row: the locks the layer takes for every write that may change
 * the registry. If the cache changed meanwhile, the facts read are older than
 * that change, and they are read again. When the cache held another snapshot,
 * each of those read graphs whose membership it moves is marked dirty before
 * the new one is installed: the layer maintained it under the old membership,
 * and nothing may be built or served from the two mixed. A row created while
 * the locks were awaited or the marks ran is not under them, and its build may
 * have taken the old membership: the attempt is repeated with it. Facts that
 * changed under the same membership are installed the same way, without marks:
 * the layer predicts later writes from them. The read graphs an unread
 * registry paused (`./registry-fences.ts`) come back into service with the
 * install, the marked ones apart. The registry it ends with is recorded
 * (`./registry-record.ts`) before it returns, so nothing is built under a
 * registry that a start-up would not find recorded. Returns whether the cached
 * snapshot changed.
 */
export async function reconcileReadGraphRegistry(context: ReadGraphLifecycleContext, contextGraphId: string): Promise<boolean> {
  const { runtime, store: target, options = {} } = context;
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
    const affected = readGraphsWithRows(runtime.mirror, contextGraphId);
    const installed = await runtime.locks.withLocks(affected, async () => {
      if (runtime.registries.version(contextGraphId) !== version) return false;
      if (changed) await markAllDirtyHeld(context, affected.filter((readGraph) =>
        readGraphMembershipDiffers(parseReadGraphIri(readGraph)!, cached, fresh, runtime.workingMemoryIdentity)));
      // No await from this check to the install and the lift: a row created after it takes its membership from the new
      // snapshot, and one created before it, published and paused by now, is among those put back.
      const locked = new Set(affected);
      if (readGraphsWithRows(runtime.mirror, contextGraphId).some((readGraph) => !locked.has(readGraph))) return false;
      runtime.registries.set(fresh, facts);
      logReadGraphsResumed(liftReadGraphFences(runtime, affected));
      // After the marks: every ready row of the context graph follows this registry.
      await recordReadGraphRegistry(target, runtime, fresh, options, context.dataDir);
      return true;
    });
    if (installed) return changed;
  }
  throw new ReadGraphJobError(`The registry of ${contextGraphId} kept changing while it was read`);
}

/** The read graphs of a context graph with a row in the mirror. */
function readGraphsWithRows(mirror: InMemoryReadGraphStateMirror, contextGraphId: string): string[] {
  return mirror.rows().map((row) => row.readGraph)
    .filter((readGraph) => parseReadGraphIri(readGraph)?.scope.contextGraphId === contextGraphId);
}

/**
 * Mark read graphs dirty under the locks the caller holds. Every ready one leaves service in the mirror, and a paused
 * one stays out of it, before any mark is sent, so one the store refuses leaves none serving. The first failure is
 * thrown once all were tried.
 */
async function markAllDirtyHeld(context: ReadGraphLifecycleContext, readGraphs: readonly string[]): Promise<void> {
  const { runtime } = context;
  logReadGraphsMarkedDirty(runtime, readGraphs, REGISTRY_CHANGED);
  endReadGraphFences(runtime, readGraphs);
  for (const row of readGraphs.map((readGraph) => runtime.mirror.get(readGraph))) {
    if (row?.state === 'ready') runtime.mirror.set(nextReadGraphState(row, { kind: 'mark-dirty' })!);
  }
  let failure: { readonly error: unknown } | undefined;
  for (const readGraph of readGraphs) {
    try {
      await new ReadGraphLifecycle(context, readGraph).markDirtyHeld();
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
