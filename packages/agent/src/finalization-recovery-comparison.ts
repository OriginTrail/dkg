import type { CanonicalFinalizationReceipt } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import type {
  ParsedGraphScopedFinalization,
  VerifiedGraphScopedFinalizationEvidence,
} from './finalization-graph-envelope.js';
import type { FinalizationCanonicalReceiptOutcome, FinalizationRecoveryPreparedMaterialization } from './finalization-recovery.js';

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length
    && left.every((byte, index) => byte === right[index]);
}

export function sameCanonicalFinalizationPlacement(
  receipt: CanonicalFinalizationReceipt,
  evidence: VerifiedGraphScopedFinalizationEvidence,
): boolean {
  return receipt.txHash.toLowerCase() === evidence.transactionHash.toLowerCase()
    && receipt.blockNumber === evidence.blockNumber
    && receipt.blockHash.toLowerCase() === evidence.blockHash.toLowerCase()
    && receipt.txIndex === evidence.txIndex;
}

export function sameGraphScopedAccessSemantics(
  prepared: FinalizationRecoveryPreparedMaterialization,
  evidence: VerifiedGraphScopedFinalizationEvidence,
): boolean {
  return prepared.access.accessPolicy === evidence.accessPolicy
    && [...prepared.access.allowedPeers].sort().join('\0')
      === [...evidence.allowedPeers].sort().join('\0');
}

export function sameImmutableFinalizationCandidate(
  left: ParsedGraphScopedFinalization,
  right: ParsedGraphScopedFinalization,
): boolean {
  // Block placement comes from the canonical receipt; timestamps and operation ids
  // are transport correlation rather than finalization-event identity.
  const leftPrivateRoot = left.privateMerkleRoot
    ? ethers.hexlify(left.privateMerkleRoot).toLowerCase()
    : undefined;
  const rightPrivateRoot = right.privateMerkleRoot
    ? ethers.hexlify(right.privateMerkleRoot).toLowerCase()
    : undefined;
  return left.scope.ual === right.scope.ual
    && left.kaId === right.kaId
    && left.startKAId === right.startKAId
    && left.endKAId === right.endKAId
    && left.batchId === right.batchId
    && left.assertionVersion === right.assertionVersion
    && equalBytes(left.msg.kcMerkleRoot, right.msg.kcMerkleRoot)
    && left.msg.txHash.toLowerCase() === right.msg.txHash.toLowerCase()
    && left.msg.publisherAddress.toLowerCase() === right.msg.publisherAddress.toLowerCase()
    && left.publicTripleCount === right.publicTripleCount
    && left.privateTripleCount === right.privateTripleCount
    && leftPrivateRoot === rightPrivateRoot
    && (left.msg.contextGraphId || undefined) === (right.msg.contextGraphId || undefined)
    && (left.msg.targetContextGraphId || undefined)
      === (right.msg.targetContextGraphId || undefined)
    && (left.msg.subGraphName || undefined) === (right.msg.subGraphName || undefined)
    && left.msg.keepRootCopyOnLabel === right.msg.keepRootCopyOnLabel
    && left.wireAccessPolicy === right.wireAccessPolicy
    && [...left.allowedPeers].sort().join('\0') === [...right.allowedPeers].sort().join('\0');
}

export function sameBigIntValue(
  left: string | number | bigint,
  right: string | number | bigint,
): boolean {
  try {
    return BigInt(left) === BigInt(right);
  } catch {
    return false;
  }
}

/** Our endpoints answered, and none has a receipt. A lookup that failed says nothing. */
export function receiptNotVisibleYet(outcome: FinalizationCanonicalReceiptOutcome): boolean {
  return (outcome.status === 'pending' && !outcome.unanswered) || outcome.status === 'not-found';
}
