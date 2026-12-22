// SPDX-License-Identifier: Apache-2.0

import { PeerQueueRetries, type SyncReconcilerAttemptOutcome } from './attempt-accounting.js';
import {
  syncOnConnectGraphScopeCovers,
  widenSyncOnConnectGraphScope,
  type SyncOnConnectGraphScope,
} from './graph-scope.js';

export type SyncOnConnectErrorHandler = (
  remotePeer: string,
  error: unknown,
) => void | Promise<void>;
export type SyncOnConnectSchedulerInternalStage =
  | 'lane-error-handler'
  | 'runner-finalizer'
  | 'scheduler-drain';

// Budget one selected pass, one ordinary pass and one follow-up per job.
// Later work gets a fresh runner even when authority keeps changing.
const MAX_PASSES_PER_JOB = 3;

interface OrdinaryLane {
  readonly kind: 'ordinary';
  readonly handleSyncError: SyncOnConnectErrorHandler;
  readonly contextGraphIds: SyncOnConnectGraphScope;
}

interface SelectedLane<SelectedPlan> {
  readonly kind: 'selected';
  readonly handleSyncError: SyncOnConnectErrorHandler;
  readonly recoveryPlan?: SelectedPlan;
}

type PendingLane<SelectedPlan> = OrdinaryLane | SelectedLane<SelectedPlan>;

interface PendingWork<SelectedPlan> {
  selected: SelectedLane<SelectedPlan> | null;
  ordinary: OrdinaryLane | null;
}

interface PeerJob<SelectedPlan> {
  readonly pending: PendingWork<SelectedPlan>;
  continuation: boolean;
  readonly retries: PeerQueueRetries;
  /** Graphs this job's ordinary passes have claimed so far. */
  startedOrdinaryScope: SyncOnConnectGraphScope;
  runner: SyncOnConnectPeerJobRunner<SelectedPlan> | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface SyncOnConnectPeerJobRunner<SelectedPlan> {
  /** Execute the explicit automatic-selected-then-ordinary phase plan. */
  readonly runAutomaticSelectedThenOrdinary: (
    contextGraphIds?: SyncOnConnectGraphScope,
  ) => Promise<SyncReconcilerAttemptOutcome>;
  readonly runSelected: (
    recoveryPlan?: SelectedPlan,
  ) => Promise<SyncReconcilerAttemptOutcome>;
  /** Discard deferred accounting when the owning peer job is cancelled. */
  readonly cancel: () => void;
  /** Commit the job's combined reconciler accounting exactly once. */
  readonly finish: (retries?: PeerQueueRetries) => void;
}

export interface SyncOnConnectPeerSchedulerCallbacks<SelectedPlan> {
  /** One runner owns every phase and the combined outcome for one peer job. */
  readonly createJob: (
    remotePeer: string, continuation?: boolean,
  ) => SyncOnConnectPeerJobRunner<SelectedPlan>;
  /** Observe contained scheduler/consumer failures without breaking cleanup. */
  readonly onInternalError: (
    remotePeer: string,
    error: unknown,
    stage: SyncOnConnectSchedulerInternalStage,
  ) => void | Promise<void>;
}

/**
 * One timer and one normalized pair of pending slots per remote peer.
 * Selected work always drains first; ordinary work is admitted at most once
 * per graph: a pending pass widens to cover a new request, and a request the
 * job's started passes do not cover runs after them.
 */
export class SyncOnConnectPeerScheduler<SelectedPlan> {
  private readonly jobs = new Map<string, PeerJob<SelectedPlan>>();
  private closed = false;

  constructor(
    private readonly callbacks: SyncOnConnectPeerSchedulerCallbacks<SelectedPlan>,
  ) {}

  get size(): number {
    return this.jobs.size;
  }

  has(remotePeer: string): boolean {
    return this.jobs.has(remotePeer);
  }

  /** Cancel pending timers and fence final accounting from already running jobs. */
  close(): void {
    this.closed = true;
    for (const peer of this.jobs.keys()) this.clear(peer);
  }

