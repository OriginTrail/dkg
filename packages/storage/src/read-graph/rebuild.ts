// SPDX-License-Identifier: Apache-2.0

/**
 * The jobs that build read graphs: the backfill of a new read graph, the
 * rebuild of one that is not ready, the scoped repair of one after a change of
 * its members, and the removal of one.
 *
 * A job works below the read-graph layer, on the store that
 * `readGraphPartitionMaintenanceStore` returns, and holds the read graph's lock
 * in the backend's runtime for each step, so its steps and the writes the layer
 * maintains are serialized per read graph. Each batch is one lock hold and one
 * update with one operation, fenced by the state and generation the job
 * started with (`readGraphStateFencePattern`): an operation of an earlier job,
 * or of a job that a newer change of the row overtook, changes nothing. A copy
 * batch moves at most `triplesPerCopy` triples, which reads in its hold check
 * first, and a member graph that holds more is copied in windows of that many
 * triples, each named by keys ({@link planMemberWindow}).
 *
 * Every change of a row is checked ({@link ReadGraphJob.transition}): the
 * mirror first for a change that takes the read graph out of service, then the
 * compare-and-set, then a read of the stored row, which the mirror then takes.
 * Publishing `ready` is the one change into service: the mirror takes it only
 * after the stored row reads back `ready`, in the same lock hold.
 *
 * After its row is in place, a job waits for the writes that were in flight
 * through any layer over the backend (`runtime.writes.settled`): they decided
 * their read graphs before the row existed. Then it empties the read graph,
 * lists its members from the backend itself, so writes through another store
 * object over the backend are listed too, and copies them. A write that lands
 * meanwhile is maintained by the layer under the same lock; a member it adds
 * after the listing is maintained, and one it adds before is listed.
 */

import { ReadGraphLifecycle, ReadGraphJobError, sameReadGraphRow } from './lifecycle.js';
export { ReadGraphJobError, readStoredReadGraphRow } from './lifecycle.js';
import { reconcileReadGraphRegistry } from './registry-reconciliation.js';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import {
  assertSafeIri,
  compareCodePoint,
  contextGraphDataUri,
  isReadGraphPartitionIri,
  parseReadGraphIri,
  readGraphIri,
  type ReadGraphKey,
} from '@origintrail-official/dkg-core';
import { readGraphInventoryByPrefix } from '../graph-inventory-materialization.js';
import { assertGraphCatalogWithinInternalLimit, readCompleteGraphCatalog } from '../graph-catalog-internal-limit.js';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import { findTripleStoreCapability, type QueryOptions, type QueryResult, type TripleStore } from '../triple-store.js';
import { BlazegraphStore } from '../adapters/blazegraph.js';
import { missingReadGraphMethods } from './adapter-contract.js';
import { memberGraphListingQuery } from './check.js';
import { matchesGraphNameTest, readGraphMembership, type GraphNameTest } from './membership.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { noteUnstoredReadGraphMark } from './mark-journal.js';
import { isHeldReadGraph } from './working-memory-hold.js';
import { isReadGraphSnapshotImportHeld } from './snapshot-import-state.js';
import { invalidateReadGraphRuntime, readGraphRecoveryGeneration, syncReadGraphRuntimeWithRecovery } from './recovery.js';
import { ReadGraphLocks, type ReadGraphBackendRuntime } from './runtime.js';
import {
  isReadGraphRowAccepted,
  newReadGraphGeneration,
  type ReadGraphStateRow,
  type ReadGraphVersions,
} from './state.js';
import {
  readGraphBackfillBatch,
  readGraphCopyKeyed,
  readGraphFencedDrop,
  readGraphHoldsTripleAsk,
  readGraphKeyedTriplesWithin,
  readGraphMemberPageQuery,
  readGraphMemberSizeQuery,
  readGraphMemberTriplesWithin,
  readGraphRepairLeave,
  type ReadGraphCopyKeys,
  type ReadGraphFence,
} from './statements.js';
import { copyKeyCount, copyKeyParts, planMemberWindow, spreadKeysNotDone, type MemberTriple, type MemberWindowKeys } from './member-windows.js';

/** How a job cuts its work. Each batch is one lock hold and one request. */
export interface ReadGraphBatching {
  /** Member graphs in the first copy batch; later batches grow or shrink toward {@link targetBatchMs}. */
  readonly graphsPerBatch: number;
  readonly maxGraphsPerBatch: number;
  /** The most triples one drop batch removes; later batches shrink toward {@link targetBatchMs}. */
  readonly triplesPerDrop: number;
  /**
   * The most triples one copy batch moves: the store holds them all at once
   * while it runs the operation. A batch of graphs that holds more is cut in
   * half until it fits, and one graph that holds more is copied in windows
   * of this size.
   */
  readonly triplesPerCopy: number;
  /** The time one copy batch should take. */
  readonly targetBatchMs: number;
  /**
   * After each batch the job waits this share of the batch's time, and longer
   * while foreground work is queued on the store, so it never takes the store
   * from foreground work for long. An engine without store lanes runs a batch
   * beside queries; the pause is its time slice.
   */
  readonly pauseRatio: number;
}

