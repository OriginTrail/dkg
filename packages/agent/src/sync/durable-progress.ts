import type { DurableSyncCounters, DurableSyncResult } from '../dkg-agent-types.js';

/**
 * The common progress counters emitted by durable and shared-memory sync.
 * Fields are optional so older callers and diagnostic projections can be
 * classified without first manufacturing a full requester result.
 */
export interface DurableProgressSummary {
  readonly insertedTriples?: number;
  readonly insertedDataTriples?: number;
  readonly insertedMetaTriples?: number;
  readonly metaOnlyResponses?: number;
  readonly verifiedPrivateOnlyResponses?: number;
  /** Assets of a completed generation already stored and current on chain; durable only. */
  readonly verifiedHeldAssets?: number;
  readonly dataRejectedMissingMeta?: number;
  readonly rejectedKcs?: number;
  readonly resumedPhases?: number;
  readonly completedPhases?: number;
  readonly checkpointAdvances?: number;
  readonly timedOutPhases?: number;
  readonly failedPeers?: number;
  readonly failedPhases?: number;
  readonly deniedPhases?: number;
  readonly backoffWorthyFailures?: number;
  readonly deferredBackpressure?: number;
}

/** Explicit durable-only lifecycle state; generic/shared-memory callers omit it. */
export interface DurableProgressClassificationOptions {
  readonly complete?: boolean;
}

/** Typed policy decisions shared by reconnect and explicit catch-up paths. */
export interface DurableProgressClassification {
  readonly insertedDataTriples: number;
  readonly hasInsertedData: boolean;
  readonly hasMetadataEvidence: boolean;
  readonly hasVerifiedPrivateOnlyResponse: boolean;
  /** A completed generation was found already stored and current: readiness proof without inserts. */
  readonly hasVerifiedHeldAssets: boolean;
  readonly hasCleanVerifiedPrivateOnlyCompletion: boolean;
  readonly hasCleanVerifiedHeldCompletion: boolean;
  readonly integrityRejected: boolean;
  readonly metadataOnly: boolean;
  readonly timedOut: boolean;
  readonly transportFailed: boolean;
  readonly phaseFailed: boolean;
  readonly denied: boolean;
  readonly deferredByBackpressure: boolean;
  readonly hasBlockingFailure: boolean;
  readonly backoffWorthyFailure: boolean;
  readonly madeReconnectProgress: boolean;
  readonly madeReadinessProgress: boolean;
  readonly completedWithoutFailure: boolean;
  readonly completedReadinessCleanly: boolean;
  readonly cleanNonMetadataResponse: boolean;
}

/**
 * Normalize durable progress once, then let callers apply their local action
 * (peer freshness, catch-up success, or subscription readiness) to named
 * decisions instead of rebuilding the counter predicates independently.
 */
