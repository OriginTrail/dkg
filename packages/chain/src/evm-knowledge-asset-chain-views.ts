// SPDX-License-Identifier: Apache-2.0

/**
 * What the chain says about several Knowledge Assets, in one request.
 *
 * A node that recovers a run of assets compares each with the same three views:
 * the latest root, the number of roots and the Context Graph it belongs to.
 * The assets arrive one after the other, so the shared read batches never see
 * two of them in one turn. Here the views of the whole run are read together.
 */

import { ethers, type Contract } from 'ethers';
import type { ChainReadOptions } from './chain-adapter.js';
import { DEFAULT_CONTRACT_READ_BATCH_MAX_CALLS, type BatchedContractCall, type BatchedContractCallResult } from './contract-read-batcher.js';
import { BATCHABLE_CONTRACT_VIEWS } from './evm-contract-view.js';
import { decodeKnowledgeAssetMerkleRootCount } from './evm-knowledge-asset-update-context.js';
import { decodeContractResult } from './evm-multicall-wire.js';

export interface KnowledgeAssetChainViews {
  readonly latestRoot: Uint8Array;
  readonly rootCount: bigint;
  readonly boundContextGraphId: bigint;
}

/** Optional capability of a chain adapter that can read the views of several assets in one request. */
export interface KnowledgeAssetChainViewsReader {
  /**
   * The views of up to {@link MAX_KNOWLEDGE_ASSETS_PER_CHAIN_VIEWS_READ} assets at the latest block.
   * An asset without a complete answer is missing from the result. Resolves
   * `undefined`, without a request for the views, where they cannot be read together.
   */
  readKnowledgeAssetChainViews(
    kaIds: readonly bigint[],
    options?: ChainReadOptions,
  ): Promise<ReadonlyMap<bigint, KnowledgeAssetChainViews> | undefined>;
}

const CALLS_PER_ASSET = 3;

/** One request carries as many calls as a shared read batch, and no more. */
export const MAX_KNOWLEDGE_ASSETS_PER_CHAIN_VIEWS_READ = Math.floor(DEFAULT_CONTRACT_READ_BATCH_MAX_CALLS / CALLS_PER_ASSET);

export interface KnowledgeAssetChainViewContracts {
  readonly knowledgeAssets: Contract;
  readonly contextGraphs: Contract;
}

function viewsOf({ knowledgeAssets, contextGraphs }: KnowledgeAssetChainViewContracts) {
  return [
    { contract: knowledgeAssets, method: BATCHABLE_CONTRACT_VIEWS.getLatestMerkleRoot.method },
    { contract: knowledgeAssets, method: BATCHABLE_CONTRACT_VIEWS.getKnowledgeAssetUpdateContext.method },
    { contract: contextGraphs, method: BATCHABLE_CONTRACT_VIEWS.kaToContextGraph.method },
  ];
}

export function knowledgeAssetChainViewCalls(
  contracts: KnowledgeAssetChainViewContracts,
  kaIds: readonly bigint[],
): BatchedContractCall[] {
  const views = viewsOf(contracts);
  return kaIds.flatMap((kaId) => views.map(({ contract, method }) => ({
    target: contract.target as string, callData: contract.interface.encodeFunctionData(method, [kaId]),
  })));
}

/** An asset with a call that failed or does not decode is left out: its caller reads it on its own. */
export function decodeKnowledgeAssetChainViews(
  contracts: KnowledgeAssetChainViewContracts,
  kaIds: readonly bigint[],
  results: readonly BatchedContractCallResult[],
): ReadonlyMap<bigint, KnowledgeAssetChainViews> {
  const views = viewsOf(contracts);
  const decoded = new Map<bigint, KnowledgeAssetChainViews>();
  kaIds.forEach((kaId, asset) => {
    const answers = results.slice(asset * CALLS_PER_ASSET, (asset + 1) * CALLS_PER_ASSET);
    if (answers.length !== CALLS_PER_ASSET || answers.some(({ success }) => !success)) return;
    try {
      const [root, context, contextGraphId] = answers.map(({ returnData }, view) =>
        decodeContractResult(views[view]!.contract.interface, views[view]!.method, returnData));
      decoded.set(kaId, Object.freeze({
        latestRoot: ethers.getBytes(root as string),
        rootCount: decodeKnowledgeAssetMerkleRootCount(context, kaId),
        boundContextGraphId: BigInt(contextGraphId as bigint),
      }));
    } catch {
      // Left out, see above.
    }
  });
  return decoded;
}