export const DEFAULT_READ_GRAPH_BATCHING: ReadGraphBatching = Object.freeze({
  graphsPerBatch: 16,
  maxGraphsPerBatch: 256,
  triplesPerDrop: 10_000,
  triplesPerCopy: 50_000,
  targetBatchMs: 200,
  pauseRatio: 1,
});

/** What a job works with. */
export interface ReadGraphJobContext {
  /** A store object over the backend, as `createTripleStore` builds it. Jobs work below its read-graph layer. */
  readonly store: TripleStore;
  /** The node's data directory, where a job notes that the store may hold read-graph partitions. */
  readonly dataDir?: string;
  readonly signal?: AbortSignal;
  readonly versions?: ReadGraphVersions;
  readonly batching?: Partial<ReadGraphBatching>;
  /** The `source` label of the job's store requests. */
  readonly source?: string;
}

/** A build, a scoped repair, a removal, or a dirty mark, which reports its row and no result. */
export type ReadGraphJobKind = 'build' | 'repair' | 'remove' | 'mark';

export interface ReadGraphJobResult {
  readonly readGraph: string;
  readonly kind: ReadGraphJobKind;
  /**
   * `done`: the stored row reads back as the job left it. `current`: there was
   * nothing to do. `lost`: a newer change of the row overtook the job, which
   * ended there; plan again from the stored row. `deferred`: a temporary import
   * hold prevented admission; its completion wake retries without backoff.
   */
  readonly outcome: 'done' | 'current' | 'lost' | 'deferred';
  /** The stored row when the job ended. */
  readonly row: ReadGraphStateRow | undefined;
  readonly batches: number;
  readonly durationMs: number;
}

/** The input of a scoped repair. */
export interface ReadGraphRepairInput {
  /** Graphs that joined the read graph, with their contents intact. */
  readonly joined: readonly string[];
  /** Graphs that left the read graph, with their contents still the ones it holds. */
  readonly leaving: readonly string[];
  /** The membership after the change, which holds the joined graphs and none of the leaving ones. */
  readonly membership: GraphNameTest;
}

/** How a job's first step under the lock ended: the job goes on from `started`, or ends there. */
type Begun<Extra = object> =
  | ({ readonly ended?: undefined; readonly started: ReadGraphStateRow } & Extra)
  | { readonly ended: 'current' | 'lost' | 'deferred'; readonly row: ReadGraphStateRow | undefined };

const SOURCE = 'storage.readGraphBuild';
/** Drop batches between two reads of the stored row, which a drop under a stale fence would never end without. */
const DROPS_PER_ROW_CHECK = 32;
/** The fewest triples a drop batch removes once its size follows its time. */
const MIN_TRIPLES_PER_DROP = 500;
const MAX_PAUSE_MS = 2_000;
/** Starts of a copy of one graph in windows, after which it copies the graph in one lock hold. */
const WINDOWED_STARTS = 2;
/** The most keys one copy of a window names, so no operation's text grows with the window. */
const KEYS_PER_COPY = 5_000;
const PRESSURE_POLL_MS = 50;
const MAX_PRESSURE_WAIT_MS = 5_000;

/**
 * Build a read graph to the union of its members: create it when it has no
 * row, rebuild it when its row is not ready or carries versions this release
 * does not accept, and leave it when it is ready.
 */
export async function buildReadGraph(context: ReadGraphJobContext, key: ReadGraphKey): Promise<ReadGraphJobResult> {
  const job = new ReadGraphJob(context, readGraphIri(key), 'build');
  refuseHeld(job, key);
  return withReadGraphBackgroundSlot(job.runtime, () => build(job, key));
}

/** A held working-memory read graph (`./working-memory-hold.ts`) is neither built nor repaired. */
function refuseHeld(job: ReadGraphJob, key: ReadGraphKey): void {
  if (isHeldReadGraph(job.runtime, key)) {
    throw new ReadGraphJobError(`${job.readGraph} is not built while the record of the node's previous working-memory identity cannot be removed`);
  }
}

