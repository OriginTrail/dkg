import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { resolveWithinAbort, type PublishRequestMsg } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';

function validPublishConfirmationBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Only receipt validation and persisted-evidence decoding construct this value. */
export interface VerifiedPublishConfirmationBound {
  readonly kind: 'canonical-transaction-v2';
  readonly chainId: string;
  readonly txHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
}

/** The durable wire shape remains flat; older or malformed records use full history. */
export function decodePublishConfirmationBound(entry: {
  confirmationBlockLowerBound?: unknown;
  confirmationBoundEvidence?: unknown;
  confirmationTransactionHash?: unknown;
  confirmationBlockHash?: unknown;
  expectedChainId?: unknown;
}): VerifiedPublishConfirmationBound | undefined {
  return entry.confirmationBoundEvidence === 'canonical-transaction-v2'
    && validPublishConfirmationBound(entry.confirmationBlockLowerBound)
    && typeof entry.expectedChainId === 'string' && entry.expectedChainId.length > 0
    && validHash(entry.confirmationTransactionHash) && validHash(entry.confirmationBlockHash)
    ? { kind: entry.confirmationBoundEvidence, blockNumber: entry.confirmationBlockLowerBound,
      chainId: entry.expectedChainId, txHash: entry.confirmationTransactionHash, blockHash: entry.confirmationBlockHash }
    : undefined;
}

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

/** One bounded budget for the complete validation pass; no unbounded RPC fan-out. */
async function withReceiptDeadline<T>(read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T | null> {
  const abort = new AbortController();
  const cancel = () => abort.abort(signal?.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(() => abort.abort(), 2_000);
  try { return await resolveWithinAbort(() => read(abort.signal), abort.signal); }
  finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
}

/** False finality can mean unavailable blocks/depth, so saved heights stand alone. */
export function hasPublishConfirmationAboveHead(
  bounds: readonly VerifiedPublishConfirmationBound[], head: number | undefined,
): boolean {
  return head !== undefined && bounds.some(bound => bound.blockNumber > head);
}

/** A single bounded pass: the first uncertain identity prevents narrowing history. */
export async function revalidatePublishConfirmationBounds(
  chain: ChainAdapter, bounds: readonly VerifiedPublishConfirmationBound[], signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (bounds.length === 0) return true;
  if (!chain.isReceiptBlockFinalAndCanonical) return false;
  try {
    return await withReceiptDeadline(async readSignal => {
      const seen = new Set<string>();
      for (const bound of bounds) {
        readSignal.throwIfAborted();
        const identity = `${bound.chainId}:${bound.txHash}:${bound.blockNumber}:${bound.blockHash}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        if (bound.chainId !== chain.chainId) return false;
        const canonical = await resolveWithinAbort(s => chain.isReceiptBlockFinalAndCanonical!(bound, { signal: s }), readSignal);
        if (canonical !== true) return false;
      }
      return true;
    }, signal) === true;
  } catch {
    return false;
  } finally {
    signal?.throwIfAborted();
  }
}

/** A peer's claimed height is not authority to skip chain history. */
export async function resolvePublishConfirmationBound(
  chain: ChainAdapter | undefined, request: PublishRequestMsg, merkleRoot: Uint8Array,
  startKAId: bigint, endKAId: bigint,
): Promise<VerifiedPublishConfirmationBound | undefined> {
  if (!chain?.resolvePublishTransaction || chain.chainId !== request.chainId
    || !/^0x[0-9a-fA-F]{64}$/.test(request.txHash ?? '')) return undefined;
  try {
    const resolution = await withReceiptDeadline(signal => chain.resolvePublishTransaction!(request.txHash!, { signal }));
    // The receipt-only API proves inclusion, not configured confirmation depth/canonicality.
    // Older adapters without canonical evidence deliberately retain the history fallback.
    const receipt = resolution?.status === 'confirmed' ? resolution.canonicalReceipt : undefined;
    if (!receipt || !/^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) || !validPublishConfirmationBound(receipt.blockNumber)
      || receipt.txHash.toLowerCase() !== request.txHash!.toLowerCase()
      || receipt.publisherAddress.toLowerCase() !== request.publisherAddress.toLowerCase()
      || receipt.startKAId !== startKAId || receipt.endKAId !== endKAId
      || !receipt.merkleRoot || ethers.hexlify(receipt.merkleRoot) !== ethers.hexlify(merkleRoot)) return undefined;
    return { kind: 'canonical-transaction-v2', blockNumber: receipt.blockNumber,
      chainId: chain.chainId, txHash: receipt.txHash, blockHash: receipt.blockHash };
  } catch {
    // Missing/old adapters, an RPC failure or a malformed receipt cannot narrow the scan.
    return undefined;
  }
}
