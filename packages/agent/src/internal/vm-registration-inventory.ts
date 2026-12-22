// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter, RegistrationCountPolicy } from '@origintrail-official/dkg-chain';
import type { CursorState } from '../reconcile-cursor.js';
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
    const policy: RegistrationCountPolicy = !hint.blockHash ? { mode: 'pinned' }
      : head !== undefined && head >= hint.block + depth
        ? { mode: 'allow-confirmed-replacement', height: hint.block, hash: hint.blockHash,
          ...(hint.replay ? { replay: hint.replay } : {}) }
        : { mode: 'match', height: hint.block, hash: hint.blockHash };
    let count = validCount(await (policy.mode === 'pinned'
      ? chain.getContextGraphKCCountAtBlock(id, block)
      : chain.getContextGraphKCCountAtBlock(id, block, policy)), graph);
    const previous = hint.inventory;
    if (previous && count < previous.count) {
      if (head === undefined || head < previous.block + depth) throw new Error('VM inventory fell behind an unfinished registration');
      // Repeat the whole observation with the historical comparison inside
      // one provider attempt. Its tip is the one used for this pass.
      count = validCount(await chain.getContextGraphKCCountAtBlock(id, block, { ...policy, compareAt: previous.block }), graph);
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

// The in-memory completions belong to a specific registration revision.
const heldRevision = new WeakMap<CursorState, number>();
interface InventoryContext {
  live?: CursorState;
  working?: CursorState;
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
    this.observed = hint && hints ? { hint, covered } : undefined;
    this.assertCurrent();
    const { live, working } = this.context;
    if (hint && live && working && working.ahead.size && heldRevision.get(live) !== hint.revision) {
      // A same-count reorg may replace the KA at any uncommitted ordinal.
      // Retry only uncommitted slots and keep the durable watermark intact.
      working.ahead.clear();
      working.scanOrdinal = working.watermark;
    }
    hints?.recordCount(id, hint, count, block);
    return count;
  }

  assertCurrent(): void {
    const { hints, id } = this.context;
    if (this.observed && hints?.lookup(id)?.revision !== this.observed.hint.revision) {
      throw new Error('VM inventory changed during materialization');
    }
  }

  committed(current: boolean): void {
    if (!this.observed) return;
    const { hints, id } = this.context;
    const { hint, covered } = this.observed;
    if (this.context.live) heldRevision.set(this.context.live, hint.revision);
    if (current && covered) hints?.acknowledge(id, hint);
    else hints?.reoffer(id, hint, this.context.localId);
  }
}
