import type {
  SharedMemorySyncResult,
  SwmSnapshotCoverage,
} from '../dkg-agent-types.js';
import {
  SwmCatchupPassTracker,
  runSwmCatchupContinuations,
  shouldRunAnotherCatchupPass,
  type CatchupPassConfig,
  type CatchupPassDecision,
  type CatchupPassDecisionReason,
  type SwmCatchupProgressLedger,
} from './catchup-pass-policy.js';
import { SYNC_MIN_GRAPH_BUDGET_MS } from '../dkg-agent-constants.js';
import { classifyDurableProgress } from './durable-progress.js';
import {
  classifySelectedSwmRoundFreshness,
  type SelectedSwmFreshnessResolution,
} from './shared-memory-freshness.js';
import type { SyncContextGraphPriorityConfig } from './policy.js';
import type { SelectedSwmMetaContinuation } from './selected-swm-meta-fetcher.js';
import {
  MAX_CONSECUTIVE_PEER_TRANSPORT_FAILURES,
  runOrderedContextGraphSyncs,
  type ContextGraphSyncWork,
} from './requester/ordered-sync.js';

/** One completed selected-provider round and its immutable metadata evidence. */
export interface SelectedSwmContinuationRound {
  readonly result: SharedMemorySyncResult;
  readonly metadataContinuation: SelectedSwmMetaContinuation;
}

/**
 * The time a covered provider's retry gets instead of a full round: twice the
 * smallest budget any graph round is given. A stream that works again carries
 * pages past the kept prefix in that time; one that keeps breaking ends the
 * walk after it instead of holding the caller for a whole round.
 */
export const SELECTED_SWM_COVERED_RETRY_BUDGET_MS = 2 * SYNC_MIN_GRAPH_BUDGET_MS;

/** What the runner asks of one continuation pass. */
export interface SelectedSwmContinuationPass {
  /** A time limit shorter than the round's share of the peer budget. */
  readonly maxDurationMs: number;
}

export interface SelectedSwmContinuationUnit {
  readonly work: Omit<ContextGraphSyncWork<SelectedSwmContinuationRound>, 'run'> & {
    /** Runs one round; `pass` is given only for a pass with a limit of its own. */
    readonly run: (
      remainingContextGraphs: number,
      pass?: SelectedSwmContinuationPass,
    ) => Promise<SelectedSwmContinuationRound>;
  };
  readonly initialRound: SelectedSwmContinuationRound;
}

export interface SelectedSwmContinuationStop {
  readonly contextGraphId: string;
  readonly continuationPasses: number;
  readonly reason: CatchupPassDecisionReason;
}

export interface SelectedSwmContinuationProgress {
  readonly contextGraphId: string;
  readonly progressBefore: number;
  readonly progressAfter: number;
}

export interface SelectedSwmContinuationExecution {
  readonly summary: SharedMemorySyncResult;
  readonly freshnessResolution: SelectedSwmFreshnessResolution;
  /** Selected Context Graphs that did not prove exact snapshot completion. */
  readonly incompleteContextGraphIds: readonly string[];
}

