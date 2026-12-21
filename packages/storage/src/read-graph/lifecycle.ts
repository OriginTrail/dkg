// SPDX-License-Identifier: Apache-2.0
import { isStoreOperationNotStarted } from '../store-operation-outcome.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { readStoredReadGraphRow } from './stored-state.js';
import { noteReadGraphBackendPartitions } from '../read-graph-partition-presence.js';
import { noteReadGraphPartitionsOfRuntime } from './data-directories.js';
import { syncReadGraphRuntimeWithRecovery } from './recovery.js';
import { noteUnstoredReadGraphMark } from './mark-journal.js';
import { ReadGraphBuildTrace } from './build-trace.js';
import { pauseWhileRegistryUnread } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';
import { logReadGraphs, logReadGraphsMarkedDirty } from './service-log.js';
import { CURRENT_READ_GRAPH_VERSIONS, newReadGraphGeneration, nextReadGraphState,
  readGraphStateCompareAndSet, readGraphStateReset, rebuildReadGraphFrom,
  type ReadGraphStateRow, type ReadGraphTransition, type ReadGraphVersions } from './state.js';

/** Stored lifecycle primitives shared by registry recovery and background jobs. Caller owns the locks. */
export interface ReadGraphLifecycleContext {
  readonly store: TripleStore;
  readonly runtime: ReadGraphBackendRuntime;
  readonly dataDir?: string;
  readonly options?: QueryOptions;
  readonly versions?: ReadGraphVersions;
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

  stored() {
    return readStoredReadGraphRow(this.maintenance, this.readGraph, this.options);
  }

  /**
   * One checked change of the row, under the lock the caller holds, planned
   * from the stored row `from`. Returns the stored row read back afterwards,
   * which the mirror then holds. A request that failed but whose change reads
   * back counts as done. One that failed and did not land throws, and leaves
   * the mirror as {@link notLanded} says.
   */
  transition(from: ReadGraphStateRow | undefined, change: ReadGraphTransition): Promise<ReadGraphStateRow | undefined> {
    return this.change(from, nextReadGraphState(from, change), change.kind);
  }

  /**
   * {@link transition} to a row `to` that the caller planned, as a change of this `kind`. The updates `alongside` go in
   * the same request, before the change. Each is fenced by the row `from` too, so they land with it or not at all.
   */
  protected async change(
    from: ReadGraphStateRow | undefined, to: ReadGraphStateRow | undefined, kind: ReadGraphTransition['kind'], alongside: readonly string[] = [],
  ): Promise<ReadGraphStateRow | undefined> {
    const publishing = kind === 'publish-ready';
    this.trace.at(publishing ? 'publish' : 'state transition', publishing ? undefined : { action: kind });
    if (!publishing) this.mirrorRow(to);
    const held = this.runtime.mirror.get(this.readGraph);
    let failure: { readonly error: unknown } | undefined;
    try {
      await this.send([...alongside, readGraphStateCompareAndSet(from, to)].join(';\n'));
    } catch (error) {
      failure = { error };
    }
    // A change that was never sent left the stored row as it is. To read it would only hold the lock for longer.
    if (failure && isStoreOperationNotStarted(failure.error, 'update')) {
      this.notLanded(from, to, kind, held);
      throw failure.error;
    }
    let stored: Awaited<ReturnType<ReadGraphLifecycle['stored']>>;
    try {
      stored = await this.stored();
    } catch (error) {
      // Verification failed, so the outcome of the earlier update is still unknown: the next `reconcile` finds it. A row
      // it may have removed stays out of the mirror: writes would fill the read graph again, and the builder build it.
      if (failure) {
        this.trace.passed(failure.error);
        if (to !== undefined) this.notLanded(from, to, kind, held);
      }
      throw error;
    }
    if (stored.damaged) {
      if (failure) this.trace.passed(failure.error);
      throw new ReadGraphJobError(`The state row of ${this.readGraph} is damaged`);
    }
    if (failure && !sameReadGraphRow(stored.row, to)) {
      this.notLanded(stored.row, to, kind, held);
      throw failure.error;
    }
    // The change landed though its request failed.
    if (failure) this.trace.passed(failure.error);
    // An identity change can mark this row dirty synchronously while its
    // durable mark waits for another graph. Do not undo that invalidation.
    if (this.runtime.mirror.get(this.readGraph) === held) this.mirrorRow(stored.row);
    return stored.row;
  }

