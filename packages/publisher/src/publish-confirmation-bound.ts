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

export interface PublishConfirmationBoundsValidation {
  readonly allCanonical: boolean;
  /** Any saved receipt beyond this head prevents expiry; false finality is ambiguous. */
  readonly requiresHigherHead: boolean;
}

/** Evaluate every identity: one stale receipt must not hide another canonical receipt. */
export async function revalidatePublishConfirmationBounds(
  chain: ChainAdapter, bounds: readonly VerifiedPublishConfirmationBound[], head: number | undefined, signal?: AbortSignal,
): Promise<PublishConfirmationBoundsValidation> {
  const checks = new Map<string, { bound: VerifiedPublishConfirmationBound; canonical?: boolean }>();
  for (const bound of bounds) checks.set(`${bound.chainId}:${bound.txHash}:${bound.blockNumber}:${bound.blockHash}`, { bound });
  if (chain.isReceiptBlockFinalAndCanonical && checks.size > 0) {
    try {
      await withReceiptDeadline(async readSignal => {
        for (const check of checks.values()) {
          readSignal.throwIfAborted();
          if (check.bound.chainId !== chain.chainId) { check.canonical = false; continue; }
          try {
            const canonical = await resolveWithinAbort(s => chain.isReceiptBlockFinalAndCanonical!(check.bound, { signal: s }), readSignal);
            check.canonical = canonical ?? undefined;
          } catch {
            // Continue within the shared budget so an unavailable lower receipt
            // cannot mask a canonical higher one. Unchecked heights stay protected.
            readSignal.throwIfAborted();
          }
        }
      }, signal);
    } catch {
      // Timeout/uncertainty leaves unvisited identities explicitly unknown.
    }
  }
  signal?.throwIfAborted();
  const results = [...checks.values()];
  return {
    allCanonical: results.every(check => check.canonical === true),
    // The boolean API also returns false for missing blocks or insufficient
    // confirmation depth. It cannot prove an above-head receipt noncanonical.
    requiresHigherHead: head !== undefined && results.some(check => check.bound.blockNumber > head),
  };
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