export interface RunSelectedSwmContinuationsOptions {
  readonly providerPeerId: string;
  /** Paired public selected-provider work and its own initial round. */
  readonly units: readonly SelectedSwmContinuationUnit[];
  readonly priorities?: Readonly<SyncContextGraphPriorityConfig>;
  readonly passConfig: CatchupPassConfig;
  readonly nowMs: () => number;
  readonly emptyResult: () => SharedMemorySyncResult;
  readonly runWithAdmission: (
    item: ContextGraphSyncWork<SharedMemorySyncResult>,
    run: () => Promise<SharedMemorySyncResult>,
  ) => Promise<SharedMemorySyncResult>;
  readonly merge: (
    summary: SharedMemorySyncResult,
    part: SharedMemorySyncResult,
  ) => SharedMemorySyncResult;
  readonly markDeferred: (summary: SharedMemorySyncResult) => SharedMemorySyncResult;
  readonly isPeerTransportFailure?: (part: SharedMemorySyncResult) => boolean;
  /**
   * Whether the caller already holds this graph's shared memory from another
   * peer, asked before each continuation pass. While it does, a provider whose
   * latest round stored nothing, on a manifest whose transfer the transport
   * interrupted or on a round that failed after its manifest, gets its next
   * pass within `SELECTED_SWM_COVERED_RETRY_BUDGET_MS` instead of a full
   * round. No pass is taken away: a manifest that only ran out of round time,
   * and a complete manifest naming snapshots still missing here, keep theirs
   * at full length.
   */
  readonly coveredElsewhere?: (contextGraphId: string) => boolean;
  readonly onDeferred?: (
    item: ContextGraphSyncWork<SharedMemorySyncResult>,
    error: Error,
  ) => void;
  readonly onStop?: (stop: SelectedSwmContinuationStop) => void;
  readonly onBackpressure?: () => void;
  readonly onContinuation?: (progress: SelectedSwmContinuationProgress) => void;
  readonly onExpiredAfterAdmission?: (contextGraphId: string) => void;
}

interface SelectedSwmContinuationState {
  unit: SelectedSwmContinuationUnit;
  ledger: SelectedSwmContinuationLedger;
  planeProven: boolean;
  recoverableIncomplete: number;
  recoverableMetadataYields: number;
  metadataCompleted: boolean;
  completed: boolean;
}

type SelectedProgressDomain =
  | `metadata:${number}`
  | `post-metadata:${number}`
  | 'snapshot'
  | 'none';

/**
 * Selected-provider progress ledger.
 *
 * Metadata offsets and resolved snapshot counts are deliberately different
 * domains. A domain transition clears only the stall baseline, granting the
 * newly capable domain its first bounded pass while preserving the one global
 * continuation count, time budget and pass cap owned by the shared executor.
 */
class SelectedSwmContinuationLedger implements SwmCatchupProgressLedger {
  private readonly snapshotTracker = new SwmCatchupPassTracker<SwmSnapshotCoverage>();

  private metadataGeneration = 0;

  private metadataProgress = 0;

  private domain: SelectedProgressDomain = 'none';

  private progressBaseline = 0;

  private progressBaselineEstablished = false;

  private completedPasses = 0;

  private latestRoundStoredNothing = false;

  private latestManifestTransferInterrupted = false;

  constructor(
    private readonly providerPeerId: string,
    private readonly coveredElsewhere: () => boolean = () => false,
  ) {}

  recordRound(input: {
    coverage: SwmSnapshotCoverage | undefined;
    completedWithoutFailure: boolean;
    metadataProgress: number | undefined;
    metadataGeneration: number;
    metadataCompleted: boolean;
    /** Triples the round wrote to the store, metadata and data. */
    insertedTriples: number;
    /** Retryable transport interruptions of the round's manifest transfer. */
    metadataTransportInterruptions: number;
  }): void {
    this.snapshotTracker.recordPeerRound(
      this.providerPeerId,
      input.coverage,
      input.completedWithoutFailure,
    );
    this.latestRoundStoredNothing = input.insertedTriples === 0;
    this.latestManifestTransferInterrupted = input.metadataTransportInterruptions > 0;

    if (!Number.isSafeInteger(input.metadataGeneration) || input.metadataGeneration < 0) {
      throw new Error(
        `Invalid selected SWM metadata continuation generation for ${this.providerPeerId}: `
        + `${input.metadataGeneration}`,
      );
    }
    if (
      input.metadataProgress !== undefined
      && (!Number.isSafeInteger(input.metadataProgress) || input.metadataProgress < 0)
    ) {
      throw new Error(
        `Invalid selected SWM metadata continuation progress for ${this.providerPeerId}: `
        + `${input.metadataProgress}`,
      );
    }
    if (input.metadataGeneration !== this.metadataGeneration) {
      this.metadataGeneration = input.metadataGeneration;
      this.metadataProgress = 0;
    }
    if (
      input.metadataProgress !== undefined
      && input.metadataProgress > this.metadataProgress
    ) {
      this.metadataProgress = input.metadataProgress;
    }

    const snapshotCapable = this.snapshotTracker.capablePeers().length > 0;
    let nextDomain: SelectedProgressDomain = 'none';
    if (snapshotCapable) {
      nextDomain = 'snapshot';
    } else if (!input.metadataCompleted && this.metadataProgress > 0) {
      nextDomain = `metadata:${this.metadataGeneration}`;
    } else if (
      input.metadataCompleted
      && input.metadataProgress !== undefined
      && !input.completedWithoutFailure
    ) {
      // A complete retained manifest can still make another bounded attempt at
      // aggregate data, verification, materialization or store work before any
      // incomplete snapshot coverage exists. This is capability, not offset
      // progress, so it gets its own constant-unit domain.
      nextDomain = `post-metadata:${this.metadataGeneration}`;
    } else if (input.coverage?.manifestComplete) {
      // Preserve a terminal snapshot reading for diagnostics. Capability still
      // comes from the snapshot tracker, so complete coverage earns no retry.
      nextDomain = 'snapshot';
    }
    if (nextDomain !== this.domain) {
      this.domain = nextDomain;
      this.progressBaseline = 0;
      this.progressBaselineEstablished = false;
    }
  }