  /**
   * The mirror after a change to `to` that did not land, or may not have, on the row `stored`: that row again. Not so
   * where the change would have taken a ready read graph out of service: the row shows only that the change did not
   * land, not that the contents are fit to serve, so the mirror is dirty, and the mark is noted. A dirty mark of a
   * stored build or repair leaves the mirror dirty the same way: the build's record is no base to go on from, and a
   * repair under way must not publish. So does a start that finds its generation published by another process: with the
   * planned row in the mirror, the next `reconcile` would take that for its own build's. Nothing is put over another
   * change of the mirror than this one's, which left it `held`: a store that went back to an earlier state takes every
   * read graph out of service (`./recovery.ts`).
   */
  private notLanded(
    stored: ReadGraphStateRow | undefined, to: ReadGraphStateRow | undefined, kind: ReadGraphTransition['kind'], held: ReadGraphStateRow | undefined,
  ): void {
    const unmarked = to?.state !== 'ready' && (stored?.state === 'ready'
      || (kind === 'mark-dirty' && stored !== undefined && stored.state !== 'dirty'));
    if (unmarked) noteUnstoredReadGraphMark(this.runtime, this.readGraph, stored!.generation);
    if (this.runtime.mirror.get(this.readGraph) !== held) return;
    this.mirrorRow(unmarked ? nextReadGraphState(stored, { kind: 'mark-dirty' }) : stored);
  }

  /**
   * The stored row, made to agree with the mirror, under the lock the caller
   * holds. A damaged row is replaced by a dirty one at a new generation. A
   * stored row the mirror does not hold exactly is marked dirty from what is
   * stored: a write of the row failed or lost, and only a new generation fences
   * out what it may have left in flight. Where the stored row is what a build
   * made of the mirror's, in a change whose outcome it did not learn, the
   * mirror follows it ({@link isBuildsOwnChange}). `follow` false leaves a
   * mirror that holds no row as it is.
   */
  async reconcile(follow = true): Promise<ReadGraphStateRow | undefined> {
    this.trace.at('state transition', { action: 'read' });
    const stored = await this.stored();
    if (stored.damaged) return this.reset(DAMAGED);
    // A store that went back to an earlier state by now has taken the mirror's row out of service first.
    syncReadGraphRuntimeWithRecovery(this.maintenance, this.runtime);
    const mirrored = this.runtime.mirror.get(this.readGraph);
    if (stored.row === undefined || sameReadGraphRow(stored.row, mirrored) || (!follow && mirrored === undefined)) return stored.row;
    if (!isBuildsOwnChange(mirrored, stored.row, this.versions)) {
      logReadGraphsMarkedDirty(this.runtime, [this.readGraph], `its stored state is ${stored.row.state}, which this process did not expect`);
      return this.transition(stored.row, { kind: 'mark-dirty' });
    }
    this.mirrorRow(stored.row);
    return stored.row;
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

/**
 * Whether `stored` is what a build under `versions` makes of its row
 * `mirrored`: its publication, or the start of the next build. No dirty mark
 * came between the two, and the layer maintained every write since, as it does
 * for each read graph with a row in the mirror, so the contents are the
 * build's: whole where it published, and as far as its record says elsewhere.
 */
function isBuildsOwnChange(mirrored: ReadGraphStateRow | undefined, stored: ReadGraphStateRow, versions: ReadGraphVersions): boolean {
  if (mirrored?.state !== 'building' && mirrored?.state !== 'rebuilding') return false;
  return sameReadGraphRow(stored, nextReadGraphState(mirrored, { kind: 'publish-ready' }))
    || sameReadGraphRow(stored, rebuildReadGraphFrom(mirrored, versions));
}

export function sameReadGraphRow(left: ReadGraphStateRow | undefined, right: ReadGraphStateRow | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.readGraph === right.readGraph && left.state === right.state && left.generation === right.generation
    && left.ruleVersion === right.ruleVersion && left.builderVersion === right.builderVersion;
}