async function build(job: ReadGraphJob, key: ReadGraphKey): Promise<ReadGraphJobResult> {
  await job.refreshRegistry(key.scope.contextGraphId);
  const begun = await job.locked(async (): Promise<Begun<{ readonly membership: GraphNameTest }>> => {
    if (isReadGraphSnapshotImportHeld(job.runtime, job.readGraph)) return { ended: 'deferred', row: job.runtime.mirror.get(job.readGraph) };
    const stored = await job.reconcile();
    if (stored?.state === 'ready' && isReadGraphRowAccepted(stored, job.versions)) return { ended: 'current', row: stored };
    let started: ReadGraphStateRow | undefined;
    if (stored === undefined) {
      job.noteMayHoldPartitions();
      started = await job.transition(undefined, { kind: 'create', readGraph: job.readGraph, generation: newReadGraphGeneration(), versions: job.versions });
    } else {
      const dirty = stored.state === 'dirty' ? stored : await job.transition(stored, { kind: 'mark-dirty' });
      started = dirty?.state === 'dirty' ? await job.transition(dirty, { kind: 'start-rebuild', versions: job.versions }) : dirty;
    }
    if (started?.state !== 'building' && started?.state !== 'rebuilding') return { ended: 'lost', row: started };
    // An invalidation since the job began cleared the registry, which a refresh would read under the lock held here.
    if (job.restarted()) return { ended: 'lost', row: started };
    return { started, membership: await job.membership(key) };
  });
  if (begun.ended !== undefined) return job.result(begun.ended, begun.row);
  const { started, membership } = begun;
  const inService = job.mirrorHolds(started);
  if (!(await job.settledUnderRegistry(key.scope.contextGraphId, inService))) return job.lost();
  if (!(await job.drop(started, inService))) return job.lost();
  const members = await job.members(membership);
  if (!(await job.copy(started, members.constants, inService, 1)) || !(await job.copy(started, members.listed, inService))) return job.lost();
  return job.publish(started, inService);
}

/**
 * Repair a dirty read graph whose old contents are still in the store: copy
 * the graphs that joined and retract the intact graphs that left, under the
 * state `repairing`. Only a row built under the current rule and an accepted
 * builder can be repaired; any other row, or one that is not dirty, ends the
 * job `lost`, for a full build.
 */
export async function repairReadGraph(
  context: ReadGraphJobContext,
  key: ReadGraphKey,
  input: ReadGraphRepairInput,
): Promise<ReadGraphJobResult> {
  const job = new ReadGraphJob(context, readGraphIri(key), 'repair');
  refuseHeld(job, key);
  for (const graph of input.joined) if (!matchesGraphNameTest(input.membership, graph)) throw new ReadGraphJobError(`A joined graph must be a member: ${graph}`);
  for (const graph of input.leaving) if (matchesGraphNameTest(input.membership, graph)) throw new ReadGraphJobError(`A leaving graph must not be a member: ${graph}`);
  return withReadGraphBackgroundSlot(job.runtime, () => repair(job, input));
}

async function repair(job: ReadGraphJob, input: ReadGraphRepairInput): Promise<ReadGraphJobResult> {
  const begun = await job.locked(async (): Promise<Begun> => {
    if (isReadGraphSnapshotImportHeld(job.runtime, job.readGraph)) return { ended: 'deferred', row: job.runtime.mirror.get(job.readGraph) };
    const stored = await job.reconcile();
    // A row that had to be replaced says nothing about the contents: they need a full build.
    if (job.replacedRow || stored?.state !== 'dirty' || !isReadGraphRowAccepted(stored, job.versions)) return { ended: 'lost', row: stored };
    const started = await job.transition(stored, { kind: 'start-repair', versions: job.versions });
    return started?.state === 'repairing' ? { started } : { ended: 'lost', row: started };
  });
  if (begun.ended !== undefined) return job.result(begun.ended, begun.row);
  const { started } = begun;
  const inService = job.mirrorHolds(started);
  if (!(await job.settledUnderRegistry(parseReadGraphIri(job.readGraph)!.scope.contextGraphId, inService))) return job.lost();
  const joined = [...new Set(input.joined)].sort(compareCodePoint);
  if (!(await job.copy(started, joined, inService))) return job.lost();
  const leaving = [...new Set(input.leaving)].sort(compareCodePoint);
  const retractions = leaving.length === 0 ? [] : readGraphRepairLeave({ readGraph: job.readGraph, membership: input.membership }, fenceOf(started), leaving);
  for (const retraction of retractions) {
    if (!(await job.batch(inService, () => job.send(retraction)))) return job.lost();
  }
  return job.publish(started, inService);
}

/**
 * Remove a read graph: dirty first, out of the mirror so that writes stop
 * maintaining it, then, once the writes in flight have settled, empty it in
 * fenced batches and remove its row. A read graph without a row that still
 * holds triples gets a dirty row first, so the drop is fenced too.
 */
export async function removeReadGraph(context: ReadGraphJobContext, readGraph: string): Promise<ReadGraphJobResult> {
  if (!parseReadGraphIri(readGraph)) throw new ReadGraphJobError(`Not a read-graph IRI: ${readGraph}`);
  const job = new ReadGraphJob(context, readGraph, 'remove');
  return withReadGraphBackgroundSlot(job.runtime, () => remove(job));
}

