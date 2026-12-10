/** Immutable admission snapshot shared by the pending registry and event runner. */
export interface PendingConfirmationScan {
  readonly fromBlock: number;
  readonly revision: number;
  fromBlockAfter(revision: number): number | undefined;
}

/** Immutable sweep checkpoint; later admissions cannot repeatedly restart it. */
export interface PendingConfirmationCheckpoint {
  readonly revision: number;
  readonly observedRevision: number;
  readonly fromBlock: number;
  readonly completed: boolean;
}

export interface ConfirmationRecoveryPlan {
  readonly checkpoint: PendingConfirmationCheckpoint;
  readonly lastBlock: number;
  readonly requiresLiveBoundary: boolean;
  readonly requiresLiveCompletion: boolean;
  readonly resetPastHead: number;
  complete(): PendingConfirmationCheckpoint;
}

/** Own admission rewinds, sweep completion and expiry protection in one policy. */
export function planPendingConfirmationRecovery(
  scan: PendingConfirmationScan,
  previous: PendingConfirmationCheckpoint | undefined,
  lastBlock: number,
  onCaughtUp: (revision: number) => void,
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
  return {
    checkpoint, lastBlock, requiresLiveBoundary: true, requiresLiveCompletion: true, resetPastHead: 0,
    complete: () => {
      onCaughtUp(checkpoint.revision);
      return { ...checkpoint, completed: true };
    },
  };
}
