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
 * request with one operation, fenced by the state and generation the job
 * started with (`readGraphStateFencePattern`): an operation of an earlier job,
 * or of a job that a newer change of the row overtook, changes nothing.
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
 *
 * A build records how far it copied, and a later build of the same row goes
 * on from there without emptying the read graph again (`./build-progress.ts`).
 * A batch the store times out on is sent again, halved, after a wait, where
 * nothing of the first send can land after the batches that follow it.
 */

import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { compareCodePoint, parseReadGraphIri, readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { isReadGraphStateGraph } from '../graph-enumeration-visibility.js';
import { noteReadGraphPartitionsOfRuntime } from './data-directories.js';
import { noteStoreMayHoldReadGraphPartitions, readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import { isStoreOperationTimeoutError } from '../store-operation-timeout.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { missingReadGraphMethods } from './adapter-contract.js';
import {
  mayResumeReadGraphBuild,
  readGraphBuildProgressDelete,
  readGraphBuildProgressUpdate,
  readGraphMembershipFingerprint,
  readStoredReadGraphBuildProgress,
  resumableReadGraphBuildProgress,
  type ReadGraphBuildProgress,
} from './build-progress.js';
import { ReadGraphJobError } from './job-error.js';
import { listReadGraphMemberGraphs, type ReadGraphMemberGraphs } from './member-listing.js';
import { matchesGraphNameTest, readGraphMembership, type GraphNameTest } from './membership.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { noteUnstoredReadGraphMark } from './mark-journal.js';
import { isHeldReadGraph } from './working-memory-hold.js';
import { invalidateReadGraphRuntime, readGraphRecoveryGeneration, syncReadGraphRuntimeWithRecovery } from './recovery.js';
import { refreshReadGraphRegistryMarking } from './registry-refresh.js';
import { ReadGraphLocks, type InMemoryReadGraphStateMirror, type ReadGraphBackendRuntime } from './runtime.js';
import {
  CURRENT_READ_GRAPH_VERSIONS,
  isReadGraphRowAccepted,
  newReadGraphGeneration,
  nextReadGraphState,
  parseReadGraphStateRows,
  readGraphStateCompareAndSet,
  readGraphStateReset,
  readGraphStateRowQuery,
  type ReadGraphStateRow,
  type ReadGraphTransition,
  type ReadGraphVersions,
} from './state.js';
import {
  readGraphBackfillBatch,
  readGraphFencedDrop,
  readGraphHoldsTripleAsk,
  readGraphRepairLeave,
  type ReadGraphFence,
} from './statements.js';

/** How a job cuts its work. Each batch is one lock hold and one request. */
export interface ReadGraphBatching {
  /** Member graphs in the first copy batch; later batches grow or shrink toward {@link targetBatchMs}. */
  readonly graphsPerBatch: number;
  readonly maxGraphsPerBatch: number;
  /** The most triples one drop batch removes; later batches shrink toward {@link targetBatchMs}. */
  readonly triplesPerDrop: number;
  /** The time one copy batch should take. */
  readonly targetBatchMs: number;
  /**
   * After each batch the job waits this share of the batch's time, and longer
   * while foreground work is queued on the store, so it never takes the store
   * from foreground work for long. An engine without store lanes runs a batch
   * beside queries; the pause is its time slice.
   */
  readonly pauseRatio: number;
  /** Sends of one batch at most, when the store times out on it; no other failure is tried again within a job. */
  readonly batchAttempts: number;
  /** The wait before a timed-out batch goes again; it doubles with each further send. */
  readonly retryDelayMs: number;
  /** The most time a build copies between two records of its progress (`./build-progress.ts`). */
  readonly checkpointMs: number;
}

export const DEFAULT_READ_GRAPH_BATCHING: ReadGraphBatching = Object.freeze({
  graphsPerBatch: 16,
  maxGraphsPerBatch: 256,
  triplesPerDrop: 10_000,
  targetBatchMs: 200,
  pauseRatio: 1,
  batchAttempts: 4,
  retryDelayMs: 1_000,
  checkpointMs: 10_000,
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
   * ended there; plan again from the stored row.
   */
  readonly outcome: 'done' | 'current' | 'lost';
  /** The stored row when the job ended. */
  readonly row: ReadGraphStateRow | undefined;
  readonly batches: number;
  readonly durationMs: number;
  /** For a build that went on from an earlier attempt's progress: the member graphs it found copied. */
  readonly resumed?: number;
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
  | { readonly ended: 'current' | 'lost'; readonly row: ReadGraphStateRow | undefined };

export { ReadGraphJobError } from './job-error.js';
export { readGraphEnumerationRoots } from './member-listing.js';

const SOURCE = 'storage.readGraphBuild';
/** Drop batches between two reads of the stored row, which a drop under a stale fence would never end without. */
const DROPS_PER_ROW_CHECK = 32;
/** The fewest triples a drop batch removes once its size follows its time. */
const MIN_TRIPLES_PER_DROP = 500;
const MAX_PAUSE_MS = 2_000;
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
  type Copying = { readonly membership: GraphNameTest; readonly kept: ReadGraphBuildProgress | undefined };
  const begun = await job.locked(async (): Promise<Begun<Copying>> => {
    const stored = await job.reconcile();
    if (stored?.state === 'ready' && isReadGraphRowAccepted(stored, job.versions)) return { ended: 'current', row: stored };
    // Read before the row moves on: a record counts only under the row it was made under.
    const recorded = stored !== undefined && mayResumeReadGraphBuild(stored, job.versions) ? await job.recordedProgress() : undefined;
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
    const membership = await job.membership(key);
    const kept = resumableReadGraphBuildProgress(recorded, stored, started, membership, job.versions);
    // Carried to the new row at once: a build that fails before its first copy still leaves it to the next.
    if (kept !== undefined) await job.recordHeld(started, kept);
    return { started, membership, kept };
  });
  if (begun.ended !== undefined) return job.result(begun.ended, begun.row);
  const { started, membership, kept } = begun;
  const inService = job.mirrorHolds(started);
  if (!(await job.settledUnderRegistry(key.scope.contextGraphId, inService))) return job.lost();
  // A build that goes on from a record keeps the copies it counts; any other starts from an empty read graph.
  if (kept === undefined && !(await job.drop(started, inService))) return job.lost();
  const members = await job.members(membership);
  const progress = kept ?? { generation: started.generation, membership: readGraphMembershipFingerprint(membership), constants: 0 };
  if (!(await job.copyMembers(started, members, progress, kept !== undefined, inService))) return job.lost();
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
  const removed = await job.locked(async () => {
    await job.forgetProgress(true);
    return job.transition(dirty, { kind: 'remove' });
  });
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

/**
 * Bring the runtime's registry of a context graph up to what is stored
 * (`./registry-refresh.ts`), holding no lock on entry. Returns whether the
 * cached snapshot changed.
 */
export function refreshReadGraphRegistry(context: ReadGraphJobContext, contextGraphId: string): Promise<boolean> {
  return refreshReadGraphRegistryMarking(context, contextGraphId, jobOptions(context), (readGraph) => new ReadGraphJob(context, readGraph, 'mark').markDirtyHeld());
}

/**
 * The stored row of one read graph, read below the layer. `damaged` when its
 * row is damaged or misplaced.
 */
export async function readStoredReadGraphRow(
  store: TripleStore,
  readGraph: string,
  options: QueryOptions = {},
): Promise<{ readonly row: ReadGraphStateRow | undefined; readonly damaged: boolean }> {
  const result = await store.query(readGraphStateRowQuery(readGraph), options);
  if (result.type !== 'bindings') throw new Error('A read-graph state read expected bindings');
  const bindings = result.bindings.filter((binding) => binding.readGraph === readGraph
    && binding.stateGraph !== undefined && isReadGraphStateGraph(binding.stateGraph));
  const { rows, damaged } = parseReadGraphStateRows(bindings);
  return { row: rows[0], damaged: damaged.length > 0 };
}

/** One job on one read graph. */
class ReadGraphJob {
  readonly runtime: ReadGraphBackendRuntime;
  readonly maintenance: TripleStore;
  readonly versions: ReadGraphVersions;
  readonly batching: ReadGraphBatching;
  private readonly options: QueryOptions;
  private readonly started = performance.now();
  private batches = 0;
  /** For a build that went on from an earlier attempt's progress: the member graphs it found copied. */
  private resumed: number | undefined;
  /** Whether this job sent a record of its progress, which its row's publication or removal then removes. */
  private recorded = false;
  /** Whether the engine runs updates one at a time: nothing of a timed-out send then lands after a later one. */
  private readonly serialUpdates: boolean;
  /** Whether this job replaced a damaged row. */
  replacedRow = false;
  /** The runtime's recovery generation when the job began (`./recovery.ts`). */
  private readonly recovery: number | undefined;

  constructor(private readonly context: ReadGraphJobContext, readonly readGraph: string, private readonly kind: ReadGraphJobKind) {
    const layer = readGraphLayerOf(context.store);
    if (!layer) throw new ReadGraphJobError('This store has no read-graph layer');
    // A row in the mirror makes the layer maintain every write to its members: only where the adapter can.
    if (kind !== 'remove' && missingReadGraphMethods(layer.innerStore, layer.adapterCapabilities).length > 0) {
      throw new ReadGraphJobError('This store\'s adapter cannot maintain read graphs');
    }
    this.runtime = layer.runtime;
    this.serialUpdates = layer.adapterCapabilities?.serialUpdates === true;
    syncReadGraphRuntimeWithRecovery(context.store, this.runtime);
    this.recovery = readGraphRecoveryGeneration(context.store, this.runtime);
    this.maintenance = readGraphPartitionMaintenanceStore(context.store);
    if (!this.maintenance.update) throw new ReadGraphJobError('This store cannot build read graphs: it has no update()');
    this.versions = context.versions ?? CURRENT_READ_GRAPH_VERSIONS;
    this.batching = { ...DEFAULT_READ_GRAPH_BATCHING, ...context.batching };
    this.options = jobOptions(context);
  }

  locked<T>(work: () => Promise<T>): Promise<T> {
    this.context.signal?.throwIfAborted();
    return this.runtime.locks.withLocks([this.readGraph], work);
  }

  async send(update: string): Promise<void> {
    this.context.signal?.throwIfAborted();
    await this.maintenance.update!(update, this.options);
  }

  stored() {
    return readStoredReadGraphRow(this.maintenance, this.readGraph, this.options);
  }

  /**
   * One checked change of the row, under the lock the caller holds, planned
   * from the stored row `from`. Returns the stored row read back afterwards,
   * which the mirror then holds. A request that failed but whose change reads
   * back counts as done. One that failed and did not land throws; if it would
   * have taken the read graph out of service, the mirror stays out of service
   * even where the stored row still says ready: that row shows only that the
   * change did not land, not that the contents are fit to serve.
   */
  async transition(from: ReadGraphStateRow | undefined, change: ReadGraphTransition): Promise<ReadGraphStateRow | undefined> {
    const to = nextReadGraphState(from, change);
    if (change.kind !== 'publish-ready') setMirror(this.runtime.mirror, this.readGraph, to);
    let failure: { readonly error: unknown } | undefined;
    try {
      await this.send(readGraphStateCompareAndSet(from, to));
    } catch (error) {
      failure = { error };
    }
    let stored: Awaited<ReturnType<ReadGraphJob['stored']>>;
    try {
      stored = await this.stored();
    } catch (error) {
      // Neither the change nor its read landed: the store may still hold the row the change was planned from.
      if (failure && to?.state !== 'ready' && from !== undefined) noteUnstoredReadGraphMark(this.runtime, this.readGraph, from.generation);
      throw error;
    }
    if (stored.damaged) throw new ReadGraphJobError(`The state row of ${this.readGraph} is damaged`);
    if (failure && !sameRow(stored.row, to)) {
      if (to?.state === 'ready' || stored.row?.state !== 'ready') setMirror(this.runtime.mirror, this.readGraph, stored.row);
      else noteUnstoredReadGraphMark(this.runtime, this.readGraph, stored.row!.generation);
      throw failure.error;
    }
    setMirror(this.runtime.mirror, this.readGraph, stored.row);
    return stored.row;
  }

  /**
   * The stored row, made to agree with the mirror, under the lock the caller
   * holds. A damaged row is replaced by a dirty one at a new generation. A
   * stored row the mirror does not hold exactly is marked dirty from what is
   * stored: a write of the row failed or lost, and only a new generation fences
   * out what it may have left in flight. `follow` false leaves a mirror that
   * holds no row as it is.
   */
  async reconcile(follow = true): Promise<ReadGraphStateRow | undefined> {
    const stored = await this.stored();
    if (stored.damaged) return this.reset();
    const mirrored = this.runtime.mirror.get(this.readGraph);
    if (stored.row === undefined || sameRow(stored.row, mirrored) || (!follow && mirrored === undefined)) return stored.row;
    return this.transition(stored.row, { kind: 'mark-dirty' });
  }

  /** Replace whatever is stored with a dirty row at a new generation, under the lock the caller holds. */
  async reset(): Promise<ReadGraphStateRow | undefined> {
    const row: ReadGraphStateRow = {
      readGraph: this.readGraph,
      state: 'dirty',
      generation: newReadGraphGeneration(),
      ruleVersion: this.versions.ruleVersion,
      builderVersion: this.versions.builderVersion,
    };
    this.noteMayHoldPartitions();
    this.replacedRow = true;
    this.runtime.mirror.set(row);
    await this.send(readGraphStateReset(row));
    const stored = await this.stored();
    if (stored.damaged) throw new ReadGraphJobError(`The state row of ${this.readGraph} is damaged`);
    setMirror(this.runtime.mirror, this.readGraph, stored.row);
    return stored.row;
  }

  /** Mark the read graph dirty from its stored row, under the lock the caller holds. */
  async markDirtyHeld(): Promise<ReadGraphStateRow | undefined> {
    const stored = await this.stored();
    if (stored.damaged) return this.reset();
    if (stored.row === undefined) {
      this.runtime.mirror.remove(this.readGraph);
      return undefined;
    }
    return this.transition(stored.row, { kind: 'mark-dirty' });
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

  noteMayHoldPartitions(): void {
    noteReadGraphPartitionsOfRuntime(this.runtime, this.context.dataDir);
    noteStoreMayHoldReadGraphPartitions(this.maintenance);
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
    return () => sameRow(this.runtime.mirror.get(this.readGraph), row);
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
    for (let drops = 0, attempt = 1; await this.holdsTriple(); drops += 1) {
      if (drops > 0 && drops % DROPS_PER_ROW_CHECK === 0 && !sameRow((await this.stored()).row, row)) return false;
      const drop = readGraphFencedDrop(this.readGraph, fence, { limit });
      const began = performance.now();
      try {
        if (!(await this.batch(inService, () => this.send(drop), false))) return false;
      } catch (error) {
        if (!(await this.retries(error, attempt))) throw error;
        [attempt, limit] = [attempt + 1, Math.max(least, Math.floor(limit / 2))];
        continue;
      }
      attempt = 1;
      const elapsed = performance.now() - began;
      limit = Math.max(least, Math.min(most, nextBatchSize(limit, elapsed, { ...this.batching, maxGraphsPerBatch: most })));
      await this.pause(elapsed);
    }
    return true;
  }

  /** The member graphs, listed once per job from the backend (`./member-listing.ts`). */
  members(membership: GraphNameTest): Promise<ReadGraphMemberGraphs> {
    return listReadGraphMemberGraphs(this.maintenance, this.readGraph, membership, this.options);
  }

  /**
   * Copy member graphs in fenced batches, `size` graphs at a time or sized by time, and hand each copied batch to
   * `copied`. `false` when the row moved on.
   */
  async copy(
    row: ReadGraphStateRow,
    graphs: readonly string[],
    inService: () => boolean,
    size?: number,
    copied?: (chunk: readonly string[]) => Promise<void>,
  ): Promise<boolean> {
    const fence = fenceOf(row);
    let next = size ?? this.batching.graphsPerBatch;
    for (let at = 0, attempt = 1; at < graphs.length;) {
      const chunk = graphs.slice(at, at + next);
      const began = performance.now();
      try {
        if (!(await this.batch(inService, () => this.send(readGraphBackfillBatch(this.readGraph, fence, chunk)), false))) return false;
      } catch (error) {
        if (!(await this.retries(error, attempt))) throw error;
        [attempt, next] = [attempt + 1, Math.max(1, Math.floor(chunk.length / 2))];
        continue;
      }
      attempt = 1;
      at += chunk.length;
      const elapsed = performance.now() - began;
      await copied?.(chunk);
      if (size === undefined) next = nextBatchSize(next, elapsed, this.batching);
      await this.pause(elapsed);
    }
    return true;
  }

  /**
   * Copy a build's member graphs past those `progress` counts, the constant names one per batch, and record how far it
   * got (`./build-progress.ts`): a new build at once, since its read graph is empty now, and every build then at most
   * every `checkpointMs`. `false` when the row moved on.
   */
  async copyMembers(
    row: ReadGraphStateRow,
    members: ReadGraphMemberGraphs,
    progress: ReadGraphBuildProgress,
    resumed: boolean,
    inService: () => boolean,
  ): Promise<boolean> {
    const after = progress.after;
    const listed = after === undefined ? members.listed : members.listed.filter((graph) => compareCodePoint(graph, after) > 0);
    if (resumed) this.resumed = progress.constants + members.listed.length - listed.length;
    let at = progress;
    let recordedAt = performance.now();
    if (!resumed) await this.checkpoint(row, at, inService);
    const record = async (next: ReadGraphBuildProgress) => {
      at = next;
      if (performance.now() - recordedAt < this.batching.checkpointMs) return;
      recordedAt = performance.now();
      await this.checkpoint(row, at, inService);
    };
    return await this.copy(row, members.constants.slice(progress.constants), inService, 1, (chunk) => record({ ...at, constants: at.constants + chunk.length }))
      && this.copy(row, listed, inService, undefined, (chunk) => record({ ...at, after: chunk.at(-1)! }));
  }

  /** The record of progress stored for this read graph (`./build-progress.ts`), under the lock the caller holds. */
  recordedProgress(): Promise<ReadGraphBuildProgress | undefined> {
    return readStoredReadGraphBuildProgress(this.maintenance, this.readGraph, this.options);
  }

  /**
   * Record a build's progress, fenced by its row, under the lock the caller holds. Best effort: a record the store does
   * not take only leaves a later build more to copy.
   */
  async recordHeld(row: ReadGraphStateRow, progress: ReadGraphBuildProgress): Promise<void> {
    this.recorded = true;
    try {
      await this.send(readGraphBuildProgressUpdate(this.readGraph, row.state, progress));
    } catch {
      this.context.signal?.throwIfAborted();
    }
  }

  /** Record a build's progress in a lock hold of its own, while the row is still the job's. */
  private async checkpoint(row: ReadGraphStateRow, progress: ReadGraphBuildProgress, inService: () => boolean): Promise<void> {
    await this.locked(async () => {
      if (!this.restarted() && inService()) await this.recordHeld(row, progress);
    });
  }

  /**
   * Remove the record of this read graph's progress, under the lock the caller holds: when this job sent one, or
   * `always`. Best effort: no later build takes up a record left behind, as the row never builds at its generation again.
   */
  async forgetProgress(always = false): Promise<void> {
    if (!always && !this.recorded) return;
    try {
      await this.send(readGraphBuildProgressDelete(this.readGraph));
    } catch {
      this.context.signal?.throwIfAborted();
    }
  }

  /**
   * Whether a batch that failed with `error` goes again, after a wait that doubles: only for a store timeout, for at
   * most `batchAttempts` sends in all, and only where nothing of the timed-out send can land after the batches that
   * follow, because the engine runs updates one at a time or the send never started.
   */
  private async retries(error: unknown, attempt: number): Promise<boolean> {
    const signal = this.context.signal;
    if (signal?.aborted || attempt >= this.batching.batchAttempts || !isStoreOperationTimeoutError(error)) return false;
    if (!this.serialUpdates && !isStoreOperationNotStarted(error, 'update')) return false;
    await sleep(this.batching.retryDelayMs * 2 ** (attempt - 1), undefined, signal ? { signal } : undefined);
    return true;
  }

  /** One batch: one lock hold, sent only while the row is still the job's. `false` when it is not. */
  /** Whether the store went back to an earlier state since the job began: its progress may be gone, and the mirror is invalidated. */
  restarted(): boolean {
    syncReadGraphRuntimeWithRecovery(this.context.store, this.runtime);
    return this.recovery !== readGraphRecoveryGeneration(this.context.store, this.runtime);
  }

  async batch(inService: () => boolean, send: () => Promise<void>, pause = true): Promise<boolean> {
    const began = performance.now();
    const sent = await this.locked(async () => {
      if (this.restarted() || !inService()) return false;
      await send();
      return true;
    });
    if (sent) {
      this.batches += 1;
      if (pause) await this.pause(performance.now() - began);
    }
    return sent;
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
      if (!this.restarted()) {
        if (stored?.state === 'ready') await this.forgetProgress();
        return { row: stored };
      }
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
    const resumed = this.resumed === undefined ? {} : { resumed: this.resumed };
    return { readGraph: this.readGraph, kind: this.kind, outcome, row, batches: this.batches, durationMs: Math.round(performance.now() - this.started), ...resumed };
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

function jobOptions(context: ReadGraphJobContext): QueryOptions {
  return { priority: 'background', source: context.source ?? SOURCE, ...(context.signal ? { signal: context.signal } : {}) };
}

function fenceOf(row: ReadGraphStateRow): ReadGraphFence {
  return { state: row.state, generation: row.generation };
}

function setMirror(mirror: InMemoryReadGraphStateMirror, readGraph: string, row: ReadGraphStateRow | undefined): void {
  if (row) mirror.set(row);
  else mirror.remove(readGraph);
}

function sameRow(left: ReadGraphStateRow | undefined, right: ReadGraphStateRow | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.readGraph === right.readGraph && left.state === right.state && left.generation === right.generation
    && left.ruleVersion === right.ruleVersion && left.builderVersion === right.builderVersion;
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
