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

export function snapshotVmCursor(cursor: CursorState): CursorState {
  return { ...cursor, ahead: new Map(cursor.ahead) };
}

export function publishVmCursor(live: CursorState, working: CursorState, committed: boolean): void {
  if (committed) live.watermark = working.watermark;
  // Never reintroduce provisional rows discarded by a replacement, even
  // on rejection. Uncommitted watermark advances must be revisited instead.
  live.ahead = new Map(working.ahead);
  live.scanOrdinal = !committed && working.watermark > live.watermark
    ? live.watermark : Math.max(live.watermark, working.scanOrdinal);
  live.registration = working.registration;
}

interface InventoryContext {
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
  private observedAt?: number;

  /** The confirmation head and the minimum date of a new completion are distinct. */
  completionBlock(block: number): number { return Math.max(block, this.observedAt ?? 0); }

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
    const { working } = this.context;
    this.observedAt = hint?.block;
    if (hint && working) {
      const prior = working.registration;
      if (working.ahead.size && prior?.revision !== hint.revision) {
        // An append can retain old confirmations only if the previous
        // inventory is still on the canonical chain at its observed hash.
        let append = false;
        if (prior?.block !== undefined && prior.hash && count > prior.count && block !== undefined
          && block > prior.block && chain.getContextGraphKCCountAtBlock) {
          try {
            const old = await chain.getContextGraphKCCountAtBlock(id, prior.block,
              { mode: 'match', height: prior.block, hash: prior.hash });
            append = old === BigInt(prior.count);
          } catch { /* Without continuity proof, recheck uncommitted ordinals. */ }
          fence();
          this.assertCurrent();
        }
        if (!append) {
          working.ahead.clear();
          working.scanOrdinal = working.watermark;
        }
      }
      working.registration = { revision: hint.revision, count, block,
        hash: block === hint.block ? hint.blockHash : undefined };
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
    if (current && covered) hints?.acknowledge(id, hint);
    else hints?.reoffer(id, hint, this.context.localId);
  }
}
