import type { CollectedACK } from './ack-collector.js';
import type { PeerOutcome } from './ack-errors.js';

/**
 * What one ACK round did with its candidates, handed to the owner of the
 * candidate source once the round is decided (quorum, impossible quorum,
 * timeout or cancellation).
 */
export interface ACKRoundSettlement {
  /** The StorageACK protocol the round asked on. */
  readonly protocol: string;
  /** The candidate list the round froze: the array the candidate source returned. */
  readonly candidates: readonly string[];
  readonly required: number;
  /** Valid ACKs in arrival order. */
  readonly acks: readonly CollectedACK[];
  /** True when every ACK's signer was checked against its claimed identity. */
  readonly identityVerified: boolean;
  /** One outcome per candidate; `no_response` for candidates still open when the round was decided. */
  readonly outcomes: readonly PeerOutcome[];
}

export type ACKRoundSettledObserver = (round: ACKRoundSettlement) => void;

/** Observers learn from a round; they must never change its result. */
export function notifyACKRoundSettled(
  observer: ACKRoundSettledObserver | undefined,
  round: ACKRoundSettlement,
  log: (msg: string) => void,
): void {
  if (!observer) return;
  try {
    observer(round);
  } catch (err) {
    log(`[ACKCollector] Round observer failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
