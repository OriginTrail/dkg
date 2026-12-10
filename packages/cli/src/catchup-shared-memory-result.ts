import { classifyDurableProgress, classifySharedMemoryFreshness,
  type DurableProgressClassification, type SharedMemorySyncResult, type SelectedSharedMemorySyncResult, type SharedMemoryCatchupExecution,
} from '@origintrail-official/dkg-agent';


/**
 * One peer's shared-memory plane, as returned across the Worker RPC.
 *
 * Ordinary fan-out keeps the historical raw result. An RFC-64 selected
 * provider returns its discriminated terminal verdict as well, so the Worker
 * never has to infer completion from diagnostic counters that deliberately
 * retain resolved voluntary yields. A typed legacy fallback preserves the
 * host's lane switch even when the worker requested selected scheduling.
 */
export type CatchupSharedMemoryRpcResult = SharedMemorySyncResult | SharedMemoryCatchupExecution;

function executionPayload(result: CatchupSharedMemoryRpcResult): {
  payload: SharedMemorySyncResult; selected?: SelectedSharedMemorySyncResult; ordinary: boolean;
} {
  if (!('kind' in result)) return { payload: result, ordinary: false };
  switch (result.kind) {
    case 'selected-shared-memory': return { payload: result.shared, selected: result, ordinary: false };
    case 'ordinary-shared-memory': return { payload: result.shared, ordinary: true };
    case 'catchup-plane-not-attempted': throw new Error('Refused shared-memory execution has no payload');
    default: {
      const unexpected: never = result;
      throw new Error(`Unexpected shared-memory execution: ${String(unexpected)}`);
    }
  }
}

/**
 * Normalized worker boundary for one shared-memory RPC.
 *
 * The raw/discriminated wire union ends here. Every reducer below receives the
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
  result: CatchupSharedMemoryRpcResult,
  policy: CatchupSharedMemoryPolicy,
): CatchupSharedMemoryPlane {
  const { payload, selected, ordinary } = executionPayload(result);
  const legacyFallback = ordinary && policy.selectedSchedulingRequested;
  // Only an operator-pinned graph-complete provider may terminate the whole
  // selected SWM scope. Every explicitly subscribed PUBLIC CG still uses the
  // selected scheduler/continuation lane by default, but an ordinary peer's
  // terminal verdict describes only that peer's local manifest and must not
  // replace multi-peer union convergence. A complete-provider request that
  // receives an older/raw host response remains fail-closed.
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