export function classifyDurableProgress(
  progress: DurableProgressSummary | null | undefined,
  options: DurableProgressClassificationOptions = {},
): DurableProgressClassification {
  const insertedTriples = progress?.insertedTriples ?? 0;
  const insertedMetaTriples = progress?.insertedMetaTriples ?? 0;
  const metaOnlyResponses = progress?.metaOnlyResponses ?? 0;
  const completedPhases = progress?.completedPhases ?? 0;
  const checkpointAdvances = progress?.checkpointAdvances ?? 0;
  const resumedPhases = progress?.resumedPhases ?? 0;
  const verifiedPrivateOnlyResponses = progress?.verifiedPrivateOnlyResponses ?? 0;
  const hasVerifiedHeldAssets = (progress?.verifiedHeldAssets ?? 0) > 0;

  const timedOut = (progress?.timedOutPhases ?? 0) > 0;
  const transportFailed = (progress?.failedPeers ?? 0) > 0;
  const phaseFailed = (progress?.failedPhases ?? 0) > 0;
  const denied = (progress?.deniedPhases ?? 0) > 0;
  const deferredByBackpressure = (progress?.deferredBackpressure ?? 0) > 0;
  const integrityRejected = (progress?.dataRejectedMissingMeta ?? 0) > 0
    || (progress?.rejectedKcs ?? 0) > 0;
  const hasVerifiedPrivateOnlyResponse = verifiedPrivateOnlyResponses > 0;
  const hasMetadataEvidence = insertedMetaTriples > 0 || metaOnlyResponses > 0;
  const hasBlockingFailure = timedOut
    || transportFailed
    || phaseFailed
    || denied
    || integrityRejected
    || deferredByBackpressure;

  // Reconnect freshness treats the private-only signal as authoritative only
  // when the durable phase that produced it is itself clean. Backpressure is
  // handled separately by reconnect accounting, matching the pre-classifier
  // policy while keeping partial-deferral progress observable.
  const hasCleanVerifiedPrivateOnlyCompletion = hasVerifiedPrivateOnlyResponse
    && options.complete !== false
    && metaOnlyResponses === 0
    && completedPhases > 0
    && !timedOut
    && !transportFailed
    && !phaseFailed
    && !denied
    && !integrityRejected;

  const completedWithoutFailure = progress != null
    && options.complete !== false
    && completedPhases > 0
    && !hasBlockingFailure;
  const hasCleanVerifiedHeldCompletion = hasVerifiedHeldAssets && completedWithoutFailure;
  const unprovenHeldCompletion = hasVerifiedHeldAssets && !hasCleanVerifiedHeldCompletion;

  const metadataOnly = !hasCleanVerifiedPrivateOnlyCompletion
    && !hasCleanVerifiedHeldCompletion
    && (progress?.insertedDataTriples ?? 0) === 0
    && (
      metaOnlyResponses > 0
      || (insertedMetaTriples > 0 && insertedTriples > 0)
    );
  const insertedDataTriples = progress?.insertedDataTriples
    ?? (hasVerifiedHeldAssets ? Math.max(0, insertedTriples - insertedMetaTriples) : metadataOnly ? 0 : insertedTriples);
  const hasInsertedData = insertedDataTriples > 0;

  const madeReconnectProgress = !integrityRejected && (
    hasInsertedData
    || hasCleanVerifiedPrivateOnlyCompletion
    || hasCleanVerifiedHeldCompletion
    || (!unprovenHeldCompletion && !metadataOnly && (completedPhases > 0 || checkpointAdvances > 0))
  );

  // Explicit catch-up historically also treats a resumed completed phase as
  // progress. Keep that policy distinct from reconnect progress so neither
  // caller silently changes semantics during this consolidation.
  const madeReadinessProgress = (progress?.insertedDataTriples ?? insertedTriples) > 0
    || hasVerifiedPrivateOnlyResponse
    || checkpointAdvances > 0
    || (completedPhases > 0 && resumedPhases > 0);


  return {
    insertedDataTriples,
    hasInsertedData,
    hasMetadataEvidence,
    hasVerifiedPrivateOnlyResponse,
    hasCleanVerifiedPrivateOnlyCompletion,
    hasCleanVerifiedHeldCompletion,
    hasVerifiedHeldAssets,
    integrityRejected,
    metadataOnly,
    timedOut,
    transportFailed,
    phaseFailed,
    denied,
    deferredByBackpressure,
    hasBlockingFailure,
    backoffWorthyFailure: (progress?.backoffWorthyFailures ?? 0) > 0
      || transportFailed
      || timedOut,
    madeReconnectProgress,
    madeReadinessProgress,
    completedWithoutFailure,
    completedReadinessCleanly: completedWithoutFailure
      && (hasInsertedData || hasVerifiedPrivateOnlyResponse || hasVerifiedHeldAssets),
    cleanNonMetadataResponse: !transportFailed
      && !phaseFailed
      && !timedOut
      && !denied
      && !integrityRejected
      && !metadataOnly
      && !unprovenHeldCompletion,
  };
}

/**
 * Canonical whole-run completion policy for durable requester lanes.
 * Callers provide only whether their lane reached its own terminal boundary;
 * the shared classifier owns every diagnostic counter that can invalidate it.
 */
export function isDurableSyncComplete(
  progress: DurableProgressSummary | null | undefined,
  reachedTerminalBoundary: boolean,
): boolean {
  return reachedTerminalBoundary
    && classifyDurableProgress(progress).completedWithoutFailure;
}