  private capablePeers(): string[] {
    if (this.domain === 'snapshot') return this.snapshotTracker.capablePeers();
    if (this.domain === 'none') return [];
    return [this.providerPeerId];
  }

  progress(): number {
    if (this.domain === 'snapshot') return this.snapshotTracker.progress();
    if (this.domain.startsWith('metadata:')) return this.metadataProgress;
    if (this.domain.startsWith('post-metadata:')) return 1;
    return 0;
  }

  continuationPasses(): number {
    return this.completedPasses;
  }

  decide(input: {
    nowMs: number;
    deadlineMs: number;
    maxPasses: number;
    planeProven: boolean;
  }): CatchupPassDecision {
    return shouldRunAnotherCatchupPass({
      ...input,
      passesRun: 1 + this.completedPasses,
      coverageHighWaterMark: this.progressBaseline,
      lastPassCoverage: this.progress(),
      progressBaselineEstablished: this.progressBaselineEstablished,
      capablePeers: this.capablePeers(),
    });
  }

  /**
   * The limit of this provider's next pass, when it is a covered retry:
   * another peer already gave the caller this graph's shared memory, and this
   * provider's latest round stored nothing and ended one of two ways. Either
   * the transport interrupted its manifest before it was whole, or the round
   * failed after the manifest. A relay that resets its streams looks like the
   * first, and a full round of it would hold the caller to add nothing.
   *
   * The pass itself is the shared policy's to grant, as for any provider: a
   * provider that holds snapshots no other peer gave still gets its retry. A
   * retry that adds nothing ends the walk as stalled; one that carries the
   * manifest further is followed by passes of full length.
   *
   * `undefined` is a full round. A manifest that only ran out of round time on
   * a quiet transport is a provider with more to send than one round carries,
   * and the `snapshot` domain is a complete manifest naming snapshots still
   * missing here: neither is shortened, whatever other peers gave.
   */
  nextPassLimitMs(): number | undefined {
    if (!this.latestRoundStoredNothing) return undefined;
    const interruptedOrFailed = this.domain.startsWith('metadata:')
      ? this.latestManifestTransferInterrupted
      : this.domain.startsWith('post-metadata:');
    return interruptedOrFailed && this.coveredElsewhere()
      ? SELECTED_SWM_COVERED_RETRY_BUDGET_MS
      : undefined;
  }

  startContinuationPass(): number {
    const before = this.progress();
    this.progressBaseline = before;
    this.progressBaselineEstablished = true;
    this.completedPasses += 1;
    return before;
  }
}

function withoutContinuationPasses(
  result: SharedMemorySyncResult,
): SharedMemorySyncResult {
  return { ...result, continuationPasses: 0 };
}

