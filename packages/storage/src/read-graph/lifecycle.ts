// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { readStoredReadGraphRow } from './stored-state.js';
import { noteReadGraphBackendPartitions } from '../read-graph-partition-presence.js';
import { noteReadGraphPartitionsOfRuntime } from './data-directories.js';
import { syncReadGraphRuntimeWithRecovery } from './recovery.js';
import { noteUnstoredReadGraphMark } from './mark-journal.js';
import { untilDispatched } from './batch-sends.js';
import { ReadGraphBuildTrace } from './build-trace.js';
import { pauseWhileRegistryUnread } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { logReadGraphs, logReadGraphsMarkedDirty } from './service-log.js';
import { CURRENT_READ_GRAPH_VERSIONS, newReadGraphGeneration, nextReadGraphState,
  readGraphStateCompareAndSet, readGraphStateReset,
  type ReadGraphStateRow, type ReadGraphTransition, type ReadGraphVersions } from './state.js';

/** Stored lifecycle primitives shared by registry recovery and background jobs. Caller owns the locks. */
export interface ReadGraphLifecycleContext {
  readonly store: TripleStore;
  readonly runtime: ReadGraphBackendRuntime;
  readonly dataDir?: string;
  readonly options?: QueryOptions;
  readonly versions?: ReadGraphVersions;
  /** Whether a change of the row, and the read that confirms it, goes again when it expired in the store queue, as a build's does (`./batch-sends.ts`). */
  readonly resendsChanges?: boolean;
}

/** A job cannot proceed on this read graph; it stays out of service. */
export class ReadGraphJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadGraphJobError';
  }
}

export { readStoredReadGraphRow };

const DAMAGED = 'its stored state cannot be read';

export class ReadGraphLifecycle {
  readonly runtime: ReadGraphBackendRuntime;
  readonly maintenance: TripleStore;
  readonly versions: ReadGraphVersions;
  protected readonly options: QueryOptions;
  /** Where the job is, for its warning when it fails (`./build-trace.ts`). */
  readonly trace = new ReadGraphBuildTrace();
  replacedRow = false;

  constructor(private readonly lifecycleContext: ReadGraphLifecycleContext, readonly readGraph: string) {
    this.runtime = lifecycleContext.runtime;
    syncReadGraphRuntimeWithRecovery(lifecycleContext.store, this.runtime);
    this.maintenance = lifecycleContext.store;
    if (!this.maintenance.update) throw new ReadGraphJobError('This store cannot build read graphs: it has no update()');
    this.versions = lifecycleContext.versions ?? CURRENT_READ_GRAPH_VERSIONS;
    this.options = lifecycleContext.options ?? {};
  }

  async send(update: string): Promise<void> {
    this.options.signal?.throwIfAborted();
    await this.maintenance.update!(update, this.options);
  }

