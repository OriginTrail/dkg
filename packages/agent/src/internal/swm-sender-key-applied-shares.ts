// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { encodeSwmSenderKeyMessage, type SwmSenderKeyMessageMsg } from '@origintrail-official/dkg-core';
import type { SharedMemoryApplyOutcome } from '@origintrail-official/dkg-publisher';

/** How many applied shares of an epoch are remembered, so that a second copy of one is recognised. */
export const SWM_SENDER_KEY_APPLIED_SHARE_LIMIT = 512;

/** What the answer to a second copy needs: the sender is told which share arrived. */
type AppliedShare = Pick<Extract<SharedMemoryApplyOutcome, { applied: true }>, 'cgId' | 'subGraphName' | 'shareOperationId' | 'publisherPeerId'>;

/**
 * The shares of an epoch that were applied here, oldest first, by the digest of
 * the whole message. The index alone does not tell two messages apart.
 */
export type SwmSenderKeyAppliedShares = Map<string, AppliedShare>;

function messageDigest(message: SwmSenderKeyMessageMsg): string {
  return createHash('sha256').update(encodeSwmSenderKeyMessage(message)).digest('hex');
}

/** The answer to a message that was applied before, or undefined for any other message. */
export function repeatedShareOutcome(
  shares: SwmSenderKeyAppliedShares | undefined, message: SwmSenderKeyMessageMsg,
): SharedMemoryApplyOutcome | undefined {
  const share = shares?.size ? shares.get(messageDigest(message)) : undefined;
  return share && { applied: true, ...share, insertedTriples: 0 };
}

/** `shares` with `message` added, if `outcome` says which share was applied. Call it once the receive state is saved. */
export function withAppliedShare(
  shares: SwmSenderKeyAppliedShares | undefined, message: SwmSenderKeyMessageMsg, outcome: SharedMemoryApplyOutcome | undefined,
): SwmSenderKeyAppliedShares | undefined {
  // An integration that only decrypts reports no share: nothing is known to be applied.
  if (!outcome?.applied || !outcome.shareOperationId || !outcome.publisherPeerId) return shares;
  const { cgId, subGraphName, shareOperationId, publisherPeerId } = outcome;
  const next = shares ?? new Map<string, AppliedShare>();
  next.set(messageDigest(message), { cgId, subGraphName, shareOperationId, publisherPeerId });
  if (next.size > SWM_SENDER_KEY_APPLIED_SHARE_LIMIT) next.delete(next.keys().next().value!);
  return next;
}
