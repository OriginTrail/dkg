import { ChainEventCursorSnapshot, type ChainEventCursorPolicy } from './chain-event-cursor-state.js';

/** Immutable admission snapshot shared by the pending registry and event runner. */
export interface PendingConfirmationScan {
  readonly fromBlock: number;
  readonly revision: number;
  /** Maximum verified bound in this admission snapshot; a low bound cannot mask a reset. */
  readonly highestReceiptBlock: number;
  fromBlockAfter(revision: number): number | undefined;
}

/** Immutable sweep checkpoint; later admissions cannot repeatedly restart it. */
interface PendingConfirmationCheckpoint {
  readonly revision: number;
  readonly observedRevision: number;
  readonly fromBlock: number;
  readonly completed: boolean;
  readonly fallbackFromGenesis?: boolean;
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
    lastBlock = Math.max(lastBlock, previous.fallbackFromGenesis ? 0 : scan.fromBlock - 1);
    checkpoint = { ...previous, fromBlock, observedRevision: scan.revision };
  }
  return { checkpoint, lastBlock };
}

/** Only this policy can inspect or construct recovery checkpoints. */
class PendingRecoveryCursor extends ChainEventCursorSnapshot {
  constructor(lastBlock: number, readonly checkpoint: PendingConfirmationCheckpoint) { super(lastBlock, true); }
  override withBlock(lastBlock: number): PendingRecoveryCursor { return new PendingRecoveryCursor(lastBlock, this.checkpoint); }
}

function resetRecovery(cursor: PendingRecoveryCursor): PendingRecoveryCursor {
  return new PendingRecoveryCursor(0, { ...cursor.checkpoint, fromBlock: 1, completed: false, fallbackFromGenesis: true });
}

function receiptPastLiveHead(cursor: PendingRecoveryCursor, scan: PendingConfirmationScan, liveHead: number | undefined): boolean {
  return liveHead !== undefined && !cursor.checkpoint.fallbackFromGenesis && scan.highestReceiptBlock > liveHead;
}

/** Recovery transitions settle as one immutable cursor snapshot. */
export function pendingConfirmationRecovery(
  scan: PendingConfirmationScan, onCaughtUp: (revision: number) => void,
): ChainEventCursorPolicy {
  return {
    legacyAggregateCursor: false,
    requiresLiveHead: true,
    resetPastHead: cursor => {
      const checkpoint = cursor instanceof PendingRecoveryCursor ? cursor.checkpoint
        : planPendingConfirmationRecovery(scan, undefined, cursor.lastBlock).checkpoint;
      return resetRecovery(new PendingRecoveryCursor(cursor.lastBlock, checkpoint));
    },
    prepare: (cursor, { liveHead }) => {
      const previous = cursor instanceof PendingRecoveryCursor ? cursor.checkpoint : undefined;
      const plan = planPendingConfirmationRecovery(scan, previous, cursor.lastBlock);
      const next = new PendingRecoveryCursor(plan.lastBlock, plan.checkpoint);
      return { cursor: receiptPastLiveHead(next, scan, liveHead) ? resetRecovery(next) : next, seeded: false };
    },
    complete: (cursor, liveHead) => {
      if (!(cursor instanceof PendingRecoveryCursor)) return cursor;
      // The head read may only recover after a leased no-work page. Rewind
      // instead of releasing expiry for history this sweep never visited.
      if (receiptPastLiveHead(cursor, scan, liveHead)) return resetRecovery(cursor);
      onCaughtUp(cursor.checkpoint.revision);
      return new PendingRecoveryCursor(cursor.lastBlock, { ...cursor.checkpoint, completed: true });
    },
  };
}
