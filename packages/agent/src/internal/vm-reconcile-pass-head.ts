// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { BoundedLruCache } from '@origintrail-official/dkg-core';
import type { ChainReconcilerDeps } from '../chain-reconciler.js';
import { VmReconcileQueueClosedError } from '../vm-reconcile-service.js';

/** Whatever the index answers, a graph's count comes from the chain at least this often. */
export const VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS = 60 * 60_000;

interface LiveCount {
  readonly onChainCgId: bigint;
  readonly readAt: number;
  /** Absent while the chain has not answered, and after a failed read. */
  readonly count?: number;
}

/**
 * The last asset count each graph got from the chain, and whether the node's
 * own chain index may answer in its place.
 *
 * A graph with missing assets is swept again within seconds, over and over, and
 * nearly every pass finds the count of the one before. The index knows it too,
 * without a request, as of its own last pass. So it may answer, except when:
 * - something reported news of the graph since the last live count, or an
 *   operator asked for it: the index may not have walked the last block yet;
 * - it says less than the last live count: the list only ever grows, so the
 *   index is behind, or has missed an event;
 * - the last live count is an hour old. That bounds what an index that missed
 *   an event can hide;
 * - it was the count of another on-chain graph, bound to this name before.
 */
export class VmReconcileLiveCounts {
  readonly #counts = new BoundedLruCache<string, LiveCount>(4_096);

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** News of the graph, or a request to look: its next count comes from the chain. */
  expire(localCgId: string): void {
    this.#counts.delete(localCgId);
  }

  async read(
    localCgId: string,
    onChainCgId: bigint,
    readChain: () => Promise<number>,
  ): Promise<number> {
    // Installed before the read, so that news arriving meanwhile removes it.
    const pending: LiveCount = { onChainCgId, readAt: this.now() };
    this.#counts.set(localCgId, pending);
    const count = await readChain();
    if (this.#counts.get(localCgId) === pending) this.#counts.set(localCgId, { ...pending, count });
    return count;
  }

  /** The last live count, or `undefined` when a new one is due. */
  current(localCgId: string, onChainCgId: bigint): number | undefined {
    const last = this.#counts.get(localCgId);
    return last?.onChainCgId === onChainCgId
      && this.now() - last.readAt < VM_RECONCILE_LIVE_COUNT_MAX_AGE_MS
      ? last.count
      : undefined;
  }
}

/** The head for a pass that runs on the index's count: read for the first ordinal to verify, once. */
export interface VmReconcileHeadOnDemand {
  read(): Promise<number | undefined>;
  /** The block that count is true for. No completion is recorded below it. */
  readonly countedAt: number;
}

/** The head an ordinal is verified at: a block, or how to read it. */
export type VmReconcileOrdinalHead = number | undefined | VmReconcileHeadOnDemand;

export interface VmReconcilePassHead extends Pick<ChainReconcilerDeps, 'getKCCount' | 'getHeadBlock'> {
  /** What an ordinal of this pass is verified against, given the pass's own head block. */
  forOrdinals(headBlock: number | undefined): VmReconcileOrdinalHead;
}

/**
 * Where one graph's asset list ends, for one pass: how many assets it has, and
 * the block that is true for.
 *
 * Both come from the chain, or both from one index pass. The pair is what the
 * confirmation depth relies on: every counted asset was registered at or
 * before the head block. An index's block is a little older than the chain's.
 * A copy that is confirmed already completes at it, without a chain read.
 *
 * What a pass verifies against the chain is verified at a head read from the
 * chain, and completed at that head or at the index's block, whichever is
 * later: the endpoint that gave the head can be behind the index, and a
 * completion at an older block would count as settled too early.
 */
export function createVmReconcilePassHead(options: {
  readonly chain: Pick<ChainAdapter,
    'getContextGraphKCCount' | 'getIndexedContextGraphKCCount' | 'getBlockNumber'>;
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
  return {
    getKCCount: async (onChainCgId) => {
      const readChain = async () => checked(Number(await chain.getContextGraphKCCount!(onChainCgId)));
      if (liveCounts === undefined) return readChain();
      const known = liveCounts.current(localCgId, onChainCgId);
      // The index only saves a request. Whatever goes wrong with it, the chain is asked.
      const indexed = known === undefined ? undefined
        : await chain.getIndexedContextGraphKCCount?.(onChainCgId).catch(() => undefined);
      if (known === undefined || indexed === undefined || indexed.count < BigInt(known)) {
        return liveCounts.read(localCgId, onChainCgId, readChain);
      }
      const count = checked(Number(indexed.count));
      indexedBlock = indexed.blockNumber;
      return count;
    },
    getHeadBlock: async () => {
      if (indexedBlock !== undefined) return indexedBlock;
      const headBlock = await readLiveHead();
      if (!isTargetCurrent()) throw new VmReconcileQueueClosedError();
      return headBlock;
    },
    forOrdinals: (headBlock) => (indexedBlock === undefined ? headBlock : {
      read: () => (liveHead ??= readLiveHead()),
      countedAt: indexedBlock,
    }),
  };
}
