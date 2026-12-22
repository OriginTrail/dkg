// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { Registration, VmRegistrationHints } from './vm-registration-hints.js';

export async function readVmInventoryCount(id: bigint, chain: Pick<ChainAdapter,
  'getContextGraphKCCount' | 'getContextGraphKCCountAtBlock'>,
  hint: Registration | undefined, depth: number, readHead: () => Promise<number | undefined>) {
  const head = hint?.block === undefined ? undefined : await readHead();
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

/** Only the pass that read this revision can acknowledge it after cursor commit. */
export class VmInventoryPass {
  private observed?: { id: bigint; hint: Registration; covered: boolean };
  constructor(private readonly hints: VmRegistrationHints | undefined) {}

  async read(id: bigint, chain: Parameters<typeof readVmInventoryCount>[1], depth: number,
    fence: () => void, localId: string, readHead: () => Promise<number | undefined>): Promise<number> {
    const hint = this.hints?.lookup(id);
    const { count, block } = await readVmInventoryCount(id, chain, hint, depth, readHead);
    fence();
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid on-chain KC count for context graph "${localId}": ${count}`);
    }
    this.hints?.recordCount(id, hint, count, block);
    if (hint) this.observed = { id, hint, covered: hint.block === undefined || block !== undefined };
    return count;
  }

  committed(): void {
    if (!this.observed) return;
    const { id, hint, covered } = this.observed;
    // A legacy tip may come from a different replica than the count. Keep
    // the timer fallback until a block-pinned inventory can retire this hint.
    if (covered) this.hints?.acknowledge(id, hint);
    else this.hints?.reoffer(id, hint);
  }
}
