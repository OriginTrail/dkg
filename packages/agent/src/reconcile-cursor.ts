/**
 * Phase B — per-CG VM reconciliation cursor (contiguous watermark + reorg depth).
 *
 * The cursor key is the **per-CG registration ordinal** (resolved by the B.0
 * spike): `getContextGraphKCCount(cgId)` is the chain-head ordinal, and
 * `getContextGraphKCAt(cgId, i)` maps ordinal `i` (0-based) to a kaId. Ordinals
 * are dense, monotonic, and comparable — so the cursor is plain integer math,
 * no merkle-hash ordering anywhere.
 *
 * Two invariants this module enforces (both are correctness bugs if violated):
 *
 *   1. **No gap is ever permanently skipped.** Events and active fetches can
 *      complete out of order — ordinal 45 might promote before 44's payload is
 *      available. We must NOT advance the watermark past 44 while 44 is still
 *      missing, or 44 is skipped forever. So the watermark only advances over a
 *      *contiguous* run; out-of-order completions wait in `ahead` until the gap
 *      below them fills.
 *
 *   2. **Reorg safety.** Base/Sepolia can reorg shallowly. Promotion itself is
 *      verified against chain at the time and may happen eagerly, but the
 *      *watermark advance* waits until the completed ordinal's registration
 *      block is buried by `confirmationDepth`. A reorg that drops a shallow
 *      registration therefore just means the sweep re-checks that ordinal — the
 *      cursor never strands ahead of canonical state. A depth alone is no
 *      protection where blocks are fast (five blocks are one second on Base),
 *      so the advance also waits `CONFIRMATION_AGE_MS`, whichever is longer.
 *
 * Semantics: `watermark === N` means ordinals `[0, N)` are durably in VM, and
 * `N` is the next ordinal to reconcile. The chain-head ordinal is the CG's KC
 * count, so the gap to reconcile is `[watermark, head)`.
 *
 * Pure + side-effect-free so the watermark logic is unit-testable without a
 * chain / libp2p / store harness. The agent owns persistence (it writes the
 * watermark to SQLite only when it changes) and the in-memory `ahead` map.
 */

/**
 * How long a completed ordinal waits before the watermark may pass it, however
 * many blocks the chain makes meanwhile. Five blocks take longer than this on a
 * chain with blocks of 5 seconds, so it only counts on faster ones.
 */
export const CONFIRMATION_AGE_MS = 10_000;

/** What the reorg gate knows about a completed ordinal. */
export interface CompletionObservation {
  /** The chain head the completing pass observed. */
  blockNumber: number;
  /** When it observed that head, on the monotonic clock of the passes. */
  observedAtMs?: number;
}

/** The time side of the reorg gate; without it only the depth counts. */
export interface ConfirmationAge {
  nowMs: number;
  minimumMs: number;
}

export interface CursorState {
  /**
   * Contiguous watermark: ordinals `[0, watermark)` are durably promoted to
   * VM. Persisted (survives restarts) — this is `ContextGraphSub.lastReconciledOrdinal`.
   */
  watermark: number;
  /**
   * Completed-but-not-yet-absorbed ordinals above the watermark, mapped to the
   * chain block and time their registration was observed at. An ordinal stays
   * here when it completed out of order (a lower ordinal is still missing) OR
   * when it is not yet past the reorg gate. In-memory only — on restart the
   * sweep re-derives everything from chain + the persisted watermark.
   */
  ahead: Map<number, CompletionObservation>;
  /**
   * In-memory fair-scan cursor for bounded reconcile slices. A pass starts at
   * this ordinal and advances toward the observed chain head; after reaching
   * the head it resets to the contiguous watermark so a later periodic sweep
   * retries any gaps. This is deliberately not persisted: completed ordinals
   * remain protected by `ahead`, and replay after restart is safe.
   */
  scanOrdinal: number;
}

/** A reconciled ordinal plus the chain block its registration was observed at. */
export interface CompletedOrdinal extends CompletionObservation {
  ordinal: number;
}

export function createCursorState(watermark = 0): CursorState {
  const normalizedWatermark = Math.max(0, watermark);
  return {
    watermark: normalizedWatermark,
    ahead: new Map(),
    scanOrdinal: normalizedWatermark,
  };
}

/**
 * Absorb as many consecutive completed ordinals into the watermark as the
 * contiguity + confirmation-depth rules allow. Returns the (possibly advanced)
 * watermark. Idempotent — safe to call on every sweep tick so depth-held
 * ordinals get absorbed as the chain head advances, even without new
 * completions.
 *
 * `chainHeadBlock` is the current chain head; an ordinal is buried deeply
 * enough when `chainHeadBlock - registrationBlock >= confirmationDepth`. A
 * non-positive `confirmationDepth` disables the reorg gate (absorb as soon as
 * contiguous) — useful for chains that can't reorg (mock / no-chain). With
 * `age`, the ordinal must also have been observed `age.minimumMs` ago.
 */
export function absorbConfirmed(
  state: CursorState,
  chainHeadBlock: number,
  confirmationDepth: number,
  age?: ConfirmationAge,
): number {
  while (state.ahead.has(state.watermark)) {
    const { blockNumber, observedAtMs } = state.ahead.get(state.watermark)!;
    const tooShallow = chainHeadBlock - blockNumber < confirmationDepth;
    const tooRecent = age !== undefined && observedAtMs !== undefined
      && age.nowMs - observedAtMs < age.minimumMs;
    if (confirmationDepth > 0 && (tooShallow || tooRecent)) {
      // Next contiguous ordinal is reconciled but not yet past the reorg
      // gate — stop here; a later tick will absorb it.
      break;
    }
    state.ahead.delete(state.watermark);
    state.watermark += 1;
  }
  return state.watermark;
}

/**
 * Record a successful reconciliation of `completed` and absorb as far as the
 * rules allow. Returns the new watermark; the caller persists iff it changed
 * (compare against the value before the call).
 */
export function recordCompletion(
  state: CursorState,
  completed: CompletedOrdinal,
  chainHeadBlock: number,
  confirmationDepth: number,
  age?: ConfirmationAge,
): number {
  // Already absorbed (a duplicate/late event for an ordinal below the
  // watermark) — nothing to do.
  if (completed.ordinal < state.watermark) return state.watermark;
  const { ordinal, ...observation } = completed;
  state.ahead.set(ordinal, observation);
  return absorbConfirmed(state, chainHeadBlock, confirmationDepth, age);
}

/**
 * The ordinals the sweep still needs to reconcile: `[watermark, head)` minus
 * the ones already completed and waiting in `ahead` (those are reconciled —
 * they're just held back from the watermark by the confirmation-depth or a
 * lower gap, and re-fetching them would be wasted work). Ascending order so
 * the watermark fills bottom-up.
 */
export function ordinalsToReconcile(state: CursorState, headOrdinal: number): number[] {
  const out: number[] = [];
  for (let i = state.watermark; i < headOrdinal; i += 1) {
    if (!state.ahead.has(i)) out.push(i);
  }
  return out;
}
