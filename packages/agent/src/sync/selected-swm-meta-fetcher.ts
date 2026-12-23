// SPDX-License-Identifier: Apache-2.0

import type { OperationContext } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import {
  getSyncCheckpointKey,
  type SelectedSwmMetaRetentionScope,
} from './checkpoint/state.js';
import { estimateQuadHeapBytes } from './memory-telemetry.js';
import {
  SyncPageAccumulationLimitError,
  type SyncPageResult,
} from './requester/page-fetch.js';
import type {
  SharedMemoryMetadataFetchRequest,
  SharedMemoryMetadataFetcher,
} from './requester/shared-memory-sync.js';
import type {
  SelectedSwmMetaRetentionLease,
  SelectedSwmMetaRetentionReservation,
} from './selected-swm-meta-budget.js';
import type { SyncWorkAdmission } from './work-admission.js';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from './durable-session.js';
import {
  SelectedManifestBoundSnapshotWalk,
} from './requester/manifest-bound-snapshot-walk.js';

/**
 * Consecutive shared-pool yields a lease absorbs before returning its prefix.
 *
 * Low enough that a mutual stall resolves in passes rather than waiting out the
 * retention TTL, high enough that an ordinary sibling transfer — which commits
 * and frees its rows within a pass or two — is never made to restart.
 */
const MAX_CONSECUTIVE_SHARED_POOL_YIELDS = 3;

/**
 * Longest wait of a transfer for the metadata pool.
 *
 * A fetch in flight for a small manifest answers many times within it. A
 * transfer that waits behind slower fetches keeps its place in the sync
 * admission, in its peer's queue and in the walk of its job meanwhile, so it
 * gives up and ends as it did before it could wait.
 */
const MAX_POOL_WAIT_MS = 10_000;

/** Exact metadata prefix retained only by one selected-provider transfer owner. */
interface SelectedSwmMetaContinuationState {
  quads: Quad[];
  bytesEstimate: number;
  nextOffset: number;
  checkpointKey: string;
  requesterScope: SelectedSwmMetaRetentionScope;
  /** Incremented whenever the responder restarts this prefix from offset zero. */
  generation: number;
  completed: boolean;
  /** Prefix expiry; terminal metadata has no prefix retention clock. */
  metadataExpiresAtMs: number;
  /** Independent continuation created only after metadata is complete. */
  snapshotWalk?: SelectedManifestBoundSnapshotWalk;
  /**
   * The walk, and how many of its refs were resolved, when a round of the
   * current outer invocation first replayed this completed manifest.
   */
  replayedAt?: {
    readonly walk: SelectedManifestBoundSnapshotWalk | undefined;
    readonly resolved: number;
  };
  retentionLease: SelectedSwmMetaRetentionLease;
  /** Consecutive shared-pool yields since this prefix last grew. */
  sharedPoolYields: number;
  /** Retryable transport interruptions of the latest fetch for this manifest. */
  transportInterruptions: number;
}

export interface SelectedSwmMetaFetcher {
  readonly strategy: SharedMemoryMetadataFetcher;
  continuation(contextGraphId: string): SelectedSwmMetaContinuation;
}

interface SelectedSwmMetaRetentionState {
  readonly retained: boolean;
  /** Earliest independent Context Graph prefix expiry. */
  readonly nextExpiryAtMs: number | undefined;
}

interface SelectedSwmMetaFetcherLifecycle {
  /** Release expired inactive prefixes while an outer peer operation is live. */
  pruneExpiredPrefixes(): SelectedSwmMetaRetentionState;
  /**
   * Drop terminal/empty state at an outer reconciler boundary and describe the
   * useful incomplete prefix that remains eligible for a later invocation.
   */
  settleOuterInvocation(): SelectedSwmMetaRetentionState;
  /**
   * Whether the graph's continuation is kept: a metadata prefix holding rows,
   * or a complete manifest whose snapshot walk is incomplete.
   */
  retains(contextGraphId: string): boolean;
  /**
   * Release the graph's continuation, unless a fetch of it is in flight, while
   * an outer peer operation for other graphs may be live.
   */
  forget(contextGraphId: string): SelectedSwmMetaRetentionState;
  cleanup(): void;
}

