// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { Registration, VmRegistrationHints } from './vm-registration-hints.js';

export async function readVmInventoryCount(id: bigint, chain: Pick<ChainAdapter,
  'getContextGraphKCCount' | 'getContextGraphKCCountAtBlock'>,
  hint: Registration | undefined, depth: number, readHead: () => Promise<number | undefined>) {
  const head = hint?.block === undefined ? undefined : await readHead();
  if (hint?.block !== undefined && chain.getContextGraphKCCountAtBlock) {
    const block = Math.max(head ?? 0, hint.block);
    const count = Number(await (hint.blockHash
      ? chain.getContextGraphKCCountAtBlock(id, block, {
          height: hint.block, hash: hint.blockHash,
          ...(hint.replay && head !== undefined && head >= hint.block + depth ? { replay: hint.replay } : {}),
        })
      : chain.getContextGraphKCCountAtBlock(id, block)));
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

type Coverage = 'unanchored' | 'pinned' | 'asset-observed' | 'pending';

export async function registrationCoverage(
  id: bigint, hint: Registration, count: number, block: number | undefined, hints: VmRegistrationHints,
  read?: (index: bigint) => Promise<bigint>,
): Promise<Coverage> {
  if (hint.block === undefined) return 'unanchored';
  if (block !== undefined) return 'pinned';
  if (!count || !read || hint.kaId === undefined) return 'pending';
  const end = hints.scanEnd(id, count);
  const floor = Math.max(0, end - 8);
  for (let j = end; j > floor; j--) {
    if (await read(BigInt(j - 1)) === hint.kaId) return 'asset-observed';
  }
  hints.scanned(id, hint, floor);
  return 'pending';
}

interface InventoryContext {
  id: bigint;
  localId: string;
  chain: Pick<ChainAdapter, 'getContextGraphKCCount' | 'getContextGraphKCCountAtBlock' | 'getBlockNumber' | 'getContextGraphKCAt'>;
  depth: number;
  hints?: VmRegistrationHints;
  fence(): void;
  headFailed(error: unknown): void;
}

/** One resolved target owns both the tip sample and the registration revision.
 * The caller acknowledges only after materialization and watermark commit. */
export class VmInventoryPass {
  private observed?: { hint: Registration; coverage: Coverage };
  private sampled?: number;

  constructor(private readonly context: InventoryContext) {}

  async head(): Promise<number | undefined> {
    const { chain, fence, headFailed } = this.context;
    fence();
    if (this.sampled !== undefined || !chain.getBlockNumber) return this.sampled;
    let head: number;
    try { head = await chain.getBlockNumber(); }
    catch (error) { headFailed(error); throw error; }
    fence();
    return this.sampled = head;
  }

  async read(id: bigint): Promise<number> {
    const { hints, localId, chain, depth, fence } = this.context;
    fence();
    if (id !== this.context.id) throw new Error('VM inventory targeted another graph');
    const hint = hints?.lookup(id);
    const { count, block } = await readVmInventoryCount(id, chain, hint, depth, () => this.head());
    fence();
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid on-chain KC count for context graph "${localId}": ${count}`);
    }
    hints?.recordCount(id, hint, count, block);
    if (hint && hints) {
      const coverage = await registrationCoverage(id, hint, count, block, hints,
        chain.getContextGraphKCAt ? async index => {
          fence();
          return chain.getContextGraphKCAt!(id, index);
        } : undefined);
      fence();
      this.observed = { hint, coverage };
    }
    return count;
  }

  committed(current: boolean): void {
    if (!this.observed) return;
    const { hints, id } = this.context;
    const { hint, coverage } = this.observed;
    if (current && coverage !== 'pending') hints?.acknowledge(id, hint);
    else hints?.reoffer(id, hint);
  }
}