async function remove(job: ReadGraphJob): Promise<ReadGraphJobResult> {
  const readGraph = job.readGraph;
  const begun = await job.locked(async (): Promise<Begun> => {
    let stored = await job.reconcile(false);
    if (stored === undefined) {
      job.runtime.mirror.remove(readGraph);
      if (!(await job.holdsTriple())) return { ended: 'current', row: undefined };
      stored = await job.reset();
    } else if (stored.state !== 'dirty') {
      stored = await job.transition(stored, { kind: 'mark-dirty' });
    }
    job.runtime.mirror.remove(readGraph);
    return stored?.state === 'dirty' ? { started: stored } : { ended: 'lost', row: stored };
  });
  if (begun.ended !== undefined) return job.result(begun.ended, begun.row);
  const dirty = begun.started;
  await job.settled();
  if (!(await job.drop(dirty, () => true))) return job.lost();
  // A row that reads back after the removal is in the mirror again, and maintained.
  const removed = await job.locked(() => job.transition(dirty, { kind: 'remove' }));
  return job.result(removed === undefined ? 'done' : 'lost', removed);
}

/**
 * Mark a read graph dirty from its stored row, as a checked change under its
 * lock: for a check that finds it wrong, or a change of a rule it was built
 * under. A damaged row is replaced by a dirty one; a read graph without a row
 * stays without one. Returns the stored row afterwards, which the mirror holds.
 */
export async function markReadGraphDirty(context: ReadGraphJobContext, readGraph: string): Promise<ReadGraphStateRow | undefined> {
  if (!parseReadGraphIri(readGraph)) throw new ReadGraphJobError(`Not a read-graph IRI: ${readGraph}`);
  const job = new ReadGraphJob(context, readGraph, 'mark');
  return job.locked(() => job.markDirtyHeld());
}

const SLOTS = new WeakMap<ReadGraphBackendRuntime, ReadGraphLocks>();

/**
 * Run heavy background work on a backend's read graphs one job at a time, in
 * the order asked. Build, repair and removal take this slot themselves, and
 * the scheduled checks and the checks run on request take it for each read
 * graph they check.
 */
export function withReadGraphBackgroundSlot<T>(runtime: ReadGraphBackendRuntime, work: () => Promise<T>): Promise<T> {
  let slot = SLOTS.get(runtime);
  if (!slot) {
    slot = new ReadGraphLocks();
    SLOTS.set(runtime, slot);
  }
  return slot.withLocks(['background'], work);
}

/** Reconcile registry facts before background work, using the shared lifecycle owner. */
export async function refreshReadGraphRegistry(context: ReadGraphJobContext, contextGraphId: string): Promise<boolean> {
  const layer = readGraphLayerOf(context.store);
  if (!layer) throw new ReadGraphJobError('This store has no read-graph layer');
  return reconcileReadGraphRegistry({ store: readGraphPartitionMaintenanceStore(context.store), runtime: layer.runtime,
    options: jobOptions(context), dataDir: context.dataDir, versions: context.versions }, contextGraphId);
}

/**
 * The names to list for a membership test: the exact IRIs it can hold and the
 * prefixes every other member starts with. `undefined` when the test has a
 * branch that no IRI or prefix bounds. A `not` only filters.
 */
export function readGraphEnumerationRoots(test: GraphNameTest): { readonly iris: readonly string[]; readonly prefixes: readonly string[] } | undefined {
  const iris = new Set<string>();
  const prefixes = new Set<string>();
  const walk = (inner: GraphNameTest): boolean => {
    switch (inner.kind) {
      case 'equals': iris.add(inner.iri); return true;
      case 'prefix':
      case 'one-segment-after':
      case 'address-after': prefixes.add(inner.prefix); return true;
      case 'any': return inner.tests.every(walk);
      // Every branch of `all` must hold, so one bounded branch bounds it.
      case 'all': return inner.tests.some((branch) => readGraphEnumerationRoots(branch) !== undefined && walk(branch));
      default: return false;
    }
  };
  if (!walk(test)) return undefined;
  const sorted = [...prefixes].sort(compareCodePoint);
  const outer = sorted.filter((prefix, index) => !sorted.slice(0, index).some((shorter) => prefix.startsWith(shorter)));
  return { iris: [...iris].filter((iri) => !outer.some((prefix) => iri.startsWith(prefix))).sort(compareCodePoint), prefixes: outer };
}

/** One job on one read graph. */
class ReadGraphJob extends ReadGraphLifecycle {
  readonly batching: ReadGraphBatching;
  private readonly started = performance.now();
  private batches = 0;
  /** The runtime's recovery generation when the job began (`./recovery.ts`). */
  private readonly recovery: number | undefined;

