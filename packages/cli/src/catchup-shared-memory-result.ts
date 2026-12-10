import { classifyDurableProgress, classifySharedMemoryFreshness,
  type DurableProgressClassification, type SharedMemorySyncResult, type SharedMemoryCatchupExecution,
} from '@origintrail-official/dkg-agent';


/**
 * Normalized worker boundary for one shared-memory RPC.
 *
 * Refusals are narrowed by the caller. Every reducer below receives the
 * same payload plus an explicit completion policy, so flattening `.shared`
 * cannot silently discard an RFC-64 terminal verdict.
 */
export interface CatchupSharedMemoryPlane {
  readonly payload: SharedMemorySyncResult;
  readonly progress: DurableProgressClassification;
  readonly terminalBoundaryRequired: boolean;
  readonly selectedScopeProven: boolean;
  /** A selected provider whose active lane was revoked is only an ordinary peer. */
  readonly legacyFallback: boolean;
  /** Projected for the generic catch-up admission retry policy. */
  readonly deferredBackpressure?: number;
}

export interface CatchupSharedMemoryPolicy {
  /** Request the selected scheduler/continuation lane for this explicit public CG. */
  readonly selectedSchedulingRequested: boolean;
  /** Require a graph-complete provider's typed terminal boundary. */
  readonly terminalBoundaryRequired: boolean;
}

export function normalizeCatchupSharedMemoryResult(
  result: Exclude<SharedMemoryCatchupExecution, { kind: 'catchup-plane-not-attempted' }>,
  policy: CatchupSharedMemoryPolicy,
): CatchupSharedMemoryPlane {
  const payload = result.shared;
  const selected = result.kind === 'selected-shared-memory' ? result : undefined;
  const ordinary = result.kind === 'ordinary-shared-memory';
  const legacyFallback = ordinary && policy.selectedSchedulingRequested;
  // Only an operator-pinned graph-complete provider may terminate the whole
  // selected SWM scope. Every explicitly subscribed PUBLIC CG still uses the
  // selected scheduler/continuation lane by default, but an ordinary peer's
  // terminal verdict describes only that peer's local manifest and must not
  // replace multi-peer union convergence.
  const progress = policy.selectedSchedulingRequested && !legacyFallback
    ? classifySharedMemoryFreshness(payload, {
      complete: policy.terminalBoundaryRequired
        ? selected?.scopeComplete === true
        : true,
    })
    : classifyDurableProgress(payload);
  return {
    payload,
    progress,
    terminalBoundaryRequired: policy.terminalBoundaryRequired && !legacyFallback,
    selectedScopeProven: policy.terminalBoundaryRequired && !legacyFallback
      && selected?.scopeComplete === true
      && progress.completedWithoutFailure,
    legacyFallback,
    deferredBackpressure: payload.deferredBackpressure,
  };
}


/** Local RPC failures have no host lane verdict and can never prove completion. */
export function failedCatchupSharedMemoryPlane(payload: SharedMemorySyncResult,
  policy: CatchupSharedMemoryPolicy): CatchupSharedMemoryPlane {
  return { payload, progress: classifyDurableProgress(payload),
    terminalBoundaryRequired: policy.terminalBoundaryRequired,
    selectedScopeProven: false, legacyFallback: false,
    deferredBackpressure: payload.deferredBackpressure };
}
