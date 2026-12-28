// SPDX-License-Identifier: Apache-2.0

/**
 * A seller's offer, the first one or a renewal, whose transaction is still open when the offer job runs again: the
 * offer keeps its content until the chain has an answer, so the transaction is recorded and the renewals go on as
 * updates of the same asset.
 * Real agent, publisher and store; the chain answers without a node.
 */
import { describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import { ethers } from 'ethers';
import { createRpcTimeoutError, type CanonicalFinalizationReceipt, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { TypedEventBus } from '@origintrail-official/dkg-core';
import { GRAPH_KNOWLEDGE_ASSET_LOCAL_CONTROL_PREDICATES } from '@origintrail-official/dkg-publisher';
import { NamedKaRecoveryPendingLog } from '../../agent/src/named-ka-recovery-pending-log.js';
import { GRAPH, META, NAME, offer, startSeller, wallet } from './_helpers/offer-seller.js';

const TX = `0x${'ab'.repeat(32)}`;

/** A seller whose first offer signed its transaction and then stopped waiting for it. */
async function firstOfferTimedOut() {
  const seller = await startSeller();
  const { agent, chain } = seller;
  const send = vi.fn(async (_graph: string, _selection: string, options: { onPhase?: (phase: string, status: string) => Promise<void> }) => {
    await options.onPhase?.(`chain:txsigned:tx-${TX}`, 'start');
    throw createRpcTimeoutError('timed out waiting for a receipt', { txHash: TX });
  });
  Object.assign(agent, {
    getContextGraphOnChainId: async () => '5', eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
    invalidateListContextGraphsCache: () => undefined, publishFromSharedMemory: send,
  });
  await expect(seller.publish(offer(1))).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
  const { swmCurrentAssertion: root, kaNumber } = await agent.assertion.history(GRAPH, NAME);
  const kaId = (BigInt(wallet.address) << 96n) | BigInt(kaNumber);
  const answer = (resolution: PublishTransactionResolution) => vi.spyOn(chain, 'resolvePublishTransaction').mockResolvedValue(resolution);
  return {
    seller, send, kaId, answer,
    shared: async () => (await agent.assertion.history(GRAPH, NAME)).swmCurrentAssertion === root,
    /** The transaction is mined and final, with the content of the first offer. */
    mined: () => {
      const merkleRoot = ethers.getBytes(`0x${root}`);
      const receipt: CanonicalFinalizationReceipt = {
        txHash: TX, blockNumber: 1, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot, publisherAddress: wallet.address,
        authorAddress: wallet.address, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId,
      };
      Object.assign(chain, {
        readKnowledgeAssetVersionSnapshot: async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: 1n,
          latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 1 }),
        getMerkleRootCount: async () => 1n, getLatestMerkleRoot: async () => merkleRoot, getLatestMerkleRootAuthor: async () => wallet.address,
        getKAContextGraphId: async () => 5n, isContextGraphActiveOnChain: async () => true, getContextGraphAccessPolicy: async () => 0,
      });
      return answer({ status: 'confirmed', publish: { ...receipt, blockTimestamp: 0 }, canonicalReceipt: receipt });
    },
  };
}