  constructor(private readonly context: ReadGraphJobContext, readGraph: string, private readonly kind: ReadGraphJobKind) {
    const layer = readGraphLayerOf(context.store);
    if (!layer) throw new ReadGraphJobError('This store has no read-graph layer');
    // A row in the mirror makes the layer maintain every write to its members: only where the adapter can.
    if (kind !== 'remove' && missingReadGraphMethods(layer.innerStore, layer.adapterCapabilities).length > 0) {
      throw new ReadGraphJobError('This store\'s adapter cannot maintain read graphs');
    }
    super({ store: readGraphPartitionMaintenanceStore(context.store), runtime: layer.runtime,
      versions: context.versions, options: jobOptions(context), dataDir: context.dataDir }, readGraph);
    this.recovery = readGraphRecoveryGeneration(context.store, this.runtime);
    this.batching = { ...DEFAULT_READ_GRAPH_BATCHING, ...context.batching };
  }

  locked<T>(work: () => Promise<T>): Promise<T> {
    this.context.signal?.throwIfAborted();
    return this.runtime.locks.withLocks([this.readGraph], work);
  }

  /**
   * Bring the runtime's registry snapshot of a context graph up to what is
   * stored, holding no lock on entry. When the cache holds another snapshot,
   * every read graph of the context graph with a row is marked dirty under its
   * lock before the cache takes the new one: the layer maintained it under the
   * old membership, and a build must not mix the two.
   */
  async refreshRegistry(contextGraphId: string): Promise<void> {
    await refreshReadGraphRegistry(this.context, contextGraphId);
  }

  /** The membership of the read graph under the registry snapshot the layer maintains with, read when there is none. */
  async membership(key: ReadGraphKey): Promise<GraphNameTest> {
    const contextGraphId = key.scope.contextGraphId;
    if (!this.runtime.registries.get(contextGraphId)) await refreshReadGraphRegistry(this.context, contextGraphId);
    const registry = this.runtime.registries.get(contextGraphId)!;
    return readGraphMembership(key, registry, this.runtime.workingMemoryIdentity);
  }

  /** Whether the mirror still holds the row a job started with. */
  mirrorHolds(row: ReadGraphStateRow): () => boolean {
    return () => sameReadGraphRow(this.runtime.mirror.get(this.readGraph), row);
  }

  settled(): Promise<void> {
    return this.runtime.writes.settled(this.context.signal);
  }

  /**
   * Wait for the writes in flight, then read the registry again. A write that
   * began before the row existed passed the registry by, so the membership
   * the job took may be older than what it left. A change marks this row
   * dirty, and the job, no longer in service, must end before it copies.
   * Returns whether the row is still the job's.
   */
  async settledUnderRegistry(contextGraphId: string, inService: () => boolean): Promise<boolean> {
    await this.settled();
    await this.refreshRegistry(contextGraphId);
    return inService();
  }

  async holdsTriple(): Promise<boolean> {
    const result = await this.maintenance.query(readGraphHoldsTripleAsk(this.readGraph), this.options);
    if (result.type !== 'boolean') throw new Error('A read-graph emptiness check expected a boolean');
    return result.value;
  }

  /** Empty the read graph in fenced batches, sized by time like the copies. `false` when its row moved on. */
  async drop(row: ReadGraphStateRow, inService: () => boolean): Promise<boolean> {
    const fence = fenceOf(row);
    const most = this.batching.triplesPerDrop;
    const least = Math.min(MIN_TRIPLES_PER_DROP, most);
    let limit = most;
    for (let drops = 0; await this.holdsTriple(); drops += 1) {
      if (drops > 0 && drops % DROPS_PER_ROW_CHECK === 0 && !sameReadGraphRow((await this.stored()).row, row)) return false;
      const drop = readGraphFencedDrop(this.readGraph, fence, { limit });
      const began = performance.now();
      if (!(await this.batch(inService, () => this.send(drop), false))) return false;
      const elapsed = performance.now() - began;
      limit = Math.max(least, Math.min(most, nextBatchSize(limit, elapsed, { ...this.batching, maxGraphsPerBatch: most })));
      await this.pause(elapsed);
    }
    return true;
  }

