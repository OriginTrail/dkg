// SPDX-License-Identifier: Apache-2.0

/** The right to update an asset follows its owner on the chain, while its UAL keeps the address of its first author. */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, NoChainAdapter, type ChainAdapter, type TxResult, type V10UpdateKAParams } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope,
  generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/index.js';
import { buildUpdateSeal, mockSealCtx } from './_helpers/seal.js';
import { allRows } from './_helpers/published-asset.js';

const FORMER = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const NEXT = new ethers.Wallet(`0x${'43'.repeat(32)}`);
const STRANGER = new ethers.Wallet(`0x${'44'.repeat(32)}`);
const CG = 'new-owner';
const UAL = `did:dkg:mock:31337/${FORMER.address.toLowerCase()}/7`;
const KA_ID = (BigInt(FORMER.address) << 96n) | 7n;
const VM = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(UAL, 1));
const content = (value: string) => [{ subject: 'urn:test:entity', predicate: 'urn:test:value', object: `"${value}"`, graph: '' }];
const envelope = { contextGraphId: CG, contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, publicTripleCount: 1, privateTripleCount: 0 };

class OwnedAssetChain extends MockChainAdapter {
  readonly submitted: V10UpdateKAParams[] = [];
  constructor(readonly owner: () => string) { super('mock:31337', FORMER.address); }
  override async getKnowledgeAssetOwner(): Promise<string> { return this.owner(); }
  override async updateKnowledgeCollectionV10(params: V10UpdateKAParams): Promise<TxResult> {
    this.submitted.push(params);
    return { success: true, hash: `0x${'ab'.repeat(32)}`, blockNumber: 2, txIndex: 0, publisherAddress: STRANGER.address };
  }
}

/** The first version by FORMER, then a chain that answers `owner` when asked who owns the asset. */
async function published(owner: () => string) {
  const store = new OxigraphStore();
  const publisher = new DKGPublisher({
    store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(), publisherAddress: FORMER.address,
  });
  await publisher.publish({ ...envelope, quads: content('one'), publisherPeerId: 'peer', assertionVersion: 1 });
  const chain = new OwnedAssetChain(owner);
  const useChain = (next: ChainAdapter) => { (publisher as unknown as { chain: ChainAdapter }).chain = next; };
  useChain(chain);
  const update = async (author: ethers.Wallet, more: object = {}) => publisher.update(KA_ID, {
    ...envelope, quads: content('two'), assertionVersion: 2, ...more,
    precomputedUpdateAttestation: await buildUpdateSeal({ kaId: KA_ID, quads: content('two'), author, ctx: mockSealCtx() }),
  });
  const values = async (graph: string, subject: string, predicate: string) =>
    (await allRows(store)).filter(row => row.graph === graph && row.subject === subject && row.predicate.endsWith(predicate)).map(row => row.object);
  return {
    store, publisher, chain, useChain, update,
    held: () => values(VM, 'urn:test:entity', 'value'),
    author: () => values(contextGraphMetaUri(CG), UAL, 'wasAttributedTo'),
  };
}

const did = (wallet: ethers.Wallet) => `did:dkg:agent:${wallet.address.toLowerCase()}`;

describe('an update after the asset changed its owner', () => {
  it('goes to the chain with the new owner as its author, under the same UAL, and is stored as theirs', async () => {
    const asset = await published(() => NEXT.address);
    expect(await asset.held()).toEqual(['"one"']);

    const result = await asset.update(NEXT);

    expect(result).toMatchObject({ status: 'confirmed', ual: UAL, kaId: KA_ID });
    expect(asset.chain.submitted.map(({ kaId, authorAddress }) => ({ kaId, authorAddress })))
      .toEqual([{ kaId: KA_ID, authorAddress: NEXT.address }]);
    expect(await asset.held()).toEqual(['"two"']);
    expect(await asset.author()).toEqual([did(NEXT)]);
  });

  it('is stored as the first author\'s while they still own the asset', async () => {
    const asset = await published(() => FORMER.address);
    await expect(asset.update(FORMER)).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.author()).toEqual([did(FORMER)]);
  });

  it.each([['the former owner', FORMER], ['somebody else', STRANGER]])('is refused for %s, before anything is sent or stored', async (_who, author) => {
    const asset = await published(() => NEXT.address);
    const before = await allRows(asset.store);
    // The owner check comes before the content is prepared for a curated graph.
    const toMembers = vi.fn(async () => new Uint8Array());

    await expect(asset.update(author, { encryptInlinePayload: toMembers, encryptInlineChunked: toMembers }))
      .rejects.toMatchObject({ code: 'KA_UPDATE_AUTHOR_NOT_OWNER', currentOwner: NEXT.address, authorAddress: author.address });

    expect(toMembers).not.toHaveBeenCalled();
    expect(asset.chain.submitted).toEqual([]);
    expect(await allRows(asset.store)).toEqual(before);
  });

  it('is not sent while the chain does not say who owns the asset', async () => {
    const asset = await published(() => { throw new Error('the endpoint does not answer'); });
    const before = await allRows(asset.store);
    await expect(asset.update(NEXT)).rejects.toThrow('the endpoint does not answer');
    expect(asset.chain.submitted).toEqual([]);
    expect(await allRows(asset.store)).toEqual(before);
  });

  it('stays with the author in the UAL on a node without a chain, which can\'t ask for the owner', async () => {
    const asset = await published(() => NEXT.address);
    asset.useChain(new NoChainAdapter());
    await expect(asset.update(NEXT)).rejects.toThrow(/does not match the UAL author/);
    expect(await asset.held()).toEqual(['"one"']);
    await expect(asset.update(FORMER)).resolves.toMatchObject({ status: 'tentative' });
    expect(await asset.held()).toEqual(['"two"']);
  });
});

it('a first publish stays bound to the author in its UAL, whoever the chain names', async () => {
  const { publisher, store } = await published(() => NEXT.address);
  const before = await allRows(store);
  await expect(publisher.publish({
    ...envelope, quads: content('two'), publisherPeerId: 'peer', assertionVersion: 1,
    precomputedAttestation: {
      expectedMerkleRoot: new Uint8Array(32), authorAddress: NEXT.address,
      signature: { r: new Uint8Array(32), vs: new Uint8Array(32) }, schemeVersion: 1, reservedKaId: KA_ID,
    },
  })).rejects.toThrow(/does not match the UAL author/);
  expect(await allRows(store)).toEqual(before);
});
