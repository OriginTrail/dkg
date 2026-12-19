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
 * triples, each named by keys (`./member-window-copy.ts`). Only the count that
 * ends such a copy, one read that can take minutes, holds no lock.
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
 * nothing of the first send can land after the batches that follow it; a
 * window of a member graph goes again whole, from where its copy stood. The
 * record moves past a member graph only once all of its windows returned, and
 * names one that only its count is left of, with which a later build goes on. A
 * copy whose outcome is unknown where it can land later marks the row dirty, so
 * the next build starts over; so does one while this process holds a dirty mark
 * of the read graph that the store did not take (`./mark-journal.ts`).
 */

import { ReadGraphLifecycle, ReadGraphJobError, sameReadGraphRow } from './lifecycle.js';
export { ReadGraphJobError, readStoredReadGraphRow } from './lifecycle.js';
export { readGraphEnumerationRoots } from './member-listing.js';
import { reconcileReadGraphRegistry } from './registry-reconciliation.js';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { compareCodePoint, parseReadGraphIri, readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import { isStoreOperationTimeoutError } from '../store-operation-timeout.js';
import { isStoreSchedulerBusyError } from '../store-priority-scheduler.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { declaredBatchTargetMs, missingReadGraphMethods, streamingAdapterOf, type ReadGraphAdapterCapabilities } from './adapter-contract.js';
import { timed } from './batch-clock.js';
import {
  mayResumeReadGraphBuild,
  readGraphBuildProgressDelete,
  readGraphBuildProgressUpdate,
  readGraphMembershipFingerprint,
  readStoredReadGraphBuildProgress,
  resumableReadGraphBuildProgress,
  type MemberCounts,
  type ReadGraphBuildProgress,
} from './build-progress.js';
import { listReadGraphMemberGraphs, type ReadGraphMemberGraphs } from './member-listing.js';
import { matchesGraphNameTest, readGraphMembership, type GraphNameTest } from './membership.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { markReadGraphDirtyUnderLock } from './dirty-mark.js';
import { hasUnstoredReadGraphMark, noteUnstoredReadGraphMark, readGraphMarkJournalIds } from './mark-journal.js';
import { isHeldReadGraph } from './working-memory-hold.js';
import { isReadGraphBuildDeferred } from './registry-fences.js';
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
  readGraphFencedDrop,
  readGraphHoldsTripleAsk,
  readGraphMemberTriplesWithin,
  readGraphRepairLeave,
  type ReadGraphFence,
} from './statements.js';
import { countOf, MemberStreamCopy, MemberWindowCopy, type MemberWindowCopyContext } from './member-window-copy.js';
import { DEFAULT_READ_GRAPH_BATCHING, nextBatchSize, type ReadGraphBatching } from './batching.js';
export { DEFAULT_READ_GRAPH_BATCHING, type ReadGraphBatching } from './batching.js';
import type { ReadGraphBuildStep } from './build-trace.js';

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
   * ended there; plan again from the stored row. `deferred`: it waits for an
   * import of its members, or for its registry to be read; no backoff applies.
   */
  readonly outcome: 'done' | 'current' | 'lost' | 'deferred';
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
  | { readonly ended: 'current' | 'lost' | 'deferred'; readonly row: ReadGraphStateRow | undefined };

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
  // An error that ends the build keeps where it was, for the builder's warning (`./build-trace.ts`).
  return withReadGraphBackgroundSlot(job.runtime, () => build(job, key).catch((error: unknown) => { throw job.trace.failed(error); }));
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
    if (isReadGraphBuildDeferred(job.runtime, job.readGraph)) return { ended: 'deferred', row: job.runtime.mirror.get(job.readGraph) };
    const stored = await job.reconcile();
    if (stored?.state === 'ready' && isReadGraphRowAccepted(stored, job.versions)) return { ended: 'current', row: stored };
    // Read before the row moves on: a record counts only under the row it was made under, and not while this process
    // holds a dirty mark of the read graph that the store did not take.
    const recorded = stored !== undefined && mayResumeReadGraphBuild(stored, job.versions)
      && !hasUnstoredReadGraphMark(job.runtime, job.readGraph) ? await job.recordedProgress() : undefined;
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
    if (isReadGraphBuildDeferred(job.runtime, job.readGraph)) return { ended: 'deferred', row: job.runtime.mirror.get(job.readGraph) };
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
export async function markReadGraphDirty(context: ReadGraphJobContext, readGraph: string, reason = 'on request'): Promise<ReadGraphStateRow | undefined> {
  if (!parseReadGraphIri(readGraph)) throw new ReadGraphJobError(`Not a read-graph IRI: ${readGraph}`);
  const job = new ReadGraphJob(context, readGraph, 'mark');
  return job.locked(() => job.markDirtyHeld(reason));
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

/** The first graphs of a copy batch whose triples fit the budget, with the triples they hold; `over`, one graph that holds more. */
type FittedBatch = { readonly graphs: readonly string[]; readonly held: number; readonly over?: string };

/** One job on one read graph. */
class ReadGraphJob extends ReadGraphLifecycle {
  readonly batching: ReadGraphBatching;
  private readonly started = performance.now();
  private batches = 0;
  /** For a build that went on from an earlier attempt's progress: the member graphs it found copied. */
  private resumed: number | undefined;
  /** Whether this job sent a record of its progress, which its row's publication or removal then removes. */
  private recorded = false;
  /** Whether the engine runs updates one at a time: nothing of a timed-out send then lands after a later one. */
  private readonly serialUpdates: boolean;
  /** The runtime's recovery generation when the job began (`./recovery.ts`). */
  private readonly recovery: number | undefined;
  /** How the adapter reads a member graph to take windows from (`ReadGraphAdapterCapabilities.memberPages`); `undefined` when it declares none. */
  private readonly memberPages: ReadGraphAdapterCapabilities['memberPages'];

  constructor(private readonly context: ReadGraphJobContext, readGraph: string, private readonly kind: ReadGraphJobKind) {
    const layer = readGraphLayerOf(context.store);
    if (!layer) throw new ReadGraphJobError('This store has no read-graph layer');
    // A row in the mirror makes the layer maintain every write to its members: only where the adapter can.
    if (kind !== 'remove' && missingReadGraphMethods(layer.innerStore, layer.adapterCapabilities).length > 0) {
      throw new ReadGraphJobError('This store\'s adapter cannot maintain read graphs');
    }
    super({ store: readGraphPartitionMaintenanceStore(context.store), runtime: layer.runtime,
      versions: context.versions, options: jobOptions(context), dataDir: context.dataDir }, readGraph);
    this.serialUpdates = layer.adapterCapabilities?.serialUpdates === true;
    this.recovery = readGraphRecoveryGeneration(context.store, this.runtime);
    // The job's target, else the adapter's, else the default. Set after the spread: a target named as undefined is unset.
    const targetBatchMs = context.batching?.targetBatchMs ?? declaredBatchTargetMs(layer.adapterCapabilities) ?? DEFAULT_READ_GRAPH_BATCHING.targetBatchMs;
    this.batching = { ...DEFAULT_READ_GRAPH_BATCHING, ...context.batching, targetBatchMs };
    this.memberPages = layer.adapterCapabilities?.memberPages;
  }

  locked<T>(work: () => Promise<T>): Promise<T> {
    this.context.signal?.throwIfAborted();
    return this.runtime.locks.withLocks([this.readGraph], work);
  }

  /**
   * Bring the runtime's registry snapshot of a context graph up to what is
   * stored, holding no lock on entry. When the cache holds another snapshot,
   * every read graph of the context graph whose membership it moves is marked
   * dirty under its lock before the cache takes the new one: the layer
   * maintained it under the old one, and a build must not mix the two.
   */
  async refreshRegistry(contextGraphId: string): Promise<void> {
    this.trace.at('registry refresh');
    await refreshReadGraphRegistry(this.context, contextGraphId);
  }

  /** The membership of the read graph under the registry snapshot the layer maintains with, read when there is none. */
  async membership(key: ReadGraphKey): Promise<GraphNameTest> {
    const contextGraphId = key.scope.contextGraphId;
    if (!this.runtime.registries.get(contextGraphId)) await this.refreshRegistry(contextGraphId);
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
   * the job took may be older than what it left. One that moved marks this row
   * dirty, and the job, no longer in service, must end before it copies.
   * Returns whether the row is still the job's.
   */
  async settledUnderRegistry(contextGraphId: string, inService: () => boolean): Promise<boolean> {
    await this.settled();
    await this.refreshRegistry(contextGraphId);
    return inService();
  }

  async holdsTriple(): Promise<boolean> {
    this.trace.at('drop', { action: 'emptiness check' });
    const result = await this.maintenance.query(readGraphHoldsTripleAsk(this.readGraph), this.options);
    if (result.type !== 'boolean') throw new Error('A read-graph emptiness check expected a boolean');
    return result.value;
  }

  // Only the unlocked build loop may wait here. The initial removal probe runs under the graph lock.
  private async dropProbe(inService: () => boolean): Promise<boolean | undefined> {
    const signal = this.context.signal;
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      if (this.restarted() || !inService()) return undefined;
      try {
        return await this.holdsTriple();
      } catch (error) {
        if (this.kind !== 'build' || signal?.aborted || attempt >= this.batching.batchAttempts ||
          !isStoreSchedulerBusyError(error) || error.reason !== 'queue_wait_timeout' ||
          !isStoreOperationNotStarted(error, 'query')) throw error;
        this.trace.passed(error);
        await sleep(this.batching.retryDelayMs * 2 ** (attempt - 1), undefined, signal ? { signal } : undefined);
      }
    }
  }

  /** Empty the read graph in fenced batches, sized by time like the copies. `false` when its row moved on. */
  async drop(row: ReadGraphStateRow, inService: () => boolean): Promise<boolean> {
    const fence = fenceOf(row);
    const most = this.batching.triplesPerDrop;
    const least = Math.min(MIN_TRIPLES_PER_DROP, most);
    let limit = most;
    for (let drops = 0, attempt = 1; ; drops += 1) {
      const remaining = await this.dropProbe(inService);
      if (remaining === undefined) return false;
      if (!remaining) return true;
      if (drops > 0 && drops % DROPS_PER_ROW_CHECK === 0) {
        this.trace.at('drop', { action: 'row check' });
        if (!sameReadGraphRow((await this.stored()).row, row)) return false;
      }
      const drop = readGraphFencedDrop(this.readGraph, fence, { limit });
      this.trace.at('drop', { limit, send: [attempt, this.batching.batchAttempts] });
      const began = performance.now();
      const ran = { ms: 0 };
      try {
        if (!(await this.batch(inService, timed(ran, () => this.send(drop)), false))) return false;
      } catch (error) {
        if (!(await this.retries(error, attempt))) throw error;
        [attempt, limit] = [attempt + 1, Math.max(least, Math.floor(limit / 2))];
        continue;
      }
      attempt = 1;
      const elapsed = performance.now() - began;
      limit = Math.max(least, Math.min(most, nextBatchSize(limit, ran.ms, { ...this.batching, maxGraphsPerBatch: most })));
      await this.pause(elapsed);
    }
  }

  /** The member graphs, listed once per job from the backend (`./member-listing.ts`). */
  members(membership: GraphNameTest): Promise<ReadGraphMemberGraphs> {
    this.trace.at('member listing');
    return listReadGraphMemberGraphs(this.maintenance, this.readGraph, membership, this.options);
  }

  /**
   * Copy member graphs in fenced batches, `size` graphs at a time or sized by time, and hand each copied batch to
   * `copied` once every copy of it has returned. A batch first counts its triples up to `triplesPerCopy`, in the same
   * lock hold, and is cut in half until it fits; one graph that holds more is a batch of its own ({@link copyOver}).
   * A batch the store times out on goes again as half of what it held ({@link retries}). `false` when the row moved on.
   */
  async copy(
    row: ReadGraphStateRow, graphs: readonly string[], inService: () => boolean, size?: number, copied?: (chunk: readonly string[]) => Promise<void>,
    counts?: MemberCounts, step: ReadGraphBuildStep = 'copy of listed graphs',
  ): Promise<boolean> {
    const fence = fenceOf(row);
    let next = size ?? this.batching.graphsPerBatch;
    for (let at = 0, attempt = 1; at < graphs.length;) {
      const began = performance.now();
      // The graphs the hold counts or sends: a batch that times out goes again as half of them.
      let tried = Math.min(next, graphs.length - at);
      this.trace.at(step, { graphs: tried, send: [attempt, this.batching.batchAttempts] });
      let batch: FittedBatch | undefined;
      const ran = { ms: 0 };
      try {
        batch = await this.held(inService, timed(ran, async () => {
          const fitted = await this.fitted(graphs.slice(at, at + next));
          tried = fitted.graphs.length;
          this.trace.more({ triples: fitted.held });
          if (fitted.over === undefined && fitted.held > 0) await this.sendCopy(row, readGraphBackfillBatch(this.readGraph, fence, fitted.graphs));
          return fitted;
        }));
      } catch (error) {
        if (!(await this.retries(error, attempt))) throw error;
        [attempt, next] = [attempt + 1, Math.max(1, Math.floor(tried / 2))];
        continue;
      }
      if (batch === undefined) return false;
      attempt = 1;
      if (batch.over !== undefined && !(await this.copyOver(row, batch.over, inService, counts))) return false;
      at += batch.graphs.length;
      const elapsed = performance.now() - began;
      await copied?.(batch.graphs);
      // A copy in windows paused between its windows.
      if (batch.over !== undefined) continue;
      if (size === undefined) next = nextBatchSize(batch.graphs.length, ran.ms, this.batching);
      await this.pause(elapsed);
    }
    return true;
  }

  /**
   * Copy a build's member graphs past those `progress` counts, the constant names one per batch, and record how far it
   * got (`./build-progress.ts`): a new build at once, since its read graph is empty now, and every build then at most
   * every `checkpointMs`, and a count that fell due at once. `false` when the row moved on.
   */
  async copyMembers(row: ReadGraphStateRow, members: ReadGraphMemberGraphs, progress: ReadGraphBuildProgress, resumed: boolean, inService: () => boolean): Promise<boolean> {
    const after = progress.after;
    const listed = after === undefined ? members.listed : members.listed.filter((graph) => compareCodePoint(graph, after) > 0);
    if (resumed) this.resumed = progress.constants + members.listed.length - listed.length;
    let at = progress;
    let recordedAt = performance.now();
    if (!resumed) await this.checkpoint(row, at, inService);
    const record = async (chunk: readonly string[], next: ReadGraphBuildProgress) => {
      // A count stays due until a copy of its graph returns.
      at = next.counting !== undefined && chunk.includes(next.counting) ? { ...next, counting: undefined } : next;
      if (performance.now() - recordedAt < this.batching.checkpointMs) return;
      recordedAt = performance.now();
      await this.checkpoint(row, at, inService);
    };
    const counts: MemberCounts = { due: progress.counting, record: (counting) => this.recordHeld(row, at = { ...at, counting }) };
    const constants = members.constants.slice(progress.constants);
    return await this.copy(row, constants, inService, 1, (chunk) => record(chunk, { ...at, constants: at.constants + chunk.length }), counts, 'copy of constant graphs')
      && this.copy(row, listed, inService, undefined, (chunk) => record(chunk, { ...at, after: chunk.at(-1)! }), counts);
  }

  /** The record of progress stored for this read graph (`./build-progress.ts`), under the lock the caller holds. */
  recordedProgress(): Promise<ReadGraphBuildProgress | undefined> {
    this.trace.at('progress record', { action: 'read' });
    return readStoredReadGraphBuildProgress(this.maintenance, this.readGraph, this.options);
  }

  /**
   * Record a build's progress, fenced by its row, under the lock the caller holds, naming the data directories whose
   * journals hold every mark this process could not store. Best effort: a record the store does not take only leaves
   * a later build more to copy. A restore of the store while the record is on its way may take back copies it counts
   * and keep the row it lands under; as for a publication a restore overlaps, the journal then keeps a start-up from
   * going on from it. Returns whether the store took the record.
   */
  async recordHeld(row: ReadGraphStateRow, progress: ReadGraphBuildProgress): Promise<boolean> {
    this.recorded = true;
    this.trace.at('progress record', { action: 'write' });
    try {
      await this.send(readGraphBuildProgressUpdate(this.readGraph, row.state, progress, readGraphMarkJournalIds(this.runtime)));
      return true;
    } catch (error) {
      this.trace.passed(error);
      this.context.signal?.throwIfAborted();
      return false;
    } finally {
      if (this.restarted()) noteUnstoredReadGraphMark(this.runtime, this.readGraph, row.generation);
    }
  }

  /**
   * After a copy whose outcome is unknown, mark the job's row dirty under the lock the caller holds, so no later build
   * goes on from its progress: in the mirror first, then in the store, and in the journal when the store refuses
   * (`./dirty-mark.ts`). Unlike a transition, a mark the store refuses leaves the mirror dirty.
   */
  private async markUnknownCopyHeld(row: ReadGraphStateRow): Promise<void> {
    if (!sameReadGraphRow(this.runtime.mirror.get(this.readGraph), row)) return;
    await markReadGraphDirtyUnderLock(this.runtime, this.maintenance, row, { source: 'storage.readGraphDirtyMark' }, 'expected', 'the outcome of a copy into it is unknown');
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
    this.trace.passed(error);
    await sleep(this.batching.retryDelayMs * 2 ** (attempt - 1), undefined, signal ? { signal } : undefined);
    return true;
  }

  /**
   * Under the lock: the first graphs of `chunk` whose triples fit the budget, halving it until they do, with the
   * triples they hold. A single graph over the budget is `over`, left to {@link copyOver}.
   */
  private async fitted(chunk: readonly string[]): Promise<FittedBatch> {
    const budget = this.batching.triplesPerCopy;
    for (let graphs = chunk; ; graphs = graphs.slice(0, Math.ceil(graphs.length / 2))) {
      this.trace.more({ graphs: graphs.length });
      const held = await this.count(readGraphMemberTriplesWithin(graphs, budget + 1));
      if (held <= budget) return { graphs, held };
      if (graphs.length === 1) return { graphs, held, over: graphs[0] };
    }
  }

  /**
   * Copy one member graph that holds more than `triplesPerCopy` triples: in windows, or whole in one operation, which
   * goes again as a window does, where the adapter declares no read of a graph to take windows from. `false` when the
   * row moved on.
   */
  private async copyOver(row: ReadGraphStateRow, graph: string, inService: () => boolean, counts?: MemberCounts): Promise<boolean> {
    this.trace.at('member window', { graph });
    if (this.memberPages !== undefined) return this.copyWindows(row, graph, this.memberPages, inService, counts);
    return this.inWindows(inService, async () => {
      await this.sendCopy(row, readGraphBackfillBatch(this.readGraph, fenceOf(row), [graph]));
      return true;
    });
  }

  /**
   * Copy one member graph that holds more than `triplesPerCopy` triples in windows of at most that many, one lock hold
   * each, and each copy counted within the budget before it is sent (`./member-window-copy.ts`): pages by `OFFSET`, or
   * windows of one streamed read, which ends with the copy, and then a count without the lock, once no foreground work
   * waits. The count goes once: one that fails ends the job, and the next one, after the builder's wait, begins with it.
   * `false` when the row moved on.
   */
  private async copyWindows(row: ReadGraphStateRow, graph: string, pages: 'offset' | 'stream', inService: () => boolean, counts?: MemberCounts): Promise<boolean> {
    const context: MemberWindowCopyContext = {
      store: this.maintenance,
      options: this.options,
      readGraph: this.readGraph,
      fence: fenceOf(row),
      budget: this.batching.triplesPerCopy,
      send: (update) => this.sendCopy(row, update),
      trace: this.trace,
    };
    if (pages === 'offset') {
      const windows = new MemberWindowCopy(context, graph);
      return this.inWindows(inService, () => windows.advance(() => !this.restarted() && inService()));
    }
    const streaming = streamingAdapterOf(this.maintenance);
    if (streaming === undefined) throw new ReadGraphJobError('This store\'s adapter declares streamed reads of member graphs but has none');
    const due = counts?.due === graph;
    const windows = new MemberStreamCopy(context, graph, (sparql) => streaming.streamSelect(sparql, this.options), due ? 1 : 0);
    // A record that does not land goes again: without it, a count that fails costs the next build the whole copy.
    let sends = 0;
    const record = async () => counts === undefined || await counts.record(graph) || (sends += 1) >= this.batching.batchAttempts;
    try {
      for (let read = due; ; read = false) {
        if (!read && !(await this.inWindows(inService, () => windows.advance()) && await this.inWindows(inService, record))) return false;
        await this.pause(0);
        if (this.restarted() || !inService()) return false;
        if (await windows.countHeld()) return true;
      }
    } finally {
      await windows.close();
    }
  }

  /**
   * Advance a copy in windows, one lock hold at a time with a pause between, to its end. A window the store times out
   * on goes again in the next hold, after a wait ({@link retries}), from where it began. `false` when the row moved on.
   */
  private async inWindows(inService: () => boolean, advance: () => Promise<boolean>): Promise<boolean> {
    for (let attempt = 1; ;) {
      const began = performance.now();
      let copied: boolean | undefined;
      try {
        copied = await this.held(inService, advance);
      } catch (error) {
        this.trace.more({ send: [attempt, this.batching.batchAttempts] });
        if (!(await this.retries(error, attempt))) throw error;
        attempt += 1;
        continue;
      }
      if (copied === undefined) return false;
      if (copied) return true;
      attempt = 1;
      await this.pause(performance.now() - began);
    }
  }

  private async count(sparql: string): Promise<number> {
    return countOf(await this.maintenance.query(sparql, this.options));
  }

  private async sendBatch(update: string): Promise<void> {
    await this.send(update);
    this.batches += 1;
  }

  /**
   * Send one copy, under the lock the caller holds. An engine that runs requests side by side may still apply one whose
   * outcome is unknown after a later write took a triple out: the row is marked dirty first ({@link markUnknownCopyHeld}).
   */
  private async sendCopy(row: ReadGraphStateRow, update: string): Promise<void> {
    try {
      await this.sendBatch(update);
    } catch (error) {
      if (!this.serialUpdates && !isStoreOperationNotStarted(error, 'update')) await this.markUnknownCopyHeld(row);
      throw error;
    }
  }

  /** Whether the store went back to an earlier state since the job began: its progress may be gone, and the mirror is invalidated. */
  restarted(): boolean {
    syncReadGraphRuntimeWithRecovery(this.context.store, this.runtime);
    return this.recovery !== readGraphRecoveryGeneration(this.context.store, this.runtime);
  }

  /** One batch: one lock hold, sent only while the row is still the job's. `false` when it is not. */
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

function foregroundQueued(store: TripleStore): boolean {
  const pressure = store.getPressureSnapshot?.();
  return pressure !== undefined && pressure.normalQueued + pressure.ackQueued + (pressure.healthQueued ?? 0) > 0;
}