  /**
   * The member graphs, listed once per job from the backend, so writes through
   * every store object over it are seen. The membership's constant names come
   * first: the root graph and the shared-memory bucket can be large, so each
   * gets a batch of its own. An absent constant copies nothing.
   */
  async members(membership: GraphNameTest): Promise<{ readonly constants: readonly string[]; readonly listed: readonly string[] }> {
    const roots = readGraphEnumerationRoots(membership);
    if (!roots) throw new ReadGraphJobError(`The members of ${this.readGraph} cannot be listed by name`);
    const listed = new Set<string>();
    const add = (graphs: readonly string[], prefix: string) => {
      for (const graph of graphs) {
        if (graph.startsWith(prefix) && !isReadGraphPartitionIri(graph) && matchesGraphNameTest(membership, graph)) listed.add(graph);
      }
    };
    if (roots.prefixes.length > 0 && !this.maintenance.readGraphInventory && !this.maintenance.listGraphsByPrefix) {
      // Without a prefix listing, one listing of the context graph's own graphs, as a full check lists them: the whole
      // store's list can exceed its internal limit, and must not stop a build of a small context graph.
      // Under the catalog's internal ceiling, as any complete list is read.
      const root = contextGraphDataUri(parseReadGraphIri(this.readGraph)!.scope.contextGraphId);
      const listing = memberGraphListingQuery(this.maintenance, root);
      const result = await readCompleteGraphCatalog(this.options, (internal) => this.maintenance.query(listing, internal));
      const graphs = result.type === 'bindings' ? result.bindings.flatMap((binding) => (binding.g === undefined ? [] : [binding.g])) : [];
      assertGraphCatalogWithinInternalLimit(graphs);
      for (const prefix of roots.prefixes) add(graphs, prefix);
    } else {
      for (const prefix of roots.prefixes) add((await readGraphInventoryByPrefix(this.maintenance, prefix, this.options)).graphs, prefix);
    }
    const constants = roots.iris.filter((iri) => matchesGraphNameTest(membership, iri));
    const unnamed = [...constants, ...listed].filter((graph) => !isSafeName(graph));
    if (unnamed.length > 0) throw new ReadGraphJobError(`${unnamed.length} member graph(s) of ${this.readGraph} have names no operation can carry`);
    return { constants, listed: [...listed].sort(compareCodePoint) };
  }

  /**
   * Copy member graphs in fenced batches, `size` graphs at a time or sized by
   * time. A batch first counts its triples up to `triplesPerCopy`, in the same
   * lock hold, and is cut in half until it fits; one graph that holds more is
   * copied in windows ({@link copyWindows}). `false` when the row moved on.
   */
  async copy(row: ReadGraphStateRow, graphs: readonly string[], inService: () => boolean, size?: number): Promise<boolean> {
    const fence = fenceOf(row);
    let next = size ?? this.batching.graphsPerBatch;
    for (let at = 0; at < graphs.length;) {
      const began = performance.now();
      const copied = await this.held(inService, () => this.copyWithin(fence, graphs.slice(at, at + next)));
      if (copied === undefined) return false;
      at += copied.graphs;
      if (copied.over !== undefined) {
        if (!(await this.copyWindows(fence, copied.over, inService))) return false;
        continue;
      }
      const elapsed = performance.now() - began;
      if (size === undefined) next = nextBatchSize(copied.graphs, elapsed, this.batching);
      await this.pause(elapsed);
    }
    return true;
  }

  /**
   * Under the lock: copy the first graphs of `chunk` whose triples fit the
   * budget, halving it until they do. Graphs that hold no triple need no
   * operation. A single graph over the budget is left to {@link copyWindows}.
   */
  private async copyWithin(fence: ReadGraphFence, chunk: readonly string[]): Promise<{ readonly graphs: number; readonly over?: string }> {
    const budget = this.batching.triplesPerCopy;
    for (let graphs = chunk; ; graphs = graphs.slice(0, Math.ceil(graphs.length / 2))) {
      const held = await this.count(readGraphMemberTriplesWithin(graphs, budget + 1));
      if (held <= budget) {
        if (held > 0) await this.sendBatch(readGraphBackfillBatch(this.readGraph, fence, graphs));
        return { graphs: graphs.length };
      }
      if (graphs.length === 1) return { graphs: 1, over: graphs[0] };
    }
  }

  /**
   * Copy one member graph that holds more than `triplesPerCopy` triples in
   * windows of at most that many, in the store's order of the graph, one lock
   * hold each ({@link planMemberWindow}), named by triple where naming whole
   * subjects would name more than that. Between two holds the layer maintains
   * writes to the graph, and one that removes triples before the next window
   * moves triples the copy has not reached behind its start. So a hold first
   * reads the triple just before its window, which has to be the last one the
   * window before copied: then every triple after it is still ahead, and each
   * one before it was copied or written through the layer since. When it is
   * not, the copy starts the graph over, and after {@link WINDOWED_STARTS} starts
   * copies it in one hold.
   */
  private async copyWindows(fence: ReadGraphFence, graph: string, inService: () => boolean): Promise<boolean> {
    const size = this.batching.triplesPerCopy;
    const slice = findTripleStoreCapability(this.maintenance, (candidate): candidate is BlazegraphStore => candidate instanceof BlazegraphStore) !== null;
    const done = new Set<string>();
    let position = 0;
    let previous: MemberTriple | undefined;
    for (let starts = 1; ;) {
      const began = performance.now();
      const whole = starts > WINDOWED_STARTS;
      const step = await this.held(inService, async (): Promise<'done' | 'next' | 'moved' | 'lost'> => {
        const pages = new MemberPages(this.maintenance, this.options, graph, slice);
        if (position > 0 && !sameTriple((await pages.read(position - 1, 1))[0], previous)) return 'moved';
        for (;;) {
          const triples = await pages.read(position, size);
          if (triples.length === 0) return 'done';
          // The window's last triple and the one after it, each read alone: a read of more may come back in another order.
          const [last] = await pages.read(position + triples.length - 1, 1);
          const [next] = await pages.read(position + triples.length, 1);
          if (last === undefined) throw new Error(`A read-graph copy of ${graph} lost the end of its window`);
          let keys = planMemberWindow(triples, previous, next);
          if ((await this.namedWithin(graph, keys.exact, size + 1)) > size) keys = planMemberWindow(triples, previous, next, { byTriple: true });
          await this.copyWindow(fence, graph, keys, done);
          previous = last;
          position += triples.length;
          if (next === undefined) return 'done';
          if (!whole) return 'next';
          if (this.restarted() || !inService()) return 'lost';
        }
      });
      if (step === undefined || step === 'lost') return false;
      if (step === 'done') return true;
      if (step === 'moved') {
        starts += 1;
        position = 0;
        previous = undefined;
      }
      await this.pause(performance.now() - began);
    }
  }

