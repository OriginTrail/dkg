// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { Registration } from './vm-registration-hints.js';

export async function readVmInventoryCount(id: bigint, chain: Pick<ChainAdapter,
  'getContextGraphKCCount' | 'getContextGraphKCCountAtBlock' | 'getBlockNumber'>,
  hint: Registration | undefined, depth: number) {
  const head = hint?.block === undefined ? undefined : await chain.getBlockNumber?.();
  if (hint?.block !== undefined && chain.getContextGraphKCCountAtBlock) {
    const block = Math.max(head ?? 0, hint.block);
    const count = Number(await chain.getContextGraphKCCountAtBlock(id, block));
    const previous = hint.inventory;
    if (previous && count < previous.count) {
      // A shorter answer can indicate lag, or a reorg of an unfinished tip.
      // Re-read that height on the canonical chain once it has confirmation
      // depth. Only the confirmed count can veto a new tip indefinitely.
      const confirmed = head !== undefined && head >= previous.block + depth
        ? Number(await chain.getContextGraphKCCountAtBlock(id, previous.block)) : undefined;
      if (confirmed === undefined || !Number.isSafeInteger(confirmed) || confirmed < 0 || count < confirmed) {
        throw new Error('VM inventory fell behind an unfinished registration');
      }
    }
    return { count, block };
  }
  const count = Number(await chain.getContextGraphKCCount!(id));
  if (hint?.block !== undefined && head !== undefined && head < hint.block) {
    throw new Error('VM inventory has not reached the observed registration block');
  }
  if (hint?.inventory && count < hint.inventory.count) throw new Error('VM inventory needs a pinned confirmation');
  return { count, block: undefined };
}