  clear(remotePeer: string): void {
    const job = this.jobs.get(remotePeer);
    if (job?.timer !== null && job?.timer !== undefined) clearTimeout(job.timer);
    job?.runner?.cancel();
    this.jobs.delete(remotePeer);
  }

  enqueueOrdinary(
    remotePeer: string,
    handleSyncError: SyncOnConnectErrorHandler,
    delayMs: number,
    contextGraphIds: SyncOnConnectGraphScope = null,
  ): boolean {
    return this.queueOrdinary(remotePeer, handleSyncError, delayMs, contextGraphIds, 'connect');
  }

  enqueueAuthority(remotePeer: string, onError: SyncOnConnectErrorHandler, delayMs: number, scope: SyncOnConnectGraphScope) {
    return this.admitAuthority(remotePeer, onError, delayMs, scope).changed;
  }

  admitAuthority(remotePeer: string, onError: SyncOnConnectErrorHandler, delayMs: number, scope: SyncOnConnectGraphScope) {
    const changed = this.queueOrdinary(remotePeer, onError, delayMs, scope, 'authority');
    const queue = this.jobs.get(remotePeer);
    // A pending pass that already covers this acceptance still needs the
    // admission override. Continuations already run under prior admission.
    return { changed, overrideBackoff: !!queue && !queue.continuation };
  }

  private queueOrdinary(remotePeer: string, handleSyncError: SyncOnConnectErrorHandler, delayMs: number,
    contextGraphIds: SyncOnConnectGraphScope, source: 'connect' | 'authority'): boolean {
    if (this.closed) return false;
    const existing = this.jobs.get(remotePeer);
    if (existing === undefined) {
      this.schedule(remotePeer, {
        kind: 'ordinary',
        handleSyncError,
        contextGraphIds,
      }, delayMs);
      return true;
    }
    // A running pass predates a new acceptance, but still covers a repeat
    // connection. Do not let that repeat widen or take over a queued catch-up.
    if (source === 'connect'
      && syncOnConnectGraphScopeCovers(existing.startedOrdinaryScope, contextGraphIds)) return false;
    const pending = existing.pending.ordinary;
    if (pending !== null) {
      const widened = widenSyncOnConnectGraphScope(pending.contextGraphIds, contextGraphIds);
      if (widened === pending.contextGraphIds) return false;
      // A whole-scope request owns the widened pass and its error reporting.
      existing.pending.ordinary = {
        kind: 'ordinary',
        handleSyncError: contextGraphIds === null ? handleSyncError : pending.handleSyncError,
        contextGraphIds: widened,
      };
      return true;
    }
    existing.pending.ordinary = {
      kind: 'ordinary',
      handleSyncError,
      contextGraphIds,
    };
    return true;
  }

  enqueueSelected(
    remotePeer: string,
    handleSyncError: SyncOnConnectErrorHandler,
    delayMs: number,
    recoveryPlan?: SelectedPlan,
  ): boolean {
    if (this.closed) return false;
    const lane: SelectedLane<SelectedPlan> = {
      kind: 'selected',
      handleSyncError,
      ...(recoveryPlan === undefined ? {} : { recoveryPlan }),
    };
    const existing = this.jobs.get(remotePeer);
    if (existing === undefined) {
      this.schedule(remotePeer, lane, delayMs);
      return true;
    }
    existing.pending.selected = lane;
    return true;
  }

  private schedule(
    remotePeer: string,
    lane: PendingLane<SelectedPlan>,
    delayMs: number,
  ): void {
    const job: PeerJob<SelectedPlan> = {
      pending: {
        selected: lane.kind === 'selected' ? lane : null,
        ordinary: lane.kind === 'ordinary' ? lane : null,
      },
      runner: null, timer: null, continuation: false, startedOrdinaryScope: new Set(), retries: new PeerQueueRetries(),
    };
    this.jobs.set(remotePeer, job);
    this.arm(remotePeer, job, delayMs);
  }

  private arm(remotePeer: string, job: PeerJob<SelectedPlan>, delayMs: number): void {
    job.timer = setTimeout(() => {
      job.timer = null;
      // Lane and finalizer failures are routed inside drain. Keep an observable
      // terminal boundary for genuinely unexpected scheduler defects.
      void this.drain(remotePeer, job).catch((error: unknown) => {
        void this.reportInternalError(remotePeer, error, 'scheduler-drain');
      });
    }, delayMs);
  }