/**
 * Run only the continuation portion of selected RFC-64 public-SWM sync.
 *
 * The lifecycle owns the initial public/private ordered walk and passes its
 * selected public results here explicitly. This adapter seeds one shared-policy
 * tracker per Context Graph, then maps the canonical continuation executor onto
 * fresh global-scheduler admissions. The budget is checked both before queueing
 * and inside the admitted callback, so queue wait cannot start late I/O or
 * inflate `continuationPasses`.
 */
export async function runSelectedSwmContinuations(
  options: RunSelectedSwmContinuationsOptions,
): Promise<SelectedSwmContinuationExecution> {
  const stateByContextGraph = new Map<string, SelectedSwmContinuationState>();
  for (const unit of options.units) {
    const { contextGraphId } = unit.work;
    if (stateByContextGraph.has(contextGraphId)) {
      throw new Error(
        `Selected SWM continuation received duplicate Context Graph: ${contextGraphId}`,
      );
    }
    const { result: initialResult, metadataContinuation } = unit.initialRound;
    const progress = classifyDurableProgress(initialResult);
    const freshness = classifySelectedSwmRoundFreshness(
      contextGraphId,
      initialResult,
    );
    const metadataCompleted = metadataContinuation.completed;
    const ledger = new SelectedSwmContinuationLedger(
      options.providerPeerId,
      () => options.coveredElsewhere?.(contextGraphId) === true,
    );
    ledger.recordRound({
      coverage: initialResult.swmCoverage,
      completedWithoutFailure: progress.completedWithoutFailure,
      metadataProgress: metadataContinuation.progress,
      metadataGeneration: metadataContinuation.generation,
      metadataCompleted,
      insertedTriples: initialResult.insertedTriples,
      metadataTransportInterruptions: metadataContinuation.transportInterruptions ?? 0,
    });
    stateByContextGraph.set(contextGraphId, {
      unit,
      ledger,
      planeProven:
        initialResult.insertedDataTriples > 0 && progress.completedWithoutFailure,
      recoverableIncomplete: freshness.recoverableSnapshotYieldFailures,
      recoverableMetadataYields: freshness.recoverableMetadataContinuationYields,
      metadataCompleted,
      completed: freshness.snapshotPlaneComplete,
    });
  }

  let summary = options.emptyResult();
  // `runOrderedContextGraphSyncs` owns the peer-dead cutoff for one batch, but
  // this adapter can re-enter it with the candidates that the prior batch did
  // not start. Preserve the same streak across those outer passes or eight
  // selected CGs against one dead provider become eight full transport waits.
  let consecutivePeerTransportFailures = 0;
  let peerTransportCutoffReached = false;
  const execution = await runSwmCatchupContinuations({
    units: [...stateByContextGraph.values()].map((state) => ({
      key: state,
      tracker: state.ledger,
      planeProven: () => state.planeProven,
    })),
    config: options.passConfig,
    nowMs: options.nowMs,
    runPass: async (candidates) => {
      let deadlineExpired = false;
      const continuationWork = candidates.map((candidate) => {
        const state = candidate.key;
        const { work: roundWork } = state.unit;
        const item: ContextGraphSyncWork<SharedMemorySyncResult> = {
          contextGraphId: roundWork.contextGraphId,
          lane: roundWork.lane,
          operationId: roundWork.operationId,
          run: async (remainingContextGraphs: number): Promise<SharedMemorySyncResult> => {
            // `run` is invoked only after the global scheduler grants a slot;
            // the executor-owned wrapper atomically rechecks the absolute
            // deadline and starts/counts the pass before permitting I/O.
            const started = await candidate.runStarted(async (pass) => {
              const maxDurationMs = state.ledger.nextPassLimitMs();
              const round = await roundWork.run(
                remainingContextGraphs,
                maxDurationMs === undefined ? undefined : { maxDurationMs },
              );
              const { result, metadataContinuation } = round;
              const progress = classifyDurableProgress(result);
              const freshness = classifySelectedSwmRoundFreshness(
                roundWork.contextGraphId,
                result,
              );
              state.recoverableIncomplete += freshness.recoverableSnapshotYieldFailures;
              state.recoverableMetadataYields += freshness.recoverableMetadataContinuationYields;
              state.metadataCompleted = state.metadataCompleted
                || metadataContinuation.completed;
              state.ledger.recordRound({
                coverage: result.swmCoverage,
                completedWithoutFailure: progress.completedWithoutFailure,
                metadataProgress: metadataContinuation.progress,
                metadataGeneration: metadataContinuation.generation,
                metadataCompleted: state.metadataCompleted,
                insertedTriples: result.insertedTriples,
                metadataTransportInterruptions: metadataContinuation.transportInterruptions ?? 0,
              });
              state.completed = freshness.snapshotPlaneComplete;
              state.planeProven = state.planeProven || (
                result.insertedDataTriples > 0 && progress.completedWithoutFailure
              );
              options.onContinuation?.({
                contextGraphId: roundWork.contextGraphId,
                progressBefore: pass.progressBefore,
                progressAfter: pass.progress(),
              });
              return withoutContinuationPasses(result);
            });
            if (!started.started) {
              deadlineExpired = true;
              options.onExpiredAfterAdmission?.(roundWork.contextGraphId);
              return options.emptyResult();
            }
            return started.result;
          },
        };
        return item;
      });

      const part = withoutContinuationPasses(await runOrderedContextGraphSyncs({
        work: continuationWork,
        priorities: options.priorities,
        emptyResult: options.emptyResult,
        runWithAdmission: options.runWithAdmission,
        merge: options.merge,
        markDeferred: options.markDeferred,
        // Once one queued admission crosses the common absolute deadline, do
        // not queue the remaining candidates. The executor publishes the
        // terminal budget reason for every still-active unit on the zero-start
        // boundary.
        shouldContinue: () => !deadlineExpired,
        ...(options.isPeerTransportFailure
          ? {
            isPeerTransportFailure: (part: SharedMemorySyncResult) => {
              const failed = options.isPeerTransportFailure!(part);
              consecutivePeerTransportFailures = failed
                ? consecutivePeerTransportFailures + 1
                : 0;
              if (
                consecutivePeerTransportFailures
                >= MAX_CONSECUTIVE_PEER_TRANSPORT_FAILURES
              ) {
                peerTransportCutoffReached = true;
              }
              return failed;
            },
          }
          : {}),
        ...(options.onDeferred ? { onDeferred: options.onDeferred } : {}),
      }));
      summary = withoutContinuationPasses(options.merge(summary, part));
      return part;
    },
    shouldStopAfterPass: (part) => (
      peerTransportCutoffReached || (part.deferredBackpressure ?? 0) > 0
    ),
    onStop: (stop) => options.onStop?.({
      contextGraphId: stop.key.unit.work.contextGraphId,
      continuationPasses: stop.continuationPasses,
      reason: stop.reason,
    }),
  });

  if (execution.stoppedAfterPass && !peerTransportCutoffReached) {
    options.onBackpressure?.();
  }
  const recoverableSnapshotYieldFailures = [...stateByContextGraph.values()].reduce(
    (total, state) => total + (state.completed ? state.recoverableIncomplete : 0),
    0,
  );
  const recoverableMetadataContinuationYields = [...stateByContextGraph.values()].reduce(
    (total, state) => total + (state.metadataCompleted ? state.recoverableMetadataYields : 0),
    0,
  );
  return {
    summary: {
      ...summary,
      continuationPasses: execution.continuationPasses,
    },
    freshnessResolution: {
      recoverableSnapshotYieldFailures,
      recoverableMetadataContinuationYields,
    },
    incompleteContextGraphIds: [...stateByContextGraph.values()]
      .filter((state) => !state.completed)
      .map((state) => state.unit.work.contextGraphId),
  };
}
