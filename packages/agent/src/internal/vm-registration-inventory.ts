// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { Registration, VmRegistrationHints } from './vm-registration-hints.js';

type InventoryObservation = {
  count: number;
  block: number | undefined;
  covered: boolean;
};

function validCount(raw: bigint, graph: string): number {
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`Invalid on-chain KC count for context graph "${graph}": ${count}`);
  }
  return count;
}

export async function readVmInventoryCount(id: bigint, chain: Pick<ChainAdapter,
  'getContextGraphKCCount' | 'getContextGraphKCCountAtBlock'>,
  hint: Registration | undefined, depth: number, readHead: () => Promise<number | undefined>,
  scan?: { localId: string; hints?: VmRegistrationHints; read?: (index: bigint) => Promise<bigint> },
): Promise<InventoryObservation> {
  const graph = scan?.localId ?? String(id);
  const head = hint?.block === undefined ? undefined : await readHead();
  if (hint?.block !== undefined && chain.getContextGraphKCCountAtBlock) {
    const block = Math.max(head ?? 0, hint.block);
    const count = validCount(await (hint.blockHash
      ? chain.getContextGraphKCCountAtBlock(id, block, {
          height: hint.block, hash: hint.blockHash,
          ...(head !== undefined && head >= hint.block + depth
            ? { confirmed: true, ...(hint.replay ? { replay: hint.replay } : {}) } : {}),
        })
      : chain.getContextGraphKCCountAtBlock(id, block)), graph);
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
    return { count, block, covered: true };
  }
  const count = validCount(await chain.getContextGraphKCCount!(id), graph);
  if (hint?.block !== undefined && head !== undefined && head < hint.block) {
    throw new Error('VM inventory has not reached the observed registration block');
  }
  if (hint?.inventory && count < hint.inventory.count) throw new Error('VM inventory needs a pinned confirmation');
  const covered = hint?.block === undefined || (!!scan?.hints &&
    await registrationCovered(id, hint, count, scan.hints, scan.read));
  return { count, block: undefined, covered };
}

export async function registrationCovered(
  id: bigint, hint: Registration, count: number, hints: VmRegistrationHints,
  read?: (index: bigint) => Promise<bigint>,
): Promise<boolean> {
  if (!count || !read || hint.kaId === undefined) return false;
  const end = hints.scanEnd(id, hint, count);
  const floor = Math.max(0, end - 8);
  for (let j = end; j > floor; j--) {
    if (await read(BigInt(j - 1)) === hint.kaId) return true;
  }
  hints.scanned(id, hint, floor);
  return false;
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
  private observed?: { hint: Registration; covered: boolean };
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
    const { count, block, covered } = await readVmInventoryCount(id, chain, hint, depth, () => this.head(), {
      localId, hints,
      read: chain.getContextGraphKCAt ? async index => {
        fence();
        return chain.getContextGraphKCAt!(id, index);
      } : undefined,
    });
    fence();
    hints?.recordCount(id, hint, count, block);
    this.observed = hint && hints ? { hint, covered } : undefined;
    return count;
  }

  committed(current: boolean): void {
    if (!this.observed) return;
    const { hints, id } = this.context;
    const { hint, covered } = this.observed;
    if (current && covered) hints?.acknowledge(id, hint);
    else hints?.reoffer(id, hint, this.context.localId);
  }
}