  /** Under the lock: copy one window, its wider keys first, each once per copy of the graph. */
  private async copyWindow(fence: ReadGraphFence, graph: string, window: MemberWindowKeys, done: Set<string>): Promise<void> {
    for (const keys of await this.spreadWithin(graph, spreadKeysNotDone(window.spread, done))) {
      await this.sendBatch(readGraphCopyKeyed(this.readGraph, fence, graph, keys));
    }
    for (const keys of copyKeyParts(window.exact, KEYS_PER_COPY)) await this.sendBatch(readGraphCopyKeyed(this.readGraph, fence, graph, keys));
  }

  /** How many triples of `graph` keys that name no triple twice name, counted part by part up to `bound`. */
  private async namedWithin(graph: string, keys: ReadGraphCopyKeys, bound: number): Promise<number> {
    let named = 0;
    for (const part of copyKeyParts(keys, KEYS_PER_COPY)) {
      named += await this.count(readGraphKeyedTriplesWithin(graph, part, bound - named));
      if (named >= bound) break;
    }
    return named;
  }

  /**
   * The wider keys in parts that each name some triple and at most the
   * budget: a part that names more is halved, and a key that names more ends
   * the job, as no copy within the budget can name those triples apart.
   */
  private async spreadWithin(graph: string, keys: ReadGraphCopyKeys): Promise<ReadGraphCopyKeys[]> {
    const budget = this.batching.triplesPerCopy;
    const parts: ReadGraphCopyKeys[] = [];
    const split = async (part: ReadGraphCopyKeys): Promise<void> => {
      const held = await this.count(readGraphKeyedTriplesWithin(graph, part, budget + 1));
      if (held === 0) return;
      if (held <= budget) {
        parts.push(part);
        return;
      }
      const size = copyKeyCount(part);
      if (size === 1) {
        throw new ReadGraphJobError(`${graph}, a member of ${this.readGraph}, holds more than ${budget} triples that blank nodes keep under one key, which no copy within the budget can name apart`);
      }
      for (const half of copyKeyParts(part, Math.ceil(size / 2))) await split(half);
    };
    for (const part of copyKeyParts(keys, KEYS_PER_COPY)) await split(part);
    return parts;
  }

  private async count(sparql: string): Promise<number> {
    const result = await this.maintenance.query(sparql, this.options);
    return countOf(result);
  }

  private async sendBatch(update: string): Promise<void> {
    await this.send(update);
    this.batches += 1;
  }

  /** One batch: one lock hold, sent only while the row is still the job's. `false` when it is not. */
  /** Whether the store went back to an earlier state since the job began: its progress may be gone, and the mirror is invalidated. */
  restarted(): boolean {
    syncReadGraphRuntimeWithRecovery(this.context.store, this.runtime);
    return this.recovery !== readGraphRecoveryGeneration(this.context.store, this.runtime);
  }

  async batch(inService: () => boolean, send: () => Promise<void>, pause = true): Promise<boolean> {
    const began = performance.now();
    const sent = await this.held(inService, async () => {
      await send();
      return true;
    });
    if (!sent) return false;
    this.batches += 1;
    if (pause) await this.pause(performance.now() - began);
    return true;
  }

  /** One lock hold, while the row is still the job's: `undefined` when it is not. */
  private held<T>(inService: () => boolean, work: () => Promise<T>): Promise<T | undefined> {
    return this.locked(async () => (this.restarted() || !inService() ? undefined : work()));
  }

