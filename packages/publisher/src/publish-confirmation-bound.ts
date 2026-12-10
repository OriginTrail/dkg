import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { resolveWithinAbort, type PublishRequestMsg } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';

function validPublishConfirmationBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Only receipt validation and persisted-evidence decoding construct this value. */
export interface VerifiedPublishConfirmationBound {
  readonly kind: 'canonical-transaction-v1';
  readonly blockNumber: number;
}

/** The durable wire shape remains flat; older or malformed records use full history. */
export function decodePublishConfirmationBound(entry: {
  confirmationBlockLowerBound?: unknown;
  confirmationBoundEvidence?: unknown;
}): VerifiedPublishConfirmationBound | undefined {
  return entry.confirmationBoundEvidence === 'canonical-transaction-v1'
    && validPublishConfirmationBound(entry.confirmationBlockLowerBound)
    ? { kind: entry.confirmationBoundEvidence, blockNumber: entry.confirmationBlockLowerBound }
    : undefined;
}

/** A peer's claimed height is not authority to skip chain history. */
export async function resolvePublishConfirmationBound(
  chain: ChainAdapter | undefined, request: PublishRequestMsg, merkleRoot: Uint8Array,
  startKAId: bigint, endKAId: bigint,
): Promise<VerifiedPublishConfirmationBound | undefined> {
  if (!chain?.resolvePublishTransaction || chain.chainId !== request.chainId
    || !/^0x[0-9a-fA-F]{64}$/.test(request.txHash ?? '')) return undefined;
  const abort = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    timeout = setTimeout(() => abort.abort(), 2_000);
    const resolution = await resolveWithinAbort(
      signal => chain.resolvePublishTransaction!(request.txHash!, { signal }),
      abort.signal,
    );
    // The receipt-only API proves inclusion, not configured confirmation depth/canonicality.
    // Older adapters without canonical evidence deliberately retain the history fallback.
    const receipt = resolution?.status === 'confirmed' ? resolution.canonicalReceipt : undefined;
    if (!receipt || !/^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) || !validPublishConfirmationBound(receipt.blockNumber)
      || receipt.txHash.toLowerCase() !== request.txHash!.toLowerCase()
      || receipt.publisherAddress.toLowerCase() !== request.publisherAddress.toLowerCase()
      || receipt.startKAId !== startKAId || receipt.endKAId !== endKAId
      || !receipt.merkleRoot || ethers.hexlify(receipt.merkleRoot) !== ethers.hexlify(merkleRoot)) return undefined;
    return { kind: 'canonical-transaction-v1', blockNumber: receipt.blockNumber };
  } catch {
    // Missing/old adapters, an RPC failure or a malformed receipt cannot narrow the scan.
    return undefined;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
