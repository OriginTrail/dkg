// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter, IndexedContextGraphCount } from '@origintrail-official/dkg-chain';
import { BoundedLruCache } from '@origintrail-official/dkg-core';
import type { ChainReconcilerDeps } from '../chain-reconciler.js';
import { VmReconcileQueueClosedError } from '../vm-reconcile-service.js';

/** Whatever the index answers, a graph's count comes from the chain at least this often. */
export const VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS = 60 * 60_000;

interface Comparison {
  readonly onChainCgId: bigint;
  readonly comparedAt: number;
  /** Absent while the chain has not answered, and when index and chain did not agree. */
  readonly listed?: IndexedContextGraphCount;
}

/**
 * For each graph, the asset list on which the node's own chain index and the
 * chain agreed last.
 *
 * A graph with missing assets is swept again within seconds, over and over, and
 * nearly every pass finds the count of the one before. The index knows it too,
 * without a request. But an endpoint can leave out an event when the index reads
 * it, and then the index misses an asset for good and gives each later one too
 * early a position. A pass that believed it would settle the missed asset's
 * position with another asset, and nothing would look for it again.
 *
 * So the index may only say that nothing has changed: it lists as many assets as
 * when both agreed, with the same last one. Everything else is a matter for the
 * chain: more assets, fewer, another last one, no agreement yet, news of the
 * graph, an operator's request, another on-chain graph bound to the name.
 *
 * An agreement lasts an hour. An asset whose event the index missed, and of which
 * no other news arrives, is looked for from then on.
 */
export class VmReconcileLiveCounts {
  readonly #comparisons = new BoundedLruCache<string, Comparison>(4_096);

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** News of the graph, or a request to look: its next count comes from the chain. */
  expire(localCgId: string): void {
    this.#comparisons.delete(localCgId);
  }

