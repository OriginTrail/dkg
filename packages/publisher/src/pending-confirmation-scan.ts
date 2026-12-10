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

/** Small lifecycle port consumed by the generic event runner. */
export interface ChainEventCursorLifecycle {
  readonly requiresLiveHead: boolean;
  resetPastHead(head: number): number;
  prepare(lastBlock: number): {
    lastBlock: number;
    complete(): void;
    rollback(): void;
  };
}

/** Owns sweep revisions across pages, including completion and lease rollback. */
export class PendingConfirmationRecovery {
  private checkpoint?: PendingConfirmationCheckpoint;
  snapshot(scan: PendingConfirmationScan, onCaughtUp: (revision: number) => void): ChainEventCursorLifecycle {
    return {
      requiresLiveHead: true,
      resetPastHead: () => 0,
      prepare: lastBlock => {
        const previous = this.checkpoint;
        const plan = planPendingConfirmationRecovery(scan, previous, lastBlock);
        this.checkpoint = plan.checkpoint;
        return {
          lastBlock: plan.lastBlock,
          complete: () => {
            onCaughtUp(plan.checkpoint.revision);
            this.checkpoint = { ...plan.checkpoint, completed: true };
          },
          rollback: () => { this.checkpoint = previous; },
        };
      },
    };
  }
}