export interface DurableTerminalBoundaryOptions {
  /** Count this clean lane boundary as a completed diagnostic phase. */
  readonly countCompletedPhase?: boolean;
  /** Hide fallback phase completions when the authoritative lane is incomplete. */
  readonly clearCompletedPhasesWhenIncomplete?: boolean;
}

type DurableSyncCounterReducer = 'sum' | 'max';

/**
 * Canonical runtime metadata for every numeric field in DurableSyncResult.
 * The satisfies clause makes a newly added counter a compile error until its
 * aggregation policy is declared here. The table stays module-private; public
 * consumers use typed factories and normalization helpers.
 */
const DURABLE_SYNC_COUNTER_REDUCERS = {
  insertedTriples: 'sum',
  fetchedMetaTriples: 'sum',
  fetchedDataTriples: 'sum',
  insertedMetaTriples: 'sum',
  insertedDataTriples: 'sum',
  bytesReceived: 'sum',
  resumedPhases: 'sum',
  timedOutPhases: 'sum',
  completedPhases: 'sum',
  checkpointAdvances: 'sum',
  emptyResponses: 'sum',
  metaOnlyResponses: 'sum',
  verifiedPrivateOnlyResponses: 'sum',
  verifiedHeldAssets: 'sum',
  dataRejectedMissingMeta: 'sum',
  rejectedKcs: 'sum',
  failedPeers: 'max',
  failedPhases: 'sum',
  deniedPhases: 'sum',
  backoffWorthyFailures: 'sum',
  deferredBackpressure: 'sum',
} as const satisfies Readonly<Record<
  keyof DurableSyncCounters,
  DurableSyncCounterReducer
>>;

type DurableSyncCounterKey = keyof typeof DURABLE_SYNC_COUNTER_REDUCERS;

/**
 * Internal durable aggregation state. The public `complete` verdict is absent
 * here by design: boundary aggregation and a finalized result must not share
 * one boolean whose meaning changes midway through a run.
 */
export class DurableSyncAccumulator {
  private diagnostics: InitializedDurableSyncDiagnostics;

  private allTerminalBoundariesReached: boolean;

  private observedTerminalBoundaries: number;

  constructor(result?: DurableSyncResult) {
    if (result) {
      this.diagnostics = normalizeDurableSyncDiagnostics(result);
      this.allTerminalBoundariesReached = result.complete === true;
      this.observedTerminalBoundaries = 1;
      return;
    }
    this.diagnostics = createDurableSyncDiagnosticsBase();
    this.allTerminalBoundariesReached = true;
    this.observedTerminalBoundaries = 0;
  }

  recordDiagnostics(partial: Partial<InitializedDurableSyncDiagnostics>): this {
    this.diagnostics = mergeDurableSyncDiagnostics(
      this.diagnostics,
      normalizeDurableSyncDiagnostics(partial),
    );
    return this;
  }

  merge(part: DurableSyncAccumulator): this {
    this.diagnostics = mergeDurableSyncDiagnostics(this.diagnostics, part.diagnostics);
    this.allTerminalBoundariesReached =
      this.allTerminalBoundariesReached && part.allTerminalBoundariesReached;
    this.observedTerminalBoundaries += part.observedTerminalBoundaries;
    return this;
  }

  recordTerminalBoundary(
    reachedTerminalBoundary: boolean,
    options: DurableTerminalBoundaryOptions = {},
  ): this {
    if (!reachedTerminalBoundary && options.clearCompletedPhasesWhenIncomplete) {
      this.diagnostics.completedPhases = 0;
    }
    if (
      reachedTerminalBoundary
      && options.countCompletedPhase
      && !classifyDurableProgress(this.diagnostics).hasBlockingFailure
    ) {
      this.diagnostics.completedPhases += 1;
    }
    this.allTerminalBoundariesReached =
      this.allTerminalBoundariesReached && reachedTerminalBoundary;
    this.observedTerminalBoundaries += 1;
    return this;
  }

