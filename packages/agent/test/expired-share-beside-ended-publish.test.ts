// SPDX-License-Identifier: Apache-2.0
/**
 * The clean-up of shared memory does not keep an expired share for a transaction that is over and only waits to be
 * forgotten. What this node cannot tell yet, or cannot read, keeps the share, and only that of the same asset.
 */
import type { PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { hasOnlyEndedPublishes, hasOpenPublish, settleBeforeReplacing, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { MINUTE, RECORDS, contextGraphId, latePublishFixture, replacedBy, txHash, wallet } from './_helpers/late-publish.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';
import { timerTurn } from './_helpers/timer-turn.js';

describe('an expired share beside a transaction that is over', () => {
  const late = latePublishFixture();
  const { later, records, timedOutPublish, expectRecorded, failCatalogUpdateOnce } = late;
  let { store, chain } = late;
  beforeEach(() => { ({ store, chain } = late); });

  const isShared = (kaUal: string) => store.hasGraph(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 1)));
  /** Old ones have their turn only every tenth time. */
  const settleAll = async (agent: DKGAgent) => { for (let turn = 0; turn < 10; turn++) await settleUnconfirmedPublishes(agent); };
  const keep = (kaUal: string, kind?: string, record = 'e30') => {
    const subject = `${RECORDS}:${replacedBy}`;
    return store.insert([{ graph: RECORDS, subject, predicate: `${RECORDS}:ual`, object: `"${kaUal}"` },
      ...kind ? [{ graph: RECORDS, subject, predicate: `${RECORDS}:${kind}`, object: `"${record}"` }] : []]);
  };

  /** The share has expired. The transaction failed, or no node has known it for a week, and the look at the asset that has to come first has not succeeded. */
  async function ended(status: 'reverted' | 'not-found' = 'reverted') {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    later(31 * 24 * 60 * MINUTE);
    chain.answers.set(txHash, { status });
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue(false);
    await timerTurn(node.agent);
    expect(await records()).toHaveLength(1);
    expect(await hasOnlyEndedPublishes(node.agent, sealed.kaUal)).toBe(true);
    return { ...node, sealed, look };
  }

  it.each([['in a form that this version does not know', 'later-record'], ['without its content', undefined]])(
    'stays while another transaction of the asset is kept %s', async (_what, kind) => {
      const { agent, sealed } = await ended();
      await keep(sealed.kaUal, kind);
      expect(await agent.cleanupExpiredSharedMemory()).toBe(0);
      expect(await isShared(sealed.kaUal)).toBe(true);

      await store.deleteByPattern({ graph: RECORDS, subject: `${RECORDS}:${replacedBy}` });
      expect(await agent.cleanupExpiredSharedMemory()).toBe(1);
      expect(await isShared(sealed.kaUal)).toBe(false);
    });

  it('goes also while what is kept of another asset cannot be read, and the log names that one once in a round', async () => {
    const { agent, sealed } = await ended();
    const other = sealed.kaUal.replace(/\d+$/, '999');
    await keep(other, 'record', 'e3');
    const warn = vi.mocked(agent['log'].warn);
    warn.mockClear();
    expect(await agent.cleanupExpiredSharedMemory()).toBe(1);
    expect(await isShared(sealed.kaUal)).toBe(false);
    expect(warn.mock.calls.map(([, message]) => message)).toEqual([
      expect.stringMatching(new RegExp(`^SWM cleanup keeps the expired shares of 1 asset\\(s\\) whose publish transactions cannot be read, first of ${other}: `))]);
  });

  it('stays when what is kept of its own asset cannot be read', async () => {
    const { agent, sealed } = await ended();
    await keep(sealed.kaUal, 'record', 'e3');
    expect(await agent.cleanupExpiredSharedMemory()).toBe(0);
    expect(await isShared(sealed.kaUal)).toBe(true);
  });

  it('stays while the chain is asked about the transaction again, and after that when it is pending', async () => {
    const { agent, sealed } = await ended('not-found');
    let answer!: (resolution: PublishTransactionResolution) => void;
    const asked = vi.spyOn(chain, 'resolvePublishTransaction').mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const replaces = settleBeforeReplacing(agent, sealed.kaUal);
    replaces.catch(() => {}); // Looked at below.
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    expect(await agent.cleanupExpiredSharedMemory()).toBe(0);
    answer({ status: 'pending-mempool' });
    await expect(replaces).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });
    expect(await agent.cleanupExpiredSharedMemory()).toBe(0);
    expect(await isShared(sealed.kaUal)).toBe(true);

    chain.answers.set(txHash, { status: 'reverted' });
    await settleAll(agent);
    expect(await agent.cleanupExpiredSharedMemory()).toBe(1);
  });

  it.each(['ends only then', 'has failed'])(
    'counts as open once it is mined and only its catalog update fails, and the update is made later, when the look from before %s', async (before) => {
      const { sealed, look, ...node } = await ended('not-found');
      const { promise: looked, resolve: end } = Promise.withResolvers<boolean>();
      if (before === 'ends only then') {
        look.mockImplementationOnce(() => looked);
        await settleAll(node.agent);
      }
      chain.confirm(sealed);
      failCatalogUpdateOnce(node);
      const finalized = vi.mocked(node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish);
      for (let turn = 0; turn < 10 && finalized.mock.calls.length === 0; turn++) await settleUnconfirmedPublishes(node.agent);
      expect(finalized).toHaveBeenCalledOnce();
      const isOpen = await hasOpenPublish(node.agent, sealed.kaUal);
      end(true); // Before anything can fail here: the end of the test waits for it.
      expect(isOpen).toBe(true);
      await node.agent['workLifetime'].drain();
      expect(await records()).toHaveLength(1);

      look.mockRestore();
      await settleAll(node.agent);
      expect(finalized).toHaveBeenCalledTimes(2);
      await expectRecorded(node, sealed);
    });

  /** The chain has the transaction, and its receipt cannot be read once. */
  function minedWithoutReceipt() {
    const { publish } = chain.answers.get(txHash) as Extract<PublishTransactionResolution, { status: 'confirmed' }>;
    chain.answers.set(txHash, { status: 'confirmed', publish });
    return vi.spyOn(chain, 'resolveCanonicalFinalizationReceipt').mockRejectedValueOnce(new Error('the endpoint does not answer'));
  }

  it('counts as open once it is mined and its receipt cannot be read', async () => {
    const { agent, sealed } = await ended('not-found');
    chain.confirm(sealed);
    const read = minedWithoutReceipt();
    await expect(settleBeforeReplacing(agent, sealed.kaUal)).rejects.toThrow('the endpoint does not answer');
    expect(read).toHaveBeenCalledOnce();
    expect(await hasOpenPublish(agent, sealed.kaUal)).toBe(true);
    expect(await agent.cleanupExpiredSharedMemory()).toBe(0);
    expect(await isShared(sealed.kaUal)).toBe(true);
  });

  it('is over as before when a newer version has replaced it and its receipt cannot be read', async () => {
    const { agent, sealed } = await ended('not-found');
    chain.confirm(sealed);
    const merkleRoot = await storeKnowledgeAssetThroughSync({ store, contextGraphId, scope: createGraphKnowledgeAssetScope(sealed.kaUal, 2),
      triples: [{ subject: 'urn:asset', predicate: 'urn:label', object: '"of another node"', graph: '' }] });
    chain.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: 2n,
      latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 9 });
    await settleAll(agent);
    expect(await hasOnlyEndedPublishes(agent, sealed.kaUal)).toBe(true);
    const read = minedWithoutReceipt();
    await expect(settleBeforeReplacing(agent, sealed.kaUal)).rejects.toThrow('the endpoint does not answer');
    expect(read).toHaveBeenCalledOnce();
    expect(await hasOnlyEndedPublishes(agent, sealed.kaUal)).toBe(true);
  });
});