const selectedSwmMetaFetcherLifecycles = new WeakMap<
SelectedSwmMetaFetcher,
SelectedSwmMetaFetcherLifecycle
>();

/**
 * One peer's complete retained-prefix lifecycle.
 *
 * The coordinator only registers these owners by peer. Serialization, outer
 * invocation boundaries, independent prefix expiry, failure cleanup, and
 * shutdown drain all remain behind this single API.
 */
export class SelectedSwmMetaTransferOwner {
  readonly #now: () => number;

  readonly #onIdle: (() => void) | undefined;

  #fetcher: SelectedSwmMetaFetcher | undefined;

  #tail: Promise<void> = Promise.resolve();

  #expiryTimer: ReturnType<typeof setTimeout> | undefined;

  #active = false;

  #pendingRuns = 0;

  #closed = false;

  constructor(options: {
    readonly now?: () => number;
    readonly onIdle?: () => void;
  } = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#onIdle = options.onIdle;
  }

  run<T>(
    createFetcher: () => SelectedSwmMetaFetcher,
    operation: (fetcher: SelectedSwmMetaFetcher) => Promise<T>,
  ): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closedError());
    this.#pendingRuns += 1;
    const execute = this.#tail.then(async () => {
      if (this.#closed) throw this.#closedError();
      this.#active = true;
      try {
        const retainedBeforeRun = this.#fetcher
          ? this.#lifecycle(this.#fetcher).settleOuterInvocation()
          : undefined;
        if (this.#fetcher && !retainedBeforeRun?.retained) {
          this.#releaseFetcher();
        }
        const fetcher = this.#fetcher ?? createFetcher();
        // Resolve the private lifecycle before retaining a newly-created
        // fetcher, so an invalid factory cannot become owner state.
        this.#lifecycle(fetcher);
        this.#fetcher = fetcher;
        let succeeded = false;
        try {
          const result = await operation(fetcher);
          succeeded = true;
          return result;
        } finally {
          if (!succeeded) {
            this.#releaseFetcher();
          } else {
            const retention = this.#lifecycle(fetcher).settleOuterInvocation();
            if (!retention.retained) {
              this.#releaseFetcher();
            } else {
              this.#scheduleExpiry(retention.nextExpiryAtMs);
            }
          }
        }
      } finally {
        this.#active = false;
      }
    });
    const settled = execute.then(() => undefined, () => undefined);
    this.#tail = settled;
    void settled.then(() => {
      this.#pendingRuns -= 1;
      this.#notifyIdle();
    });
    return execute;
  }

  isIdle(): boolean {
    return this.#pendingRuns === 0 && !this.#fetcher;
  }

  /** Whether this owner keeps a continuation of the graph. */
  retains(contextGraphId: string): boolean {
    return this.#fetcher !== undefined && this.#lifecycle(this.#fetcher).retains(contextGraphId);
  }

  /**
   * Let the graph's continuation go, since another owner of the peer runs the
   * graph next. The peer keeps one session of a graph for this node, which the
   * other owner's fresh start replaces, so this owner's could no longer resume.
   */
  forget(contextGraphId: string): void {
    if (this.#closed || !this.#fetcher) return;
    const retention = this.#lifecycle(this.#fetcher).forget(contextGraphId);
    if (retention.retained) {
      this.#scheduleExpiry(retention.nextExpiryAtMs);
    } else if (!this.#active) {
      this.#releaseFetcher();
      this.#notifyIdle();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearExpiryTimer();
    await this.#tail;
    this.#releaseFetcher();
  }

  #lifecycle(fetcher: SelectedSwmMetaFetcher): SelectedSwmMetaFetcherLifecycle {
    const lifecycle = selectedSwmMetaFetcherLifecycles.get(fetcher);
    if (!lifecycle) {
      throw new Error('Selected SWM metadata owner received an unowned fetcher');
    }
    return lifecycle;
  }

  #releaseFetcher(): void {
    if (this.#fetcher) this.#lifecycle(this.#fetcher).cleanup();
    this.#fetcher = undefined;
    this.#clearExpiryTimer();
  }

  #clearExpiryTimer(): void {
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
  }

  #scheduleExpiry(nextExpiryAtMs: number | undefined): void {
    this.#clearExpiryTimer();
    if (nextExpiryAtMs === undefined || this.#closed) return;
    const delayMs = Math.max(1, nextExpiryAtMs - this.#now());
    this.#expiryTimer = setTimeout(() => {
      this.#expiryTimer = undefined;
      if (this.#closed || !this.#fetcher) return;
      // The fetcher protects active CGs, allowing this peer owner to reclaim
      // expired siblings even while another CG's operation is in flight.
      const retention = this.#lifecycle(this.#fetcher).pruneExpiredPrefixes();
      if (!retention.retained) {
        if (!this.#active) {
          this.#releaseFetcher();
          this.#notifyIdle();
        }
        return;
      }
      this.#scheduleExpiry(retention.nextExpiryAtMs);
    }, delayMs);
    this.#expiryTimer.unref?.();
  }

  #closedError(): Error {
    const error = new Error('Selected SWM metadata transfer owner is closed');
    error.name = 'AbortError';
    return error;
  }

  #notifyIdle(): void {
    if (this.isIdle()) this.#onIdle?.();
  }
}