  hasBackoffWorthyFailure(): boolean {
    return this.diagnostics.backoffWorthyFailures > 0;
  }

  /**
   * The peer never responded for a folded round. `failedPeers` is recorded by
   * the requester runners only when a round's error carried the transport tag
   * AND no phase of that round saw a response (`error-tags.ts`
   * `isSyncTransportFailure` / `didSyncPeerRespond`); everything the peer did
   * answer — denials, post-response failures, timeouts with pages — lands in
   * the per-phase counters instead. That makes this the one signal that
   * distinguishes "the peer is unreachable" from "this Context Graph's round
   * went wrong".
   */
  hasPeerTransportFailure(): boolean {
    return this.diagnostics.failedPeers > 0;
  }

  hasTerminalBoundary(): boolean {
    return this.observedTerminalBoundaries > 0;
  }

  diagnosticsSnapshot(): InitializedDurableSyncDiagnostics { return { ...this.diagnostics }; }

  finalize(): InitializedDurableSyncResult {
    return {
      ...this.diagnostics,
      complete: this.observedTerminalBoundaries > 0
        && isDurableSyncComplete(
          this.diagnostics,
          this.allTerminalBoundariesReached,
        ),
    };
  }
}

/** Start a neutral internal fold. It is never exposed as a public result. */
export function createDurableSyncAccumulator(): DurableSyncAccumulator {
  return new DurableSyncAccumulator();
}

/** Convert one finalized public result into an internal fold contribution. */
export function durableSyncAccumulatorFromResult(
  result: DurableSyncResult,
): DurableSyncAccumulator {
  return new DurableSyncAccumulator(result);
}

/**
 * Counter evidence from locally deferred attempts has no terminal boundary.
 * Only the admission loop's final reply determines whether to wait again.
 */
export function deferredDurableProgress(previous: DurableSyncResult | null, attempt: DurableSyncResult) {
  const fold = createDurableSyncAccumulator();
  if (previous) fold.recordDiagnostics(previous);
  fold.recordDiagnostics(attempt);
  return { ...fold.diagnosticsSnapshot(), complete: false as const };
}

function mergeDurableSyncDiagnostics(
  a: InitializedDurableSyncDiagnostics,
  b: InitializedDurableSyncDiagnostics,
): InitializedDurableSyncDiagnostics {
  const merged = createDurableSyncDiagnosticsBase();
  const counters = merged as Record<DurableSyncCounterKey, number>;
  for (const key of Object.keys(DURABLE_SYNC_COUNTER_REDUCERS) as DurableSyncCounterKey[]) {
    counters[key] = DURABLE_SYNC_COUNTER_REDUCERS[key] === 'max'
      ? Math.max(a[key], b[key])
      : a[key] + b[key];
  }
  return merged;
}

/** Mutate one internal aggregate with another; no public verdict is manufactured. */
export function mergeDurableSyncAccumulatorInto(
  target: DurableSyncAccumulator,
  part: DurableSyncAccumulator,
): DurableSyncAccumulator {
  return target.merge(part);
}

/** Fold a finalized lane result into an existing internal aggregate. */
export function mergeDurableSyncResultIntoAccumulator(
  accumulator: DurableSyncAccumulator,
  result: DurableSyncResult,
): DurableSyncAccumulator {
  return accumulator.merge(durableSyncAccumulatorFromResult(result));
}

/** Record typed counter deltas without exposing the accumulator's mutable state. */
export function recordDurableSyncDiagnostics(
  accumulator: DurableSyncAccumulator,
  diagnostics: Partial<InitializedDurableSyncDiagnostics>,
): DurableSyncAccumulator {
  return accumulator.recordDiagnostics(diagnostics);
}

export function durableSyncAccumulatorHasBackoffWorthyFailure(
  accumulator: DurableSyncAccumulator,
): boolean {
  return accumulator.hasBackoffWorthyFailure();
}

export function durableSyncAccumulatorHasPeerTransportFailure(
  accumulator: DurableSyncAccumulator,
): boolean {
  return accumulator.hasPeerTransportFailure();
}

