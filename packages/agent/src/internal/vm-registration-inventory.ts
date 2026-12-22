// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { Registration } from './vm-registration-hints.js';

export async function readVmInventoryCount(id: bigint, chain: Pick<ChainAdapter,
  'getContextGraphKCCount' | 'getContextGraphKCCountAtBlock' | 'getBlockNumber'>, hint?: Registration): Promise<number> {
  const head = hint?.block === undefined ? undefined : await chain.getBlockNumber?.();
  let count: number;
  if (hint?.block !== undefined && chain.getContextGraphKCCountAtBlock) {
    count = Number(await chain.getContextGraphKCCountAtBlock(id, Math.max(head ?? 0, hint.block)));
  } else {
    count = Number(await chain.getContextGraphKCCount!(id));
    if (hint?.block !== undefined && head !== undefined && head < hint.block) {
      throw new Error('VM inventory has not reached the observed registration block');
    }
  }
  if (hint) {
    if (count < (hint.minimumCount ?? 0)) throw new Error('VM inventory fell behind an unfinished registration');
    if (Number.isSafeInteger(count) && count >= 0) hint.minimumCount = count;
  }
  return count;
}
