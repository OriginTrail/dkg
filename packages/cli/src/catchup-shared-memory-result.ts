import { attemptedCatchupPlane, type CatchupPeerPlane } from './catchup-proof.js';
import {
  classifySharedMemoryFreshness, classifyDurableProgress,
  type SharedMemorySyncResult, type SelectedSharedMemorySyncResult,
} from '@origintrail-official/dkg-agent';
import { isCatchupPlaneNotAttempted, type CatchupLegacySharedMemoryFallback, type CatchupPlaneNotAttempted } from './catchup-runner.js';

/**
 * One peer's shared-memory plane, as returned across the Worker RPC.
 *
 * Ordinary fan-out keeps the historical raw result. An RFC-64 selected
 * provider returns its discriminated terminal verdict as well, so the Worker
 * never has to infer completion from diagnostic counters that deliberately
 * retain resolved voluntary yields. A typed legacy fallback preserves the
 * host's lane switch even when the worker requested selected scheduling.
 */
export type CatchupSharedMemoryRpcResult =
  | SharedMemorySyncResult
  | SelectedSharedMemorySyncResult
  | CatchupLegacySharedMemoryFallback
  | CatchupPlaneNotAttempted;

function selectedSharedMemoryResult(
  result: CatchupSharedMemoryRpcResult | null | undefined,
): SelectedSharedMemorySyncResult | undefined {
  return result && 'kind' in result && result.kind === 'selected-shared-memory'
    ? result
    : undefined;
}

/**
 * Normalized worker boundary for one shared-memory RPC.
 *
 * The raw/discriminated wire union ends here. Every reducer below receives the
 * same payload plus an explicit completion policy, so flattening `.shared`
 * cannot silently discard an RFC-64 terminal verdict.
 */
export interface CatchupSharedMemoryPlane extends CatchupPeerPlane {
  readonly payload: SharedMemorySyncResult;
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
  result: Exclude<CatchupSharedMemoryRpcResult, CatchupPlaneNotAttempted>,
  policy: CatchupSharedMemoryPolicy,
): CatchupSharedMemoryPlane {
  const selected = selectedSharedMemoryResult(result);
  const legacyFallback = 'kind' in result && result.kind === 'legacy-shared-memory-fallback'
    ? result
    : undefined;
  const payload = 'kind' in result ? result.shared : result;
  // Only an operator-pinned graph-complete provider may terminate the whole
  // selected SWM scope. Every explicitly subscribed PUBLIC CG still uses the
  // selected scheduler/continuation lane by default, but an ordinary peer's
  // terminal verdict describes only that peer's local manifest and must not
  // replace multi-peer union convergence. A complete-provider request that
  // receives an older/raw host response remains fail-closed.
  const terminalBoundaryRequired = policy.terminalBoundaryRequired && !legacyFallback;
  const progress = policy.selectedSchedulingRequested && !legacyFallback
    ? classifySharedMemoryFreshness(payload, { complete: !terminalBoundaryRequired || selected?.scopeComplete === true })
    : classifyDurableProgress(payload);
  return {
    payload, ...attemptedCatchupPlane(payload, progress, terminalBoundaryRequired),
    selectedScopeProven: terminalBoundaryRequired && selected?.scopeComplete === true && progress.completedWithoutFailure,
    legacyFallback: legacyFallback !== undefined,
    deferredBackpressure: payload.deferredBackpressure,
  };
}


export function decodeSharedMemoryReply(result: CatchupSharedMemoryRpcResult, policy: CatchupSharedMemoryPolicy) {
  if (isCatchupPlaneNotAttempted(result)) {
    return { kind: 'refused', inactive: result.selectedLaneFoundInactive === true, disabled: false } as const;
  }
  const payload = 'kind' in result ? result.shared : result;
  if (payload.notAttempted) {
    return { kind: 'refused', inactive: false, disabled: payload.notAttempted === 'durable-disabled' } as const;
  }
  return { kind: 'answer', plane: normalizeCatchupSharedMemoryResult(result, policy) } as const;
}
