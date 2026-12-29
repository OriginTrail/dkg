// SPDX-License-Identifier: Apache-2.0
/** A publish that only the chain's version can record, of an asset that this node has an own record of by now. */
import { assertionLifecycleWriteLockKey } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { whileOwnPublishRuns } from '../src/internal/left-to-own-publish.js';
import { keepTransaction, readRecords, type UnconfirmedPublish } from '../src/late-publish-store.js';
import { contextGraphId, latePublishFixture, name, txHash, wallet } from './_helpers/late-publish.js';
import { timerTurn } from './_helpers/timer-turn.js';

describe('a mined publish that only the version of the chain can record', () => {
  const late = latePublishFixture();
  let { store, chain } = late;
  beforeEach(() => { ({ store, chain } = late); });

  /** The version is here, and the asset's own record does not name it. */
  async function mined() {
    const { sealed, ...node } = await late.sharedAsset({ withPrivatePart: false });
    const record: UnconfirmedPublish = { txHash, signedAtMs: Date.now(), request: { contextGraphId, name, agentAddress: wallet.address,
      kaUal: sealed.kaUal, assertionVersion: '1', sealMerkleRoot: ethers.hexlify(sealed.merkleRoot) as `0x${string}`, isUpdate: false, recordedFromChain: true } };
    await keepTransaction(store, record);
    chain.confirm(sealed);
    return { ...node, sealed, record };
  }

  it.each([true, false])('stays kept until the own record names the version, when the chain does not answer that look (the store takes it back: %s)', async (takes) => {
    const { sealed, record, ...node } = await mined();
    const read = chain.readKnowledgeAssetVersionSnapshot;
    Object.assign(chain, { readKnowledgeAssetVersionSnapshot: async () => { throw new Error('the chain is not reachable'); } });
    const inserts = vi.spyOn(store, 'insert');
    if (!takes) {
      const insert = Object.getPrototypeOf(store).insert.bind(store);
      inserts.mockImplementation(async (quads, options) => {
        if (quads.some(({ graph }) => graph === 'urn:dkg:local:unconfirmed-publishes')) throw new Error('the disk is full');
        return insert(quads, options);
      });
    }
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    expect(await readRecords(store, sealed.kaUal)).toEqual([record]);

    inserts.mockRestore();
    Object.assign(chain, { readKnowledgeAssetVersionSnapshot: read });
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await readRecords(store)).toEqual([]);
  });

  it('stays kept while the own record is left to a publish of this node that runs', async () => {
    const { sealed, ...node } = await mined();
    await whileOwnPublishRuns(node.agent, assertionLifecycleWriteLockKey(contextGraphId, name, wallet.address), async () => {
      await timerTurn(node.agent);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(await readRecords(store)).toHaveLength(1);
    });
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await readRecords(store)).toEqual([]);
  });
});
