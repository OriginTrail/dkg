// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, parseReadGraphIri, readGraphStateGraphIri } from '@origintrail-official/dkg-core';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { ReadGraphLifecycle, ReadGraphJobError, type ReadGraphLifecycleContext } from './lifecycle.js';
import { endReadGraphFences, liftReadGraphFences } from './registry-fences.js';
import {
  readReadGraphRegistryFacts, registrySnapshotOfFacts, sameRegistry, sameRegistryFacts, type ReadGraphRegistryFact,
} from './registry-recognition.js';
import { readGraphMembershipDiffers, recordReadGraphRegistry } from './registry-record.js';
import type { InMemoryReadGraphStateMirror, ReadGraphBackendRuntime } from './runtime.js';
import { REGISTRY_CHANGED, logReadGraphsMarkedDirty, logReadGraphsResumed } from './service-log.js';
import { nextReadGraphState } from './state.js';

/** A predicate nothing writes, so a delete of it changes nothing. */
const NOTHING = 'http://dkg.io/ontology/readGraphNothing';

/**
 * Wait out the writes the node gave up on that may still change a context
 * graph's registry: have the store answer two updates that change nothing, the
 * second sent once the first was answered. Such a write is noted only where
 * the store runs updates one at a time, in the order it takes them in. So by
 * then every update it had taken in has run or never will, and a reading tells
 * what they left. The first alone could overtake the write: after a stall, a
 * store takes in the requests that piled up at its door in any order. A
 * request held up even longer on its way to the store is past what a client
 * can wait out: the builder reads the registry again every few seconds for a
 * while (`./builder.ts`), and finds what it changed. Nothing is sent when
 * there is no such write.
 */
export async function outlastWritesGivenUpOn(
  store: TripleStore, runtime: ReadGraphBackendRuntime, contextGraphId: string, options: QueryOptions = {},
): Promise<void> {
  const { registries } = runtime;
  if (!registries.mayStillChange(contextGraphId)) return;
  if (!store.update) throw new Error('This store cannot settle a read-graph registry: it has no update()');
  const version = registries.version(contextGraphId);
  const stateGraph = assertSafeIri(readGraphStateGraphIri(contextGraphId));
  for (let answered = 0; answered < 2; answered += 1) {
    await store.update(`DELETE WHERE { GRAPH <${stateGraph}> { <${stateGraph}> <${NOTHING}> ?nothing } }`, {
      ...(options.priority ? { priority: options.priority } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      source: 'storage.readGraphRegistry',
    });
  }
  registries.outlasted(contextGraphId, version);
}

/**
 * Make `facts` the registry of a context graph, under the locks of its read
 * graphs `affected`. Those whose membership it moves are marked dirty first,
 * by `mark`: the layer maintained them under the old membership, and nothing
 * may be built or served from the two mixed. A mark that fails leaves the
 * registry as it was, so the next reading of it marks again. The others that
 * a fence held out of service come back with the install, and are returned.
 * Nothing is installed, and `undefined` returned, when `holds` says after the
 * marks that the facts or the locks no longer do.
 */
export async function installReadGraphRegistry(
  runtime: ReadGraphBackendRuntime, contextGraphId: string, facts: readonly ReadGraphRegistryFact[], affected: readonly string[],
  mark: (moved: readonly string[]) => Promise<void>, holds: () => boolean = () => true,
): Promise<readonly string[] | undefined> {
  const cached = runtime.registries.get(contextGraphId);
  const fresh = registrySnapshotOfFacts(contextGraphId, facts);
  if (cached !== undefined && !sameRegistry(cached, fresh)) {
    await mark(affected.filter((readGraph) => readGraphMembershipDiffers(parseReadGraphIri(readGraph)!, cached, fresh, runtime.workingMemoryIdentity)));
  }
  // No await from this check to the install and the lift: a row created after it takes its membership from the new snapshot.
  if (!holds()) return undefined;
  runtime.registries.set(fresh, facts);
  return liftReadGraphFences(runtime, affected);
}

/**
 * Bring the runtime's registry of a context graph up to what is stored,
 * holding no lock on entry. Where a write that was given up on may still
 * change it, that write is waited out first ({@link outlastWritesGivenUpOn}).
 * The facts are read without locks, then installed
 * ({@link installReadGraphRegistry}) under the locks of every read graph of
 * the context graph with a row: the locks the layer takes for every write that
 * may change the registry. If the cache changed meanwhile, the facts read are
 * older than that change, and they are read again. A row created while the
 * locks were awaited or the marks ran is not under them, and its build may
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
    // A write given up on from here on changes the version, and is waited out by the next attempt.
    const version = runtime.registries.version(contextGraphId);
    await outlastWritesGivenUpOn(target, runtime, contextGraphId, options);
    const facts = await readReadGraphRegistryFacts(target, contextGraphId, options);
    const fresh = registrySnapshotOfFacts(contextGraphId, facts);
    const cached = runtime.registries.get(contextGraphId);
    const changed = cached !== undefined && !sameRegistry(cached, fresh);
    // The same membership can come from other facts, and the layer predicts later writes from the facts.
    const cachedFacts = runtime.registries.facts(contextGraphId);
    if (cached !== undefined && !changed && cachedFacts !== undefined && sameRegistryFacts(cachedFacts, facts)) {
      await recordReadGraphRegistry(target, runtime, fresh, options, context.dataDir);
      return false;
    }
    const affected = readGraphsWithRows(runtime.mirror, contextGraphId);
    const locked = new Set(affected);
    const installed = await runtime.locks.withLocks(affected, async () => {
      if (runtime.registries.version(contextGraphId) !== version) return false;
      const back = await installReadGraphRegistry(runtime, contextGraphId, facts, affected, (moved) => markAllDirtyHeld(context, moved),
        // A row created meanwhile, perhaps published and paused by now, is to be among those marked or put back.
        () => readGraphsWithRows(runtime.mirror, contextGraphId).every((readGraph) => locked.has(readGraph)));
      if (back === undefined) return false;
      logReadGraphsResumed(back);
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