  /** `request`, sent again when it expired in the store queue if this job does that ({@link ReadGraphLifecycleContext.resendsChanges}). */
  protected dispatched<T>(request: () => Promise<T>): Promise<T> {
    return this.lifecycleContext.resendsChanges ? untilDispatched(request, (error) => this.trace.passed(error)) : request();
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
   * change did not land, not that the contents are fit to serve. A dirty mark
   * of a stored build that did not land leaves the mirror dirty the same way,
   * and the mark noted: the build's record is no base to go on from.
   */
  async transition(from: ReadGraphStateRow | undefined, change: ReadGraphTransition): Promise<ReadGraphStateRow | undefined> {
    const publishing = change.kind === 'publish-ready';
    this.trace.at(publishing ? 'publish' : 'state transition', publishing ? undefined : { action: change.kind });
    const to = nextReadGraphState(from, change);
    if (change.kind !== 'publish-ready') this.mirrorRow(to);
    let failure: { readonly error: unknown } | undefined;
    try {
      await this.dispatched(() => this.send(readGraphStateCompareAndSet(from, to)));
    } catch (error) {
      failure = { error };
    }
    let stored: Awaited<ReturnType<ReadGraphLifecycle['stored']>>;
    try {
      stored = await this.dispatched(() => this.stored());
    } catch (error) {
      // Verification failed, so the outcome of the earlier update is still unknown.
      if (failure) this.trace.passed(failure.error);
      if (failure && to?.state !== 'ready' && from !== undefined) noteUnstoredReadGraphMark(this.runtime, this.readGraph, from.generation);
      throw error;
    }
    if (stored.damaged) {
      if (failure) this.trace.passed(failure.error);
      throw new ReadGraphJobError(`The state row of ${this.readGraph} is damaged`);
    }
    if (failure && !sameReadGraphRow(stored.row, to)) {
      const unmarked = to?.state !== 'ready' && (stored.row?.state === 'ready'
        || (change.kind === 'mark-dirty' && (stored.row?.state === 'building' || stored.row?.state === 'rebuilding')));
      if (unmarked) noteUnstoredReadGraphMark(this.runtime, this.readGraph, stored.row!.generation);
      else this.mirrorRow(stored.row);
      throw failure.error;
    }
    // The change landed though its request failed.
    if (failure) this.trace.passed(failure.error);
    this.mirrorRow(stored.row);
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
    this.trace.at('state transition', { action: 'read' });
    const stored = await this.stored();
    if (stored.damaged) return this.reset(DAMAGED);
    const mirrored = this.runtime.mirror.get(this.readGraph);
    if (stored.row === undefined || sameReadGraphRow(stored.row, mirrored) || (!follow && mirrored === undefined)) return stored.row;
    logReadGraphsMarkedDirty(this.runtime, [this.readGraph], `its stored state is ${stored.row.state}, which this process did not expect`);
    return this.transition(stored.row, { kind: 'mark-dirty' });
  }

  /** Replace whatever is stored with a dirty row at a new generation, under the lock the caller holds, logged with a `reason` if it has one. */
  async reset(reason?: string): Promise<ReadGraphStateRow | undefined> {
    if (reason !== undefined) logReadGraphsMarkedDirty(this.runtime, [this.readGraph], reason);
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
    this.trace.at('state transition', { action: 'reset' });
    await this.send(readGraphStateReset(row));
    const stored = await this.stored();
    if (stored.damaged) throw new ReadGraphJobError(`The state row of ${this.readGraph} is damaged`);
    this.mirrorRow(stored.row);
    return stored.row;
  }

  /** Mark the read graph dirty from its stored row, under the lock the caller holds. A caller that logs the mark itself gives no `reason`. */
  async markDirtyHeld(reason?: string): Promise<ReadGraphStateRow | undefined> {
    const stored = await this.stored();
    if (stored.damaged) return this.reset(DAMAGED);
    if (stored.row === undefined) {
      this.runtime.mirror.remove(this.readGraph);
      return undefined;
    }
    if (reason !== undefined) logReadGraphsMarkedDirty(this.runtime, [this.readGraph], reason);
    return this.transition(stored.row, { kind: 'mark-dirty' });
  }

  /** The mirror takes the row. One that becomes ready while its registry is unread is paused in the same step. */
  private mirrorRow(row: ReadGraphStateRow | undefined): void {
    if (!row) return this.runtime.mirror.remove(this.readGraph);
    this.runtime.mirror.set(row);
    logReadGraphs('Built, and paused until the registry of its context graph can be read', pauseWhileRegistryUnread(this.runtime, this.readGraph));
  }

  noteMayHoldPartitions(): void {
    noteReadGraphPartitionsOfRuntime(this.runtime, this.lifecycleContext.dataDir);
    noteReadGraphBackendPartitions(this.maintenance, this.runtime);
  }

}

export function sameReadGraphRow(left: ReadGraphStateRow | undefined, right: ReadGraphStateRow | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.readGraph === right.readGraph && left.state === right.state && left.generation === right.generation
    && left.ruleVersion === right.ruleVersion && left.builderVersion === right.builderVersion;
}
