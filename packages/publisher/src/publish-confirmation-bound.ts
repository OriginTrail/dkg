import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { PublishRequestMsg } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';

export function validPublishConfirmationBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** A peer's claimed height is not authority to skip chain history. */
export async function resolvePublishConfirmationBound(
  chain: ChainAdapter | undefined, request: PublishRequestMsg, merkleRoot: Uint8Array,
  startKAId: bigint, endKAId: bigint,
): Promise<number | undefined> {
  if (!chain?.resolvePublishByTxHash || chain.chainId !== request.chainId
    || !/^0x[0-9a-fA-F]{64}$/.test(request.txHash ?? '')) return undefined;
  const abort = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const receipt = await Promise.race([
      chain.resolvePublishByTxHash(request.txHash!, { signal: abort.signal, skipBlockTimestamp: true }),
      new Promise<undefined>(resolve => { timeout = setTimeout(() => { abort.abort(); resolve(undefined); }, 2_000); }),
    ]);
    if (!receipt || !validPublishConfirmationBound(receipt.blockNumber)
      || receipt.txHash.toLowerCase() !== request.txHash!.toLowerCase()
      || receipt.publisherAddress.toLowerCase() !== request.publisherAddress.toLowerCase()
      || receipt.startKAId !== startKAId || receipt.endKAId !== endKAId
      || !receipt.merkleRoot || ethers.hexlify(receipt.merkleRoot) !== ethers.hexlify(merkleRoot)) return undefined;
    return receipt.blockNumber;
  } catch {
    // Missing/old adapters, an RPC failure or a malformed receipt cannot narrow the scan.
    return undefined;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
