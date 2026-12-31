// SPDX-License-Identifier: Apache-2.0

/** The chain views of a run of assets, read in one request. */

import { Contract, ethers } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';

import { loadAbi } from '../src/evm-adapter-abi.js';
import {
  decodeKnowledgeAssetChainViews,
  knowledgeAssetChainViewCalls,
  MAX_KNOWLEDGE_ASSETS_PER_CHAIN_VIEWS_READ,
} from '../src/evm-knowledge-asset-chain-views.js';
import { background, checkedAdapter, makeAdapter, rootOf } from './fixtures/request-counting-adapter.js';

afterEach(() => { delete process.env.DKG_DISABLE_RPC_READ_BATCHING; });

const kaIds = Array.from({ length: 10 }, (_unused, index) => BigInt(index + 1));

describe('chain views of several assets', () => {
  it('reads root, count and graph of ten assets in one request, as the single views answer them', async () => {
    const { adapter, requests, policies } = await checkedAdapter();

    const views = await background(() => adapter.readKnowledgeAssetChainViews(kaIds));

    expect(requests).toEqual(['kas.chainViews aggregate3']);
    expect(policies.get('kas.chainViews aggregate3')).toBe('watchdogPointRead');
    expect([...views!.keys()]).toEqual(kaIds);
    for (const kaId of kaIds) {
      const view = views!.get(kaId)!;
      expect(ethers.hexlify(view.latestRoot)).toBe(rootOf(kaId));
      expect(view.latestRoot).toEqual(await adapter.getLatestMerkleRoot(kaId));
      expect(view.rootCount).toBe(await adapter.getMerkleRootCount(kaId));
      expect(view.boundContextGraphId).toBe(await adapter.getKAContextGraphId(kaId));
    }
  });

  it('asks for no more assets than one shared batch has calls for', async () => {
    const { adapter, requests } = await checkedAdapter();
    const many = Array.from({ length: 40 }, (_unused, index) => BigInt(index + 1));

    const views = await background(() => adapter.readKnowledgeAssetChainViews(many));

    expect(MAX_KNOWLEDGE_ASSETS_PER_CHAIN_VIEWS_READ).toBe(21);
    expect([...views!.keys()]).toEqual(many.slice(0, 21));
    expect(requests).toHaveLength(1);
  });

  it('sends nothing for a caller in the foreground, or with shared reads switched off', async () => {
    const { adapter, requests } = await checkedAdapter();

    await expect(adapter.readKnowledgeAssetChainViews(kaIds)).resolves.toBeUndefined();
    process.env.DKG_DISABLE_RPC_READ_BATCHING = '1';
    await expect(background(() => adapter.readKnowledgeAssetChainViews(kaIds))).resolves.toBeUndefined();

    expect(requests).toEqual([]);
  });

  it('looks for the contract once where it is missing, not for each run of assets', async () => {
    const { adapter, requests } = makeAdapter();
    (adapter as unknown as { readProvider: unknown }).readProvider = async (label: string) => {
      requests.push(label);
      return '0x';
    };

    for (let run = 0; run < 3; run += 1) {
      await expect(background(() => adapter.readKnowledgeAssetChainViews(kaIds))).resolves.toBeUndefined();
    }

    expect(requests).toEqual(['multicall3.getCode']);
  });

  it('leaves out an asset with a failed or unreadable answer, and keeps the others', () => {
    const contracts = {
      knowledgeAssets: new Contract(`0x${'a1'.repeat(20)}`, loadAbi('DKGKnowledgeAssets')),
      contextGraphs: new Contract(`0x${'c9'.repeat(20)}`, loadAbi('ContextGraphStorage')),
    };
    const encode = (contract: Contract, method: string, values: readonly unknown[]) => ({
      success: true, returnData: contract.interface.encodeFunctionResult(method, values),
    });
    const answers = (kaId: bigint) => [
      encode(contracts.knowledgeAssets, 'getLatestMerkleRoot', [rootOf(kaId)]),
      encode(contracts.knowledgeAssets, 'getKnowledgeAssetUpdateContext', [2n, 1n, 4_096n, 12n, 500n, false, 17]),
      encode(contracts.contextGraphs, 'kaToContextGraph', [42n]),
    ];
    expect(knowledgeAssetChainViewCalls(contracts, [1n, 2n]).map(({ target }) => target)).toEqual([
      contracts.knowledgeAssets.target, contracts.knowledgeAssets.target, contracts.contextGraphs.target,
      contracts.knowledgeAssets.target, contracts.knowledgeAssets.target, contracts.contextGraphs.target,
    ]);

    const failed = answers(2n);
    failed[2] = { success: false, returnData: '0x' };
    const unreadable = answers(3n);
    unreadable[0] = { success: true, returnData: '0x' };
    const views = decodeKnowledgeAssetChainViews(contracts, [1n, 2n, 3n, 4n, 5n],
      [...answers(1n), ...failed, ...unreadable, ...answers(4n)]);

    expect([...views.keys()]).toEqual([1n, 4n]);
    expect(views.get(4n)).toEqual({ latestRoot: ethers.getBytes(rootOf(4n)), rootCount: 2n, boundContextGraphId: 42n });
  });
});
