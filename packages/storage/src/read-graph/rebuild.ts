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
 * ends such a copy, one read that can take minutes, can do without the lock.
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
 * A batch that the store times out on, or that expires in the store's queue,
 * is sent again, halved, after a wait, where nothing of the first send can
 * land after the batches that follow it (`./batch-sends.ts`); a window of a
 * member graph goes again whole, from where its copy stood. So does every
 * other step of a build one of whose requests expired in that queue, its lock
 * released meanwhile ({@link ReadGraphJob.again}). The record moves
 * past a member graph only once all of its windows returned, retaining a pending count for the next build. A copy
 * whose outcome is unknown where it can land later marks the row dirty, so the
 * next build starts over; so does one while this process holds a dirty mark of
 * the read graph that the store did not take (`./mark-journal.ts`).
 */

import { ReadGraphLifecycle, ReadGraphJobError, sameReadGraphRow } from './lifecycle.js';
export { ReadGraphJobError, readStoredReadGraphRow } from './lifecycle.js';
export { readGraphEnumerationRoots } from './member-listing.js';
import { reconcileReadGraphRegistry } from './registry-reconciliation.js';
import { compareCodePoint, parseReadGraphIri, readGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import type { QueryOptions } from '../triple-store.js';
import { declaredBatchTargetMs, missingReadGraphMethods, streamingAdapterOf, type ReadGraphAdapterCapabilities } from './adapter-contract.js';
import { timed } from './batch-clock.js';
import { expiredInStoreQueue, mayGoAgain, waitToGoAgain } from './batch-sends.js';
import {
  mayResumeReadGraphBuild,
  readGraphBuildProgressDelete,
  readGraphBuildProgressUpdate,
  readGraphMembershipFingerprint,
  readGraphRebuildFrom,
  readStoredReadGraphBuildProgress,
  type MemberCounts,
  type ReadGraphBuildProgress, type StoredReadGraphBuildProgress,
} from './build-progress.js';
import { listReadGraphMemberGraphs, type ReadGraphMemberGraphs } from './member-listing.js';
import { matchesGraphNameTest, readGraphMembership, type GraphNameTest } from './membership.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { markReadGraphDirtyUnderLock } from './dirty-mark.js';
import { hasUnstoredReadGraphMark, noteUnstoredReadGraphMark, readGraphMarkJournalIds } from './mark-journal.js';
import { isHeldReadGraph } from './working-memory-hold.js';
import { isReadGraphBuildDeferred, isReadGraphPaused } from './registry-fences.js';
import { invalidateReadGraphRuntime, readGraphRecoveryGeneration, syncReadGraphRuntimeWithRecovery } from './recovery.js';
import { withReadGraphBackgroundSlot } from './background-slot.js';
export { withReadGraphBackgroundSlot } from './background-slot.js';
import {
  isReadGraphRowAccepted,
  newReadGraphGeneration,
  nextReadGraphState,
  type ReadGraphStateRow,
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
import { DEFAULT_READ_GRAPH_BATCHING, nextBatchSize, pauseAfterBatch, type ReadGraphBatching } from './batching.js';
export { DEFAULT_READ_GRAPH_BATCHING, type ReadGraphBatching } from './batching.js';
import type { ReadGraphJobContext, ReadGraphJobKind, ReadGraphJobResult, ReadGraphRepairInput } from './job-types.js';
export type { ReadGraphJobContext, ReadGraphJobKind, ReadGraphJobResult, ReadGraphRepairInput } from './job-types.js';
import type { ReadGraphBuildStep } from './build-trace.js';

/** How a job's first step under the lock ended: the job goes on from `started`, or ends there. */
type Begun<Extra = object> =
  | ({ readonly ended?: undefined; readonly started: ReadGraphStateRow } & Extra)
  | { readonly ended: 'current' | 'lost' | 'deferred'; readonly row: ReadGraphStateRow | undefined };

const SOURCE = 'storage.readGraphBuild';
/** Drop batches between two reads of the stored row, which a drop under a stale fence would never end without. */
const DROPS_PER_ROW_CHECK = 32;
/** The fewest triples a drop batch removes once its size follows its time. */
const MIN_TRIPLES_PER_DROP = 500;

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
  const { contextGraphId } = key.scope;
  await job.again(() => job.refreshRegistry(contextGraphId));
  const begun = await job.again(() => job.locked(() => begin(job, key)));
  if (begun.ended !== undefined) return job.result(begun.ended, begun.row);
  const { started, membership, kept } = begun;
  const inService = job.mirrorHolds(started);
  if (!(await job.again(() => job.settledUnderRegistry(contextGraphId, inService)))) return job.lost();
  // A build that goes on from a record keeps the copies it counts; any other starts from an empty read graph.
  if (kept === undefined && !(await job.drop(started, inService))) return job.lost();
  const members = await job.again(() => job.members(membership));
  const progress = kept ?? { generation: started.generation, membership: readGraphMembershipFingerprint(membership), constants: 0 };
  if (!(await job.copyMembers(started, members, progress, kept !== undefined, inService))) return job.lost();
  return job.publish(started, inService);
}

/**
 * Under the lock: put the row of a build in place, and take up the progress of an earlier one. Each try that fails
 * leaves the stored row as it was, with its record, or with the change made whole, which the next try starts from.
 */
async function begin(job: ReadGraphJob, key: ReadGraphKey): Promise<Begun<{ readonly membership: GraphNameTest; readonly kept: ReadGraphBuildProgress | undefined }>> {
  if (isReadGraphBuildDeferred(job.runtime, job.readGraph)) return { ended: 'deferred', row: job.runtime.mirror.get(job.readGraph) };
  const stored = await job.reconcile();
  if (stored?.state === 'ready' && isReadGraphRowAccepted(stored, job.versions)) return { ended: 'current', row: stored };
  // A record counts only under the row it was made under, and not while this process holds a dirty mark of the read
  // graph that the store did not take.
  const recorded = stored !== undefined && mayResumeReadGraphBuild(stored, job.versions)
    && !hasUnstoredReadGraphMark(job.runtime, job.readGraph) ? await job.recordedProgress() : undefined;
  // The job read the registry before this. An invalidation since then cleared it, and a refresh would wait for the lock held here.
  const registry = job.runtime.registries.get(key.scope.contextGraphId);
  if (registry === undefined || job.restarted()) return { ended: 'lost', row: stored };
  // No await from the membership until the mirror holds the row: a new working-memory identity marks only what has one there.
  const membership = readGraphMembership(key, registry, job.runtime.workingMemoryIdentity);
  const { planned, started, kept } = await job.start(stored, recorded, membership);
  // Where another process changed the row first, the next build starts from the row it left, and a record made under that.
  const current = job.runtime.mirror.get(job.readGraph);
  if (!sameReadGraphRow(started, planned) || job.restarted() || !sameReadGraphRow(current, planned)) return { ended: 'lost', row: current };
  return { started: planned, membership, kept };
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
   * A step of a build that may be taken again whole, run again after a wait ({@link retries}) when a request of it
   * expired in the store queue and so was never sent. The step takes its locks itself, so writes to the member graphs
   * pass between two tries, and none of them waits for more than one request that expires.
   */
  async again<T>(step: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await step();
      } catch (error) {
        if (this.kind !== 'build' || !expiredInStoreQueue(error) || !(await this.retries(error, attempt))) throw error;
      }
    }
  }

  /**
   * Put the row of a build in place, under the lock the caller holds: a new one, or the rebuild of `stored` with the
   * progress `recorded` under it where the build may go on from it. The record goes in the request that changes the
   * row, so a build that fails before its first copy leaves it to the next, as does one whose start was never sent. A
   * restore of the store meanwhile may take back copies it counts: the journal then keeps a start-up from going on from it.
   * Returns the row `planned` and the one the store then holds, `started`: the build, with its progress, is the planned one's.
   */
  async start(stored: ReadGraphStateRow | undefined, recorded: StoredReadGraphBuildProgress | undefined, membership: GraphNameTest): Promise<{
    readonly planned: ReadGraphStateRow; readonly started: ReadGraphStateRow | undefined; readonly kept?: ReadGraphBuildProgress;
  }> {
    if (stored === undefined) {
      this.noteMayHoldPartitions();
      const planned = nextReadGraphState(undefined, { kind: 'create', readGraph: this.readGraph, generation: newReadGraphGeneration(), versions: this.versions })!;
      return { planned, started: await this.change(undefined, planned, 'create') };
    }
    const { row: planned, kept, carry } = readGraphRebuildFrom(stored, recorded, membership, this.versions, readGraphMarkJournalIds(this.runtime));
    this.recorded ||= kept !== undefined;
    try {
      return { planned, started: await this.change(stored, planned, 'start-rebuild', carry), kept };
    } finally {
      if (kept !== undefined && this.restarted()) noteUnstoredReadGraphMark(this.runtime, this.readGraph, planned.generation);
    }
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
    for (let attempt = 1; ; attempt++) {
      this.context.signal?.throwIfAborted();
      if (this.restarted() || !inService()) return undefined;
      try {
        return await this.holdsTriple();
      } catch (error) {
        const unsent = expiredInStoreQueue(error) && isStoreOperationNotStarted(error, 'query');
        if (this.kind !== 'build' || !unsent || !(await this.retries(error, attempt))) throw error;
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
        if (!sameReadGraphRow((await this.again(() => this.stored())).row, row)) return false;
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
    // Its `counting` names the graphs read to their end whose counts have yet to return, an earlier build's among them.
    let at = progress;
    let recordedAt = performance.now();
    if (!resumed) await this.checkpoint(row, at, inService);
    const record = async (chunk: readonly string[], next: ReadGraphBuildProgress) => {
      at = { ...next, counting: at.counting?.filter((graph) => !chunk.includes(graph)) };
      if (performance.now() - recordedAt < this.batching.checkpointMs) return;
      recordedAt = performance.now();
      await this.checkpoint(row, at, inService);
    };
    // Without its record, a count that fails costs the next build the whole copy: it goes again when the store does not take it.
    const counts: MemberCounts = {
      due: (graph) => at.counting?.includes(graph) === true,
      record: (graph) => this.checkpoint(row, at = { ...at, counting: [...new Set([...at.counting ?? [], graph])] }, inService, this.batching.batchAttempts),
    };
    const constants = members.constants.slice(progress.constants);
    return await this.copy(row, constants, inService, 1, (chunk) => record(chunk, { ...at, constants: at.constants + chunk.length }), counts, 'copy of constant graphs')
      && this.copy(row, listed, inService, undefined, (chunk) => record(chunk, { ...at, after: chunk.at(-1)! }), counts);
  }

  /** The record of progress stored for this read graph (`./build-progress.ts`), under the lock the caller holds. */
  recordedProgress(): Promise<StoredReadGraphBuildProgress | undefined> {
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
  private async recordHeld(row: ReadGraphStateRow, progress: ReadGraphBuildProgress): Promise<boolean> {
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

  /**
   * Record a build's progress in a lock hold of its own, while the row is still the job's. A record the store does not
   * take goes again, up to `attempts` sends in all, and the job then goes on without it. `false` when the row moved on.
   */
  private async checkpoint(row: ReadGraphStateRow, progress: ReadGraphBuildProgress, inService: () => boolean, attempts = 1): Promise<boolean> {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) await this.pause(0);
      const taken = await this.held(inService, () => this.recordHeld(row, progress));
      if (taken !== false) return taken === true;
    }
    return true;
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
   * Whether a batch that failed with `error` goes again ({@link mayGoAgain}), for at most `batchAttempts` sends in all: after
   * a wait, and after foreground work that waits on the store, since a batch in the store's queue holds the read graph's lock.
   */
  private async retries(error: unknown, attempt: number): Promise<boolean> {
    const signal = this.context.signal;
    if (signal?.aborted || attempt >= this.batching.batchAttempts || !mayGoAgain(error, this.serialUpdates)) return false;
    this.trace.passed(error);
    await waitToGoAgain(attempt, this.batching, signal);
    await this.pause(0);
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
   * windows of one streamed read, which ends with the copy, and then a count, without the lock where the adapter has a
   * read for it, once no foreground work waits. A count that fails ends a build, and the next one, after the builder's
   * wait, begins with it; a repair, which leaves no record of it, sends it again ({@link retries}). `false` when the row
   * moved on.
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
    let read = counts?.due(graph) !== true;
    const windows = new MemberStreamCopy(context, graph, streaming, read ? 0 : 1);
    try {
      for (let attempt = 1; ;) {
        if (read && !(await this.inWindows(inService, () => windows.advance()))) return false;
        if (counts !== undefined && !(await counts.record(graph))) return false;
        await this.pause(0);
        if (this.restarted() || !inService()) return false;
        try {
          if (await (windows.countsLocked ? this.held(inService, () => windows.countHeld()) : windows.countHeld())) return true;
          [read, attempt] = [true, 1];
        } catch (error) {
          // Without the lock the row can move on while it counts: the job then ends as overtaken, however the count failed.
          if (this.restarted() || !inService()) return false;
          if (counts !== undefined || !(await this.retries(error, attempt))) throw error;
          [read, attempt] = [false, attempt + 1];
        }
      }
    } finally {
      await windows.close();
    }
  }

  /**
   * Advance a copy in windows, one lock hold at a time with a pause between, to its end. A window that times out, in the
   * store or its queue, goes again in the next hold, after a wait ({@link retries}), from where it began. `false` when
   * the row moved on.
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
   * A publication taken again ({@link again}) after it landed changes nothing,
   * and its row reads back.
   */
  async publish(row: ReadGraphStateRow, inService: () => boolean): Promise<ReadGraphJobResult> {
    const key = parseReadGraphIri(this.readGraph);
    const published = await this.again(() => this.locked(async () => {
      if (this.restarted() || !inService() || (key !== undefined && isHeldReadGraph(this.runtime, key))) return { lost: true as const };
      const stored = await this.transition(row, { kind: 'publish-ready' });
      if (!this.restarted()) {
        if (stored?.state === 'ready') await this.forgetProgress();
        return { row: stored };
      }
      if (stored?.state === 'ready') noteUnstoredReadGraphMark(this.runtime, this.readGraph, stored.generation);
      // A restart invalidates membership even if the read-back found the expected row.
      invalidateReadGraphRuntime(this.runtime);
      return { lost: true as const };
    }));
    // A dirty mark can win while the ready write or its read-back is in flight.
    if ('lost' in published) return this.lost();
    // A registry pause deliberately hides a successfully built graph. Its
    // fence ceases to match if an identity change invalidates the graph.
    if (!sameReadGraphRow(this.runtime.mirror.get(this.readGraph), published.row)
      && !isReadGraphPaused(this.runtime, this.readGraph)) return this.lost();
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
  private pause(elapsedMs: number): Promise<void> {
    return pauseAfterBatch(this.context.store, elapsedMs, this.batching, this.context.signal);
  }
}

function jobOptions(context: ReadGraphJobContext): QueryOptions {
  return { priority: 'background', source: context.source ?? SOURCE, ...(context.signal ? { signal: context.signal } : {}) };
}

function fenceOf(row: ReadGraphStateRow): ReadGraphFence {
  return { state: row.state, generation: row.generation };
}
