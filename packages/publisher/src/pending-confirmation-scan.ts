/** Immutable admission snapshot shared by the pending registry and event runner. */
export interface PendingConfirmationScan {
  readonly fromBlock: number;
  readonly revision: number;
  fromBlockAfter(revision: number): number | undefined;
}

/** Immutable sweep checkpoint; later admissions cannot repeatedly restart it. */
interface PendingConfirmationCheckpoint {
  readonly revision: number;
  readonly observedRevision: number;
  readonly fromBlock: number;
  readonly completed: boolean;
}

interface ConfirmationRecoveryPlan {
  readonly checkpoint: PendingConfirmationCheckpoint;
  readonly lastBlock: number;

}

/** Own admission rewinds, sweep completion and expiry protection in one policy. */
function planPendingConfirmationRecovery(
  scan: PendingConfirmationScan,
  previous: PendingConfirmationCheckpoint | undefined,
  lastBlock: number,
): ConfirmationRecoveryPlan {
  let checkpoint: PendingConfirmationCheckpoint;
  if (!previous || (previous.completed && previous.revision !== scan.revision)) {
    checkpoint = { revision: scan.revision, observedRevision: scan.revision,
      fromBlock: scan.fromBlock, completed: false };
    lastBlock = Math.max(0, scan.fromBlock - 1);
  } else {
    const admittedFloor = scan.fromBlockAfter(previous.observedRevision);
    // A newly earlier receipt must be visited, but an admission inside an
    // already-started sweep is protected until the following complete sweep.
    // In particular, repeated unbounded admissions may rewind to genesis once.
    const fromBlock = Math.min(previous.fromBlock, admittedFloor ?? Infinity);
    if (fromBlock < previous.fromBlock) lastBlock = Math.min(lastBlock, Math.max(0, fromBlock - 1));
    lastBlock = Math.max(lastBlock, scan.fromBlock - 1);
    checkpoint = { ...previous, fromBlock, observedRevision: scan.revision };
  }
  return { checkpoint, lastBlock };
}

/** Immutable cursor state: block progress and its recovery checkpoint travel together. */
export interface ChainEventCursorState {
  readonly lastBlock: number;
  readonly recovery?: PendingConfirmationCheckpoint;
}

/** Pure cursor transitions plus the scan-owned completion effect. */
export interface ChainEventCursorLifecycle {
  readonly requiresLiveHead: boolean;
  resetPastHead(cursor: ChainEventCursorState, head: number): ChainEventCursorState;
  prepare(cursor: ChainEventCursorState): ChainEventCursorState;
  complete(cursor: ChainEventCursorState): ChainEventCursorState;
}

/** Recovery policy is stateless; the runner settles one immutable cursor value. */
export function pendingConfirmationRecovery(
  scan: PendingConfirmationScan, onCaughtUp: (revision: number) => void,
): ChainEventCursorLifecycle {
  return {
    requiresLiveHead: true,
    resetPastHead: cursor => ({ ...cursor, lastBlock: 0 }),
    prepare: cursor => {
      const plan = planPendingConfirmationRecovery(scan, cursor.recovery, cursor.lastBlock);
      return { lastBlock: plan.lastBlock, recovery: plan.checkpoint };
    },
    complete: cursor => {
      if (!cursor.recovery) return cursor;
      onCaughtUp(cursor.recovery.revision);
      return { ...cursor, recovery: { ...cursor.recovery, completed: true } };
    },
  };
}