describe("a seller's renewal whose transaction is open", () => {
  async function renewalTimedOut() {
    const seller = await startSeller();
    const { agent, chain } = seller;
    Object.assign(agent, { getContextGraphOnChainId: async () => '5', eventBus: new TypedEventBus(),
      namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(), invalidateListContextGraphsCache: () => undefined });
    await seller.publish(offer(1));
    Object.assign(chain, { signNext: TX, failNext: createRpcTimeoutError('timed out waiting for a receipt', { txHash: TX }) });
    await expect(seller.publish(offer(2))).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: TX });
    const answer = (resolution: PublishTransactionResolution) => vi.spyOn(chain, 'resolvePublishTransaction').mockResolvedValue(resolution);
    const { swmCurrentAssertion: root, kaNumber } = await agent.assertion.history(GRAPH, NAME);
    return { seller, answer, root, kaId: (BigInt(wallet.address) << 96n) | BigInt(kaNumber),
      shared: async () => (await agent.assertion.history(GRAPH, NAME)).swmCurrentAssertion === root };
  }

  it('keeps its content while the transaction is open, and is recorded before the next renewal', async () => {
    const { seller, answer, root, kaId, shared } = await renewalTimedOut();
    answer({ status: 'pending-mempool' });
    await expect(seller.publish(offer(3))).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: TX });
    expect(await shared()).toBe(true);
    expect(seller.chain.updates).toBe(0);

    const merkleRoot = ethers.getBytes(`0x${root}`);
    answer({ status: 'unrecognized' });
    Object.assign(seller.chain, {
      resolveCanonicalFinalizationReceipt: async () => ({ status: 'confirmed', receipt: { txHash: TX, blockNumber: 2, txIndex: 0, merkleRoot,
        blockHash: `0x${'cd'.repeat(32)}`, publisherAddress: wallet.address, authorAddress: wallet.address, batchId: kaId, kaId,
        startKAId: kaId, endKAId: kaId, assertionVersion: 2n } }),
      readKnowledgeAssetVersionSnapshot: async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: 2n,
        latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 2 }),
      getMerkleRootCount: async () => 2n, getLatestMerkleRoot: async () => merkleRoot, getLatestMerkleRootAuthor: async () => wallet.address,
      getKAContextGraphId: async () => 5n, isContextGraphActiveOnChain: async () => true, getContextGraphAccessPolicy: async () => 0,
    });
    // The open renewal is the second version, so this one is the third.
    expect(await seller.publish(offer(4))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(4)));
    expect(await seller.version()).toEqual(['3']);
    expect(seller.chain.updates).toBe(1);
    await seller.store.close();
  });

  it('is replaced and sent anew when the transaction failed', async () => {
    const { seller, answer } = await renewalTimedOut();
    answer({ status: 'reverted' });
    await seller.publish(offer(3));
    expect(await seller.published()).toEqual(seller.terms(offer(3)));
    expect(await seller.version()).toEqual(['2']);
    await seller.store.close();
  });
});

describe("a seller's first offer whose transaction is open", () => {
  it('keeps its content while the transaction is open, and is renewed as an update once it is mined', async () => {
    const { seller, send, kaId, answer, shared, mined } = await firstOfferTimedOut();
    answer({ status: 'pending-mempool' });
    await expect(seller.publish(offer(2))).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: TX });
    expect(await shared()).toBe(true);

    vi.spyOn(seller.chain, 'resolvePublishTransaction').mockRejectedValue(new Error('no endpoint answers'));
    await expect(seller.publish(offer(3))).rejects.toThrow('no endpoint answers');
    expect(await shared()).toBe(true);

    const asked = mined();
    expect(await seller.publish(offer(4))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(4)));
    asked.mockClear();
    // From here on nothing is open, so the chain is not asked about it again.
    expect(await seller.publish(offer(5))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(5)));
    expect(asked).not.toHaveBeenCalled();
    expect(await seller.version()).toEqual(['3']);
    expect(seller.chain.updates).toBe(2);
    expect(send).toHaveBeenCalledOnce();
    await seller.store.close();
  });

  it('is renewed with one update each time, also when its published copy came back from a peer', async () => {
    const { seller, answer, mined } = await firstOfferTimedOut();
    mined();
    const ual = (await seller.agent.assertion.history(GRAPH, NAME)).reservedUal;
    expect(await seller.agent.settleOpenPublish(ual)).toBe(true);
    // Sync takes over no access rows from a peer.
    for (const predicate of GRAPH_KNOWLEDGE_ASSET_LOCAL_CONTROL_PREDICATES) {
      await seller.store.deleteByPattern({ graph: META, subject: ual, predicate });
    }
    answer({ status: 'not-found' });
    for (const version of [2, 3]) {
      await seller.publish(offer(version));
      expect(await seller.published()).toEqual(seller.terms(offer(version)));
      expect(await seller.version()).toEqual([String(version)]);
    }
    expect(seller.chain.updates).toBe(2);
    await seller.store.close();
  });

  it('is replaced and sent anew when the transaction failed', async () => {
    const { seller, send, answer, shared } = await firstOfferTimedOut();
    answer({ status: 'reverted' });
    await expect(seller.publish(offer(2))).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await shared()).toBe(false);
    await seller.store.close();
  });

  it('asks the chain about no transaction when none is open', async () => {
    const seller = await startSeller();
    const asked = vi.spyOn(seller.chain, 'resolvePublishTransaction');
    for (const version of [1, 2, 3]) await seller.publish(offer(version));
    expect(asked).not.toHaveBeenCalled();
    await seller.store.close();
  });
});