/** Immutable continuation evidence captured immediately after one SWM round. */
export interface SelectedSwmMetaContinuation {
  readonly progress: number | undefined;
  readonly generation: number;
  readonly completed: boolean;
  /**
   * Retryable transport interruptions of the latest fetch for this manifest:
   * its stream broke and a page was sent again, or the fetch ended on one.
   * Omitted or zero for a fetch that ended complete or at its deadline on a
   * quiet transport.
   */
  readonly transportInterruptions?: number;
}

interface SelectedMetaPageFetchRequest {
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphId: string;
  readonly graphUri: string;
  readonly deadline: number;
  readonly workAdmission: SyncWorkAdmission;
  readonly returnAcceptedPrefixOnRetryableTransportFailure: true;
  readonly requesterScope: SelectedSwmMetaRetentionScope;
  readonly maxAcceptedQuads: number;
  readonly maxAcceptedHeapBytesEstimate: number;
}

/**
 * Build the selected-only metadata strategy outside the generic SWM pipeline.
 *
 * It owns responder-session scoping, exact prefix retention, process-wide
 * reservations and the one bounded fresh-generation retry. The generic
 * requester sees only a normal metadata page plus a voluntary-yield bit.
 */
export function createSelectedSwmMetaFetcher(options: {
  readonly remotePeerId: string;
  readonly requesterScope: SelectedSwmMetaRetentionScope;
  readonly retentionBudget: { lease(): SelectedSwmMetaRetentionLease };
  readonly fetchPage: (request: SelectedMetaPageFetchRequest) => Promise<SyncPageResult>;
  readonly deleteCheckpoint: (checkpointKey: string) => void;
  readonly now?: () => number;
  readonly retentionTtlMs?: number;
}): SelectedSwmMetaFetcher {
  const states = new Map<string, SelectedSwmMetaContinuationState>();
  const completedContextGraphs = new Set<string>();
  const activeContextGraphs = new Set<string>();
  const now = options.now ?? (() => Date.now());
  const retentionTtlMs = options.retentionTtlMs ?? DURABLE_DATA_SYNC_SESSION_TTL_MS;
  if (!Number.isSafeInteger(retentionTtlMs) || retentionTtlMs <= 0) {
    throw new Error(`Invalid selected SWM metadata retention TTL: ${retentionTtlMs}`);
  }

  const release = (
    contextGraphId: string,
    state = states.get(contextGraphId),
  ): void => {
    states.delete(contextGraphId);
    if (!state) return;
    options.deleteCheckpoint(state.checkpointKey);
    state.retentionLease.release();
  };

  const ensureState = (contextGraphId: string): SelectedSwmMetaContinuationState => {
    const existing = states.get(contextGraphId);
    if (existing) return existing;
    completedContextGraphs.delete(contextGraphId);
    const checkpointKey = getSyncCheckpointKey(
      options.remotePeerId,
      contextGraphId,
      true,
      'meta',
      undefined,
      undefined,
      undefined,
      undefined,
      options.requesterScope,
    );
    // A prefix is coordinator-local. A checkpoint without that byte-identical
    // prefix cannot be resumed, even if a previous process left it behind.
    options.deleteCheckpoint(checkpointKey);
    const state: SelectedSwmMetaContinuationState = {
      quads: [],
      bytesEstimate: 0,
      nextOffset: 0,
      checkpointKey,
      requesterScope: options.requesterScope,
      generation: 0,
      completed: false,
      metadataExpiresAtMs: 0,
      retentionLease: options.retentionBudget.lease(),
      sharedPoolYields: 0,
      transportInterruptions: 0,
    };
    states.set(contextGraphId, state);
    return state;
  };

  const hasRetainedMetadataPrefix = (state: SelectedSwmMetaContinuationState): boolean => (
    !state.completed
    && state.nextOffset > 0
    && state.quads.length > 0
  );

  const hasIncompleteSnapshotWalk = (state: SelectedSwmMetaContinuationState): boolean => {
    const walk = state.snapshotWalk;
    return state.completed && walk?.incomplete === true;
  };

  const hasRetainedContinuation = (state: SelectedSwmMetaContinuationState): boolean => (
    hasRetainedMetadataPrefix(state) || hasIncompleteSnapshotWalk(state)
  );

  /** A round of this outer invocation replayed the manifest and its walk resolved nothing more. */
  const replayedWithoutProgress = (state: SelectedSwmMetaContinuationState): boolean => {
    const replayed = state.replayedAt;
    if (replayed === undefined) return false;
    const resolvedBefore = state.snapshotWalk === replayed.walk ? replayed.resolved : 0;
    return (state.snapshotWalk?.resolvedCount() ?? 0) <= resolvedBefore;
  };

  const retainedContinuationExpiry = (
    state: SelectedSwmMetaContinuationState,
  ): number | undefined => {
    if (hasRetainedMetadataPrefix(state)) return state.metadataExpiresAtMs;
    if (hasIncompleteSnapshotWalk(state)) return state.snapshotWalk?.expiresAtMs;
    return undefined;
  };

  const pruneExpiredStates = (): void => {
    for (const [contextGraphId, state] of states) {
      // This fetcher owns multiple Context Graphs for one peer. The
      // coordinator's timer is intentionally peer-wide, so enforce each CG's
      // independent TTL at every serialized fetch boundary and timer tick.
      // Completed/empty state keeps its existing outer-invocation lifecycle.
      const expiryAtMs = retainedContinuationExpiry(state);
      if (
        !activeContextGraphs.has(contextGraphId)
        && expiryAtMs !== undefined
        && expiryAtMs <= now()
      ) {
        release(contextGraphId, state);
        completedContextGraphs.delete(contextGraphId);
      }
    }
  };

  const retentionState = (): SelectedSwmMetaRetentionState => {
    const expiringInactiveStates = [...states.entries()]
      .filter(([contextGraphId, state]) => (
        !activeContextGraphs.has(contextGraphId)
        && hasRetainedContinuation(state)
      ));
    return {
      retained: states.size > 0,
      nextExpiryAtMs: expiringInactiveStates.length > 0
        ? Math.min(...expiringInactiveStates.flatMap(([, state]) => {
          const expiryAtMs = retainedContinuationExpiry(state);
          return expiryAtMs === undefined ? [] : [expiryAtMs];
        }))
        : undefined,
    };
  };

  const fetchRetained = async (
    request: SharedMemoryMetadataFetchRequest,
    state: SelectedSwmMetaContinuationState,
    allowFreshRestartRetry: boolean,
    restarted?: SelectedSwmMetaRetentionReservation,
  ): Promise<SyncPageResult> => {
    // Reserve before yielding to transport. Overlapping selected invocations
    // therefore cannot both spend the same process-wide free allowance.
    let reservation = restarted ?? state.retentionLease.reserve();
    // Every fetch reserves a whole prefix allowance before it starts, so the
    // pool admits only a few transfers at once however little they then
    // retain. A transfer that holds nothing yet has no prefix to protect, and
    // the continuation ledger grants no later pass to a round without
    // progress: yielding here would report a timed-out page for a peer that
    // was never asked. So while fetches are in flight it waits in line, and
    // the budget hands it a whole allowance, never a share, once that leaves
    // the transfers that are between two passes over their manifest the room
    // for the next one. It waits for at most half of its work allowance, so
    // that a transfer that does get the pool still has time to ask its peer,
    // and never longer than `MAX_POOL_WAIT_MS`.
    if (
      reservation.exhaustion === 'shared'
      && state.nextOffset === 0
      && state.quads.length === 0
    ) {
      reservation.release();
      const whole = await state.retentionLease.reserveWholeAllowance(
        Math.min(
          MAX_POOL_WAIT_MS,
          Math.floor(request.workAdmission.capTimeout(Number.MAX_SAFE_INTEGER) / 2),
        ),
        request.signal,
      );
      if (request.signal?.aborted) {
        // A recovery revoked while it waited neither holds the pool nor asks
        // its peer.
        whole?.release();
        request.signal.throwIfAborted();
      }
      // Without a grant the transfer yields below, as it did before it could
      // wait. It must not reserve again: what is free now is the room the
      // budget kept for transfers that go on with their manifest.
      if (whole) reservation = whole;
    }
    const exhaustion = reservation.exhaustion;
    if (exhaustion === 'shared') {
      // Sibling transfers hold the whole process-wide allowance. Spending a
      // fetch here cannot succeed — the first returned row exceeds a zero
      // allowance — and the thrown accumulation limit is fail-closed, so it
      // would also discard the prefix this invocation already paid for. Yield
      // the retained prefix instead: the continuation ledger sees no progress,
      // bounds its own passes, and a later pass runs once capacity frees.
      // `prefix` exhaustion is NOT yielded: that ceiling is this lease's own
      // and no later pass can widen it, so it must keep failing closed.
      reservation.release();
      state.sharedPoolYields += 1;
      if (
        state.sharedPoolYields >= MAX_CONSECUTIVE_SHARED_POOL_YIELDS
        && (state.nextOffset > 0 || state.quads.length > 0)
      ) {
        // Yielding alone cannot create capacity: what this lease holds is the
        // committed prefix, not the reservation it just released. When every
        // lease is in that position — each below its own prefix ceiling, the
        // pool full of retained prefixes — waiting is a mutual stall that only
        // the retention TTL would break, minutes later, by expiring every
        // prefix at once. Hand this lease's rows back instead so some transfer
        // can advance now. This one restarts from offset zero on a later pass;
        // that is the cost of guaranteeing forward progress, and it is paid by
        // the lease that has waited longest without growing.
        options.deleteCheckpoint(state.checkpointKey);
        state.retentionLease.replace(0, 0);
        state.quads = [];
        state.bytesEstimate = 0;
        state.nextOffset = 0;
        state.completed = false;
        state.metadataExpiresAtMs = 0;
        state.snapshotWalk = undefined;
        state.generation += 1;
        state.sharedPoolYields = 0;
        completedContextGraphs.delete(request.contextGraphId);
      }
      return {
        quads: state.quads,
        bytesReceived: 0,
        resumedFromOffset: state.nextOffset,
        nextOffset: state.nextOffset,
        checkpointKey: state.checkpointKey,
        completed: false,
        timedOut: true,
      };
    }
    try {
      const fetched = await options.fetchPage({
        ...request,
        returnAcceptedPrefixOnRetryableTransportFailure: true,
        requesterScope: state.requesterScope,
        maxAcceptedQuads: reservation.maxRows,
        maxAcceptedHeapBytesEstimate: reservation.maxBytesEstimate,
      });
      state.transportInterruptions += fetched.transportInterruptions ?? 0;
      const resumesPrefix = fetched.resumedFromOffset === state.nextOffset;
      const restartedFromZero = fetched.resumedFromOffset === 0;
      const previousGeneration = state.generation;
      const previousOffset = state.nextOffset;
      const previousRows = state.quads.length;
      if (!resumesPrefix && !restartedFromZero) {
        options.deleteCheckpoint(fetched.checkpointKey);
        completedContextGraphs.delete(request.contextGraphId);
        release(request.contextGraphId, state);
        throw new Error(
          `SWM metadata continuation offset mismatch for "${request.contextGraphId}": `
          + `retained=${state.nextOffset}, resumed=${fetched.resumedFromOffset}`,
        );
      }
      const fetchedBytesEstimate = fetched.quads.reduce(
        (total, quad) => total + estimateQuadHeapBytes(quad),
        0,
      );
      const nextRows = resumesPrefix
        ? state.quads.length + fetched.quads.length
        : fetched.quads.length;
      const nextBytesEstimate = resumesPrefix
        ? state.bytesEstimate + fetchedBytesEstimate
        : fetchedBytesEstimate;
      reservation.commitReplace(nextRows, nextBytesEstimate, fetched.completed);
      // This lease just grew, so any contention it waited through was the
      // transient kind. Start the stall counter over.
      state.sharedPoolYields = 0;
      if (resumesPrefix) {
        for (const quad of fetched.quads) state.quads.push(quad);
      } else {
        state.quads = fetched.quads;
        if (state.nextOffset > 0) state.generation += 1;
      }
      state.bytesEstimate = nextBytesEstimate;
      state.nextOffset = fetched.nextOffset;
      state.checkpointKey = fetched.checkpointKey;
      state.completed = fetched.completed;
      if (
        !state.completed
        && state.nextOffset > 0
        && state.quads.length > 0
        && (
          state.generation !== previousGeneration
          || state.nextOffset > previousOffset
          || state.quads.length > previousRows
        )
      ) {
        // Each Context Graph owns an independent sliding expiry. Progress on a
        // sibling CG cannot keep an abandoned prefix resident.
        state.metadataExpiresAtMs = now() + retentionTtlMs;
      }
      if (state.completed) completedContextGraphs.add(request.contextGraphId);
      return { ...fetched, quads: state.quads };
    } catch (error) {
      try {
        if (
          allowFreshRestartRetry
          && error instanceof SyncPageAccumulationLimitError
          && error.responderSessionStartedFresh === true
          && state.nextOffset > 0
        ) {
          // The responder replaced its immutable row-list. Drop the obsolete
          // full prefix and retry once with the full bounded allowance. The
          // lease takes the failed reservation back, drops the prefix and
          // reserves again in one step, so that no waiting transfer is handed
          // the allowance in between.
          options.deleteCheckpoint(state.checkpointKey);
          const fresh = state.retentionLease.restart();
          state.quads = [];
          state.bytesEstimate = 0;
          state.nextOffset = 0;
          state.completed = false;
          state.metadataExpiresAtMs = 0;
          state.snapshotWalk = undefined;
          state.generation += 1;
          completedContextGraphs.delete(request.contextGraphId);
          return fetchRetained(request, state, false, fresh);
        }
        if (exhaustion === 'prefix' && error instanceof SyncPageAccumulationLimitError) {
          // The responder's rejection of a zero allowance is the symptom; the
          // cause is local and already known here — this lease's retained prefix
          // is at its own per-CG ceiling, which no later pass widens. The fetch
          // still goes out because only the responder can report that it started
          // a fresh session (handled above), but an operator reading the log
          // deserves the limit to raise rather than an accumulation failure that
          // looks like a peer problem.
          error.message = `${error.message} — the retained selected-SWM metadata `
            + `prefix for "${request.contextGraphId}" is at its own per-Context-Graph `
            + `ceiling (${state.quads.length} rows / ${state.bytesEstimate} bytes retained); `
            + 'raise syncResponderSnapshotLimits.local.rows / local.bytesEstimate to '
            + 'carry a larger manifest';
        }
        // Only an incomplete result returned by the page fetcher is resumable.
        // Every thrown boundary is fail-closed: discard the prefix and its exact
        // responder cursor before propagating the original error unchanged.
        // The lease gives its reservation back together with the prefix, so
        // waiting transfers decide once, on all that the failure frees.
        release(request.contextGraphId, state);
      } finally {
        // Taken back already when the lease restarted or was released.
        reservation.release();
      }
      throw error;
    }
  };

  const strategy: SharedMemoryMetadataFetcher = {
    async fetch(request) {
      pruneExpiredStates();
      const state = ensureState(request.contextGraphId);
      activeContextGraphs.add(request.contextGraphId);
      // The count speaks for this fetch only, also when it replays a manifest
      // that is already complete or yields before it asks the peer.
      state.transportInterruptions = 0;
      try {
        if (state.completed) {
          state.replayedAt ??= {
            walk: state.snapshotWalk,
            resolved: state.snapshotWalk?.resolvedCount() ?? 0,
          };
          return {
            result: {
              quads: state.quads,
              bytesReceived: 0,
              resumedFromOffset: state.nextOffset,
              nextOffset: state.nextOffset,
              checkpointKey: state.checkpointKey,
              completed: true,
              timedOut: false,
            },
            continuationYielded: false,
          };
        }
        const result = await fetchRetained(request, state, true);
        return { result, continuationYielded: !state.completed };
      } finally {
        activeContextGraphs.delete(request.contextGraphId);
        pruneExpiredStates();
      }
    },
    release,
    snapshotWalk(contextGraphId, orderedManifest) {
      const state = states.get(contextGraphId);
      if (!state?.completed) {
        return new SelectedManifestBoundSnapshotWalk(orderedManifest, {
          now,
          retentionTtlMs,
          canMutate: () => false,
        });
      }
      const retainedWalk = state.snapshotWalk;
      let walk: SelectedManifestBoundSnapshotWalk;
      walk = retainedWalk?.matches(orderedManifest)
        ? retainedWalk
        : new SelectedManifestBoundSnapshotWalk(orderedManifest, {
          now,
          retentionTtlMs,
          canMutate: () => states.get(contextGraphId) === state
            && state.snapshotWalk === walk,
        });
      state.snapshotWalk = walk;
      return walk;
    },
  };

  const fetcher: SelectedSwmMetaFetcher = {
    strategy,
    continuation: (contextGraphId) => {
      const state = states.get(contextGraphId);
      return {
        progress: state?.nextOffset,
        generation: state?.generation ?? 0,
        completed: completedContextGraphs.has(contextGraphId),
        transportInterruptions: state?.transportInterruptions ?? 0,
      };
    },
  };
  selectedSwmMetaFetcherLifecycles.set(fetcher, {
    pruneExpiredPrefixes() {
      pruneExpiredStates();
      return retentionState();
    },
    settleOuterInvocation() {
      pruneExpiredStates();
      for (const [contextGraphId, state] of states) {
        // A completed manifest remains useful only while its exact snapshot
        // walk is incomplete. That lets later bounded reconciler invocations
        // skip refs already materialized instead of spending every slice
        // re-reading the same prefix. Full walks, zero-ref manifests and empty
        // metadata state have no resumable work and are released immediately.
        //
        // Nor is it kept once a round replayed it and its walk resolved
        // nothing more. The ref the walk waits for may be one the peer no
        // longer serves: a Core drops the copy it keeps for a StorageACK once
        // the asset is in Verified Memory, and its current manifest no longer
        // names it. The next round reads the manifest again instead of asking
        // for that ref until the walk expires.
        const stalled = replayedWithoutProgress(state);
        state.replayedAt = undefined;
        if (!hasRetainedContinuation(state) || stalled) {
          release(contextGraphId, state);
          completedContextGraphs.delete(contextGraphId);
        } else {
          // Kept for a later invocation, which may never come: until one
          // fetches for it again, the pool keeps no room for its next pass.
          state.retentionLease.endRound();
        }
      }
      return retentionState();
    },
    retains(contextGraphId) {
      const state = states.get(contextGraphId);
      if (!state || !hasRetainedContinuation(state)) return false;
      const expiryAtMs = retainedContinuationExpiry(state);
      return activeContextGraphs.has(contextGraphId) || expiryAtMs === undefined || expiryAtMs > now();
    },
    forget(contextGraphId) {
      if (!activeContextGraphs.has(contextGraphId)) {
        release(contextGraphId);
        completedContextGraphs.delete(contextGraphId);
      }
      return retentionState();
    },
    cleanup() {
      for (const [contextGraphId, state] of states) release(contextGraphId, state);
      completedContextGraphs.clear();
    },
  });
  return fetcher;
}