export function durableSyncAccumulatorHasTerminalBoundary(
  accumulator: DurableSyncAccumulator,
): boolean {
  return accumulator.hasTerminalBoundary();
}

/**
 * Record one lane's terminal boundary in internal state. Once any requested
 * lane is incomplete, later clean lanes cannot make the whole run complete.
 *
 * Diagnostic phase synthesis also lives here so lanes never duplicate the
 * blocking-counter policy when reporting an authoritative completion.
 */
export function markDurableTerminalBoundary(
  accumulator: DurableSyncAccumulator,
  reachedTerminalBoundary: boolean,
  options: DurableTerminalBoundaryOptions = {},
): DurableSyncAccumulator {
  return accumulator.recordTerminalBoundary(reachedTerminalBoundary, options);
}

/** Assign the public completion verdict once, after every lane is folded. */
export function finalizeDurableSyncCompletion(
  accumulator: DurableSyncAccumulator,
): InitializedDurableSyncResult {
  return accumulator.finalize();
}

export type InitializedDurableSyncDiagnostics = Required<DurableSyncCounters>;
export type InitializedDurableSyncResult = DurableSyncResult & InitializedDurableSyncDiagnostics;

function createDurableSyncDiagnosticsBase(): InitializedDurableSyncDiagnostics {
  return Object.fromEntries(
    Object.keys(DURABLE_SYNC_COUNTER_REDUCERS).map((key) => [key, 0]),
  ) as InitializedDurableSyncDiagnostics;
}

/**
 * Project an externally supplied public result onto the canonical initialized
 * result contract without exposing internal reducer metadata. Consumers get a
 * stable typed boundary; aggregation policy remains private to this module.
 */
function normalizeDurableSyncDiagnostics(
  diagnostics: Partial<InitializedDurableSyncDiagnostics>,
): InitializedDurableSyncDiagnostics {
  const normalized = createDurableSyncDiagnosticsBase();
  for (const key of Object.keys(DURABLE_SYNC_COUNTER_REDUCERS) as DurableSyncCounterKey[]) {
    const value = diagnostics[key];
    normalized[key] = value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
  }
  return normalized;
}

/** Stable public adapter for consumers that need a fully initialized result. */
export function normalizeDurableSyncResult(
  result: DurableSyncResult,
): InitializedDurableSyncResult {
  if (result.notAttempted) return skippedDurableSync(result.notAttempted);
  return {
    ...normalizeDurableSyncDiagnostics(result),
    complete: result.complete === true,
  };
}

export function skippedDurableSync<R extends NonNullable<DurableSyncResult['notAttempted']>>(reason: R) {
  const counters = createDurableSyncDiagnosticsBase() as { [K in keyof InitializedDurableSyncDiagnostics]: 0 };
  return { ...counters, complete: false as const, notAttempted: reason };
}

/** No work completed, but the caller must keep retrying. */
export function createIncompleteDurableSyncResult(): InitializedDurableSyncResult & { notAttempted?: never } {
  return { ...createDurableSyncDiagnosticsBase(), complete: false };
}

/** A peer attempt failed before producing a usable durable result. */
export function createFailedPeerDurableSyncResult(): InitializedDurableSyncResult {
  return { ...createIncompleteDurableSyncResult(), failedPeers: 1 };
}

/** A locally deferred plane counts only if the peer answered before the deferral. */
export function catchupPhaseResponded(
  phase: (DurableProgressSummary & { bytesReceived?: number; emptyResponses?: number; notAttempted?: DurableSyncResult['notAttempted'] }) | null | undefined,
  verdict?: DurableProgressClassification | null,
): boolean {
  if (!phase || phase.notAttempted) return false;
  const progress = verdict ?? classifyDurableProgress(phase);
  return !progress.transportFailed && (!progress.deferredByBackpressure
    || (phase.bytesReceived ?? 0) > 0 || (phase.completedPhases ?? 0) > 0
    || (phase.emptyResponses ?? 0) > 0 || (phase.insertedMetaTriples ?? 0) > 0
    || (phase.insertedDataTriples ?? phase.insertedTriples ?? 0) > 0);
}
