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
 *      *watermark advance* waits until `confirmationDepth` blocks and
 *      `CONFIRMATION_AGE_MS` have passed, whichever is longer (five blocks are
 *      one second on Base). The wait alone protects nothing: a reorg during it
 *      can put another asset at the ordinal. So the ordinal is read once more
 *      after the wait ({@link absorbReread}). The same asset passes; with
 *      another one the completion is dropped and the sweep visits the ordinal
 *      again.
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
  /** The asset that was completed: the one at this ordinal at the time. */
  kaId?: bigint;
  /** When it was completed, on the monotonic clock of the passes. */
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
  /**
   * What the fair scan went past since it last started at the watermark before
   * a request was left for it. In-memory only, like the scan itself, and absent
   * while there is nothing to remember.
   */
  passedOver?: PassedOverOrdinals;
}

export interface PassedOverOrdinals {
  readonly ordinals: ReadonlySet<number>;
  /** An ordinal was completed in the pass that went past the first of them, or later. */
  readonly progressed: boolean;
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

/** A copy for one pass to work on. What the live cursor takes over of it is decided when the pass ends. */
export function copyCursor(state: CursorState): CursorState {
  return { ...state, ahead: new Map(state.ahead) };
}

/** Go on scanning where `pass` left off, though never below the watermark. */
export function adoptScan(state: CursorState, pass: CursorState): void {
  state.scanOrdinal = Math.max(state.watermark, pass.scanOrdinal);
  state.passedOver = pass.passedOver;
}

/** Start the fair scan again at the watermark, with everything still missing ahead of it. */
export function restartScan(state: CursorState): void {
  state.scanOrdinal = state.watermark;
  state.passedOver = undefined;
}

/** A step of the scan: on to `next`, with the ordinals that an unfinished pass has left over. */
export interface ScanStep {
  next: number;
  leftOver: readonly number[];
}

/**
 * Move the scan on, though never below the watermark. Remembers which ordinals
 * it leaves behind incomplete, and whether passes have completed anything since.
 * Those left over at `next` or after it are still ahead.
 */
export function advanceScan(state: CursorState, { next, leftOver }: ScanStep, progressed: boolean): void {
  state.scanOrdinal = Math.max(state.watermark, next);
  const behind = leftOver.filter((ordinal) =>
    ordinal < state.scanOrdinal && ordinal >= state.watermark && !state.ahead.has(ordinal));
  const { passedOver } = state;
  if (behind.length === 0) {
    if (passedOver && progressed) state.passedOver = { ...passedOver, progressed };
    return;
  }
  // A new set: a pass's copy of the cursor shares the one it started with.
  state.passedOver = {
    ordinals: new Set([...passedOver?.ordinals ?? [], ...behind]),
    progressed: progressed || passedOver?.progressed === true,
  };
}

/**
 * The scan has reached the head and starts again at the watermark. True when
 * that should happen at once: ordinals it went past are still `missing`, and
 * something was completed since. Every such start needs new progress, so
 * ordinals that no peer has cannot repeat it.
 */
export function finishScan(state: CursorState, missing: readonly number[], progressed: boolean): boolean {
  const { passedOver } = state;
  restartScan(state);
  return passedOver !== undefined
    && (progressed || passedOver.progressed)
    && missing.some((ordinal) => passedOver.ordinals.has(ordinal));
}

function isPastGate(
  { blockNumber, observedAtMs }: CompletionObservation,
  chainHeadBlock: number,
  confirmationDepth: number,
  age?: ConfirmationAge,
): boolean {
  if (confirmationDepth <= 0) return true;
  const tooRecent = age !== undefined && observedAtMs !== undefined
    && age.nowMs - observedAtMs < age.minimumMs;
  return !tooRecent && chainHeadBlock - blockNumber >= confirmationDepth;
}

/**
 * The completed ordinals that have waited long enough and that the watermark
 * would pass next, lowest first: those to read once more.
 */
export function ordinalsToReread(
  state: CursorState,
  headOrdinal: number,
  chainHeadBlock: number,
  confirmationDepth: number,
  age: ConfirmationAge,
  limit: number,
): number[] {
  const out: number[] = [];
  for (let i = state.watermark; i < headOrdinal && out.length < limit; i += 1) {
    const completed = state.ahead.get(i);
    if (!completed || !isPastGate(completed, chainHeadBlock, confirmationDepth, age)) break;
    out.push(i);
  }
  return out;
}

/**
 * Settle `ordinals` (from {@link ordinalsToReread}) with the assets that the
 * chain has there now. The watermark passes the same asset. Another asset drops
 * the completion, so the ordinal is outstanding again. An unread one
 * (`undefined`) keeps its completion and is read again by the next pass.
 * Returns the dropped ordinals.
 */
export function absorbReread(
  state: CursorState,
  ordinals: readonly number[],
  kaIds: readonly (bigint | undefined)[],
): number[] {
  const dropped: number[] = [];
  ordinals.forEach((ordinal, index) => {
    const kaId = kaIds[index];
    if (kaId === undefined) return;
    if (kaId !== state.ahead.get(ordinal)?.kaId) {
      state.ahead.delete(ordinal);
      dropped.push(ordinal);
    } else if (ordinal === state.watermark) {
      state.ahead.delete(ordinal);
      state.watermark += 1;
    }
  });
  return dropped;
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
 * `age`, the ordinal must also have been completed `age.minimumMs` ago.
 *
 * This looks at the wait only. Where the chain can be asked again, the
 * reconciler goes through {@link ordinalsToReread} instead.
 */
export function absorbConfirmed(
  state: CursorState,
  chainHeadBlock: number,
  confirmationDepth: number,
  age?: ConfirmationAge,
): number {
  while (state.ahead.has(state.watermark)) {
    if (!isPastGate(state.ahead.get(state.watermark)!, chainHeadBlock, confirmationDepth, age)) {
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
