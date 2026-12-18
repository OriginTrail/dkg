import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { hasPublishConfirmationAboveHead, revalidatePublishConfirmationBounds, type VerifiedPublishConfirmationBound } from './publish-confirmation-bound.js';
import { ChainEventCursorSnapshot, type ChainEventCursorPolicy } from './chain-event-cursor-state.js';

/** Immutable admission snapshot shared by the pending registry and event runner. */
export interface PendingConfirmationScan {
  readonly fromBlock: number;
  readonly revision: number;
  readonly receiptBounds: readonly VerifiedPublishConfirmationBound[];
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
  // Removed work needs no second sweep, even if it was admitted after the checkpoint.
  if (!previous || (previous.completed && scan.fromBlockAfter(previous.revision) !== undefined)) {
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

/** Recovery transitions settle as one immutable cursor snapshot. */
export function pendingConfirmationRecovery(
  scan: PendingConfirmationScan, onCaughtUp: (revision: number) => void, chain: ChainAdapter,
  onProtect: (revision: number) => Promise<void>,
): ChainEventCursorPolicy {
  const protect = async (cursor: PendingRecoveryCursor, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    await onProtect(scan.revision);
    signal?.throwIfAborted();
    return cursor;
  };
  return {
    legacyAggregateCursor: false,
    scanMode: 'live-head',
    resetPastHead: async (cursor, _head, signal) => {
      const checkpoint = cursor instanceof PendingRecoveryCursor ? cursor.checkpoint
        : planPendingConfirmationRecovery(scan, undefined, cursor.lastBlock).checkpoint;
      return protect(resetRecovery(new PendingRecoveryCursor(cursor.lastBlock, checkpoint)), signal);
    },
    prepare: async (cursor, liveHead, _ctx, signal) => {
      const previous = cursor instanceof PendingRecoveryCursor ? cursor.checkpoint : undefined;
      const plan = planPendingConfirmationRecovery(scan, previous, cursor.lastBlock);
      const next = new PendingRecoveryCursor(plan.lastBlock, plan.checkpoint);
      const plannedRewind = next.lastBlock < cursor.lastBlock;
      if (plannedRewind) await protect(next, signal);
      if (!next.checkpoint.fallbackFromGenesis) {
        if (!await revalidatePublishConfirmationBounds(chain, scan.receiptBounds, signal)) {
          if (!plannedRewind) await protect(next, signal);
          return { cursor: resetRecovery(next), seeded: false };
        }
        if (hasPublishConfirmationAboveHead(scan.receiptBounds, liveHead)) {
          if (!plannedRewind) await protect(next, signal);
          // A still-canonical receipt proves this head sample is lagging. It
          // cannot certify absence or release expiry below that receipt.
          throw new Error('Canonical confirmation receipt is ahead of the sampled chain head');
        }
      }
      return { cursor: next, seeded: false };
    },
    complete: async (cursor, signal) => {
      if (!(cursor instanceof PendingRecoveryCursor)) return cursor;
      signal?.throwIfAborted();
      // Widening the scan is separate from proving this admission revision safe
      // to expire. Even genesis fallback must cover every saved receipt bound.
      if (!cursor.checkpoint.fallbackFromGenesis
        && !await revalidatePublishConfirmationBounds(chain, scan.receiptBounds, signal)) return protect(resetRecovery(cursor), signal);
      if (hasPublishConfirmationAboveHead(scan.receiptBounds, cursor.lastBlock)) return cursor;
      signal?.throwIfAborted();
      onCaughtUp(cursor.checkpoint.revision);
      return new PendingRecoveryCursor(cursor.lastBlock, { ...cursor.checkpoint, completed: true });
    },
  };
}