  /**
   * To be called before the chain is asked. The result records what both agreed
   * on, unless news has arrived since.
   */
  compare(localCgId: string, onChainCgId: bigint): (listed: IndexedContextGraphCount) => void {
    const pending: Comparison = { onChainCgId, comparedAt: this.now() };
    this.#comparisons.set(localCgId, pending);
    return (listed) => {
      if (this.#comparisons.get(localCgId) === pending) this.#comparisons.set(localCgId, { ...pending, listed });
    };
  }

  /** Whether the chain is known to have exactly the list that the index gives now. */
  agreedOn(localCgId: string, onChainCgId: bigint, indexed: IndexedContextGraphCount): boolean {
    const last = this.#comparisons.get(localCgId);
    return last?.listed !== undefined
      && last.onChainCgId === onChainCgId
      && this.now() - last.comparedAt < VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS
      && last.listed.count === indexed.count
      && last.listed.lastKaId === indexed.lastKaId;
  }
}

/** What a pass knows of the chain, for the ordinals it visits. */
export interface VmReconcileHeadOnDemand {
  /** The head an ordinal is verified at. On the index's count: read for the first one to verify, once. */
  read(): Promise<number | undefined>;
  /** The block the count is true for. No completion is recorded below it. */
  readonly countedAt: number | undefined;
  /**
   * The asset at a position of the graph's list. Read again after a fetch from a
   * peer: a reorg can have put another asset there meanwhile.
   */
  kaIdAt(onChainCgId: bigint, ordinal: number): Promise<bigint>;
}

/** The head an ordinal is verified at: a block, or what its pass knows. */
export type VmReconcileOrdinalHead = number | undefined | VmReconcileHeadOnDemand;

export interface VmReconcilePassHead extends Pick<ChainReconcilerDeps, 'getKCCount' | 'getHeadBlock'> {
  /** What an ordinal of this pass is verified against, given the pass's own head block. */
  forOrdinals(headBlock: number | undefined): VmReconcileHeadOnDemand;
}

/**
 * Where one graph's asset list ends, for one pass: how many assets it has, the
 * block that is true for, and which asset is at which position.
 *
 * Count and block both come from the chain, or both from one index pass. The
 * pair is what the confirmation depth relies on: every counted asset was
 * registered at or before the head block. An index's block is a little older
 * than the chain's. A copy that is confirmed already completes at it, without a
 * chain read.
 *
 * Positions come from the index only as far as this pass knows that the chain's
 * list begins with the index's, and only from the list that was compared: the
 * index can move on while the pass runs. The chain gives all others.
 *
 * What a pass verifies against the chain is verified at a head read from the
 * chain, and completed at that head or at the index's block, whichever is
 * later: the endpoint that gave the head can be behind the index, and a
 * completion at an older block would count as settled too early.
 */
export function createVmReconcilePassHead(options: {
  readonly chain: Pick<ChainAdapter,
    'getContextGraphKCCount' | 'getContextGraphKCAt' | 'getIndexedContextGraphKCCount' | 'getBlockNumber'>;
  readonly localCgId: string;
  /** Without it every pass asks the chain. */
  readonly liveCounts?: VmReconcileLiveCounts;
  readonly isTargetCurrent: () => boolean;
  readonly onHeadBlockFailed?: (error: unknown) => void;
}): VmReconcilePassHead {
  const { chain, localCgId, liveCounts, isTargetCurrent } = options;
  const checked = (count: number): number => {
    if (!isTargetCurrent()) throw new VmReconcileQueueClosedError();
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid on-chain KC count for context graph "${localCgId}": ${count}`);
    }
    return count;
  };
  let indexedBlock: number | undefined;
  /** The index's list, once this pass knows that the chain's begins with the same assets. */
  let listed: IndexedContextGraphCount | undefined;
  let liveHead: Promise<number | undefined> | undefined;
  // Capability-absent chains disable the reorg gate; transient RPC failures
  // still throw so the durable watermark cannot advance.
  const readLiveHead = async (): Promise<number | undefined> => {
    try {
      return typeof chain.getBlockNumber === 'function' ? await chain.getBlockNumber() : undefined;
    } catch (error) {
      // What needs the head is left for later, and the pass is told why. Asking
      // it again soon repeats no chain read: without a head nothing is verified.
      options.onHeadBlockFailed?.(error);
      throw error;
    }
  };
  /** The position that was read along with the count, for the visit that comes to it. */
  let compared: { readonly ordinal: number; readonly kaId: bigint } | undefined;
  return {
    getKCCount: async (onChainCgId) => {
      const readChain = async () => checked(Number(await chain.getContextGraphKCCount!(onChainCgId)));
      if (liveCounts === undefined) return readChain();
      // The index only saves requests. Whatever goes wrong with it, the chain is asked.
      const indexed = await chain.getIndexedContextGraphKCCount?.(onChainCgId).catch(() => undefined);
      if (indexed !== undefined && liveCounts.agreedOn(localCgId, onChainCgId, indexed)) {
        const count = checked(Number(indexed.count));
        indexedBlock = indexed.blockNumber;
        listed = indexed;
        return count;
      }
      const agreed = liveCounts.compare(localCgId, onChainCgId);
      // What proves the index's list is its last asset: at the same position on the
      // chain, nothing before it is missing. An equal count proves nothing by itself:
      // the endpoint can be behind the index, and make up for what the index misses.
      // In the background class the two reads leave in one request.
      const last = indexed === undefined || indexed.count === 0n ? undefined
        : (async () => chain.getContextGraphKCAt!(onChainCgId, indexed.count - 1n))().catch(() => undefined);
      const [count, lastKaId] = await Promise.all([readChain(), last]);
      if (lastKaId !== undefined) compared = { ordinal: Number(indexed!.count) - 1, kaId: lastKaId };
      if (indexed !== undefined && (indexed.count === 0n || (lastKaId !== undefined && lastKaId === indexed.lastKaId))) {
        // Good for the positions it has, also when the chain has more assets by now.
        listed = indexed;
        if (indexed.count === BigInt(count)) agreed(indexed);
      }
      return count;
    },
    getHeadBlock: async () => {
      if (indexedBlock !== undefined) return indexedBlock;
      const headBlock = await readLiveHead();
      if (!isTargetCurrent()) throw new VmReconcileQueueClosedError();
      return headBlock;
    },
    forOrdinals: (headBlock) => ({
      read: indexedBlock === undefined ? async () => headBlock : () => (liveHead ??= readLiveHead()),
      countedAt: indexedBlock ?? headBlock,
      kaIdAt: async (onChainCgId, ordinal) => {
        if (compared?.ordinal === ordinal) {
          const { kaId } = compared;
          compared = undefined;
          return kaId;
        }
        return chain.getContextGraphKCAt!(onChainCgId, BigInt(ordinal), listed);
      },
    }),
  };
}