  /**
   * Publish `ready`: the compare-and-set, the read-back and the mirror in one
   * lock hold. A backend restart before it ends the job; one that lands while
   * it runs may have published a row whose contents the restart cut short, so
   * the journal keeps it for a mark. A working-memory read graph held since the
   * job began (`./working-memory-hold.ts`) is not published: the job ends `lost`.
   */
  async publish(row: ReadGraphStateRow, inService: () => boolean): Promise<ReadGraphJobResult> {
    const key = parseReadGraphIri(this.readGraph);
    const published = await this.locked(async () => {
      if (this.restarted() || !inService() || (key !== undefined && isHeldReadGraph(this.runtime, key))) return { lost: true as const };
      const stored = await this.transition(row, { kind: 'publish-ready' });
      if (!this.restarted()) return { row: stored };
      if (stored?.state === 'ready') noteUnstoredReadGraphMark(this.runtime, this.readGraph, stored.generation);
      // The read-back put ready in the mirror over any invalidation a request that saw the restart first had made.
      invalidateReadGraphRuntime(this.runtime);
      return { lost: true as const };
    });
    if ('lost' in published) return this.lost();
    const done = published.row?.state === 'ready' && published.row.generation === row.generation;
    return this.result(done ? 'done' : 'lost', published.row);
  }

  async lost(): Promise<ReadGraphJobResult> {
    return this.result('lost', (await this.stored()).row);
  }

  result(outcome: ReadGraphJobResult['outcome'], row: ReadGraphStateRow | undefined): ReadGraphJobResult {
    return { readGraph: this.readGraph, kind: this.kind, outcome, row, batches: this.batches, durationMs: Math.round(performance.now() - this.started) };
  }

  /** A turn for the event loop, then this batch's share of time, and longer while foreground work waits on the store. */
  private async pause(elapsedMs: number): Promise<void> {
    const signal = this.context.signal;
    await nextTurn(undefined, signal ? { signal } : undefined);
    const wait = Math.min(elapsedMs * this.batching.pauseRatio, MAX_PAUSE_MS);
    if (wait >= 1) await sleep(wait, undefined, signal ? { signal } : undefined);
    for (let waited = 0; foregroundQueued(this.context.store) && waited < MAX_PRESSURE_WAIT_MS; waited += PRESSURE_POLL_MS) {
      await sleep(PRESSURE_POLL_MS, undefined, signal ? { signal } : undefined);
    }
  }
}

/**
 * Reads by position of one member graph during one lock hold, in the store's
 * order of the graph: the triples at the positions, which a read of more than
 * a few triples may return in another order. On Blazegraph a read finds its
 * position in the index, and is kept within the graph's size, read once per
 * hold: the graph does not change while the hold lasts.
 */
class MemberPages {
  private size: Promise<number> | undefined;

  constructor(private readonly store: TripleStore, private readonly options: QueryOptions, private readonly graph: string, private readonly slice: boolean) {}

  /** Up to `count` triples from `position` on: fewer past the end of the graph. */
  async read(position: number, count: number): Promise<MemberTriple[]> {
    let limit = count;
    if (this.slice) {
      this.size ??= this.store.query(readGraphMemberSizeQuery(this.graph), this.options).then(countOf);
      limit = Math.min(count, (await this.size) - position);
      if (limit < 1) return [];
    }
    const result = await this.store.query(readGraphMemberPageQuery(this.graph, { offset: position, limit }, this.slice ? 'slice' : 'offset'), this.options);
    if (result.type !== 'bindings') throw new Error('A read-graph copy expected triples');
    return result.bindings.map((row) => {
      const { s, p, o } = row;
      if (s === undefined || p === undefined || o === undefined) throw new Error('A read-graph copy read a triple without a term');
      return [s, p, o] as const;
    });
  }
}

function sameTriple(a: MemberTriple | undefined, b: MemberTriple | undefined): boolean {
  return a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function countOf(result: QueryResult): number {
  const value = result.type === 'bindings' ? result.bindings[0]?.['n'] : undefined;
  const match = value === undefined ? null : /^"?(\d+)/.exec(value);
  if (!match) throw new Error('A read-graph copy expected a count');
  return Number(match[1]);
}

function jobOptions(context: ReadGraphJobContext): QueryOptions {
  return { priority: 'background', source: context.source ?? SOURCE, ...(context.signal ? { signal: context.signal } : {}) };
}

function fenceOf(row: ReadGraphStateRow): ReadGraphFence {
  return { state: row.state, generation: row.generation };
}

/** Halve a batch that took more than its target time; double one that took under a quarter of it. */
function nextBatchSize(size: number, elapsedMs: number, batching: ReadGraphBatching): number {
  if (elapsedMs > batching.targetBatchMs) return Math.max(1, Math.floor(size / 2));
  return elapsedMs < batching.targetBatchMs / 4 ? Math.min(batching.maxGraphsPerBatch, size * 2) : size;
}

function foregroundQueued(store: TripleStore): boolean {
  const pressure = store.getPressureSnapshot?.();
  return pressure !== undefined && pressure.normalQueued + pressure.ackQueued + (pressure.healthQueued ?? 0) > 0;
}

function isSafeName(graph: string): boolean {
  try {
    assertSafeIri(graph);
    return true;
  } catch {
    return false;
  }
}