  private async drain(remotePeer: string, job: PeerJob<SelectedPlan>): Promise<void> {
    let rollover = false;
    let runner: SyncOnConnectPeerJobRunner<SelectedPlan> | null = null;
    try {
      let lane = this.claimNext(job);
      if (lane === null) return;
      try {
        runner = job.runner = this.callbacks.createJob(remotePeer, job.continuation);
      } catch (error: unknown) {
        // Construction owns the whole accepted peer job, not just the lane
        // claimed first. Snapshot and fail every accepted lane before
        // releasing the peer so no successful enqueue disappears silently.
        const failedLanes: PendingLane<SelectedPlan>[] = [lane];
        let pendingLane = this.claimNext(job);
        while (pendingLane !== null) {
          failedLanes.push(pendingLane);
          pendingLane = this.claimNext(job);
        }
        // Release before invoking consumers: an error handler may immediately
        // enqueue a replacement job, which the outer finalizer must not erase.
        if (this.jobs.get(remotePeer) === job) this.jobs.delete(remotePeer);
        for (const failedLane of failedLanes) {
          try {
            await failedLane.handleSyncError(remotePeer, error);
          } catch (consumerError: unknown) {
            // Consumer failures are terminally contained by scheduler ownership;
            // continue notifying the remaining accepted lanes.
            await this.reportInternalError(
              remotePeer,
              consumerError,
              'lane-error-handler',
            );
          }
        }
        return;
      }
      let passes = 0;
      while (this.jobs.get(remotePeer) === job) {
        try {
          if (lane.kind === 'selected') {
            await runner.runSelected(lane.recoveryPlan);
          } else {
            await runner.runAutomaticSelectedThenOrdinary(lane.contextGraphIds);
          }
        } catch (error: unknown) {
          if (this.closed) return;
          // Error ownership belongs to the lane that actually failed. A later
          // enqueue may replace a pending selected lane, but it must never
          // redirect an already-running lane's rejection to the newer caller.
          try {
            await lane.handleSyncError(remotePeer, error);
          } catch (consumerError: unknown) {
            await this.reportInternalError(
              remotePeer,
              consumerError,
              'lane-error-handler',
            );
          }
        }
        if (this.jobs.get(remotePeer) !== job) return;
        // The queue keeps both pending slots and connection coverage across turns.
        if (++passes === MAX_PASSES_PER_JOB && (job.pending.ordinary || job.pending.selected)) {
          rollover = job.continuation = true;
          return;
        }
        lane = this.claimNext(job);
        if (lane === null) return;
      }
    } finally {
      // Terminal jobs detach before finish. A rollover keeps the queue
      // installed so reentrant admissions merge and clear() can cancel it.
      job.runner = null;
      if (!rollover && this.jobs.get(remotePeer) === job) this.jobs.delete(remotePeer);
      try { runner?.finish(job.retries); }
      catch (error) { await this.reportInternalError(remotePeer, error, 'runner-finalizer'); }
      if (rollover && this.jobs.get(remotePeer) === job) this.arm(remotePeer, job, 0);
    }
  }

  private async reportInternalError(
    remotePeer: string,
    error: unknown,
    stage: SyncOnConnectSchedulerInternalStage,
  ): Promise<void> {
    if (this.closed) return;
    try {
      await this.callbacks.onInternalError(remotePeer, error, stage);
    } catch {
      // The diagnostic sink is advisory and must not break scheduler cleanup.
    }
  }

  private claimNext(job: PeerJob<SelectedPlan>): PendingLane<SelectedPlan> | null {
    if (job.pending.selected !== null) {
      const selected = job.pending.selected;
      job.pending.selected = null;
      return selected;
    }
    if (job.pending.ordinary !== null) {
      const ordinary = job.pending.ordinary;
      job.pending.ordinary = null;
      job.startedOrdinaryScope = widenSyncOnConnectGraphScope(
        job.startedOrdinaryScope,
        ordinary.contextGraphIds,
      );
      return ordinary;
    }
    return null;
  }
}
