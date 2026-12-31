// SPDX-License-Identifier: Apache-2.0

/** The right to update an asset follows its owner on the chain, while its UAL keeps the address of its first author. */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, NoChainAdapter, type ChainAdapter, type TxResult, type V10UpdateKAParams } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope,
  generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, PrivateContentStore } from '@origintrail-official/dkg-storage';
import {
  DKGPublisher, assertValidPrecomputedUpdateAttestation, computeFlatKCRootV10, computePrivateRootV10,
  overlayLocallyTrustedKnowledgeAssetControls,
} from '../src/index.js';
import { PrivateContentAccessRecords } from '../src/private-content-access.js';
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
  /** Who signed a version, for the tests in which the chain can say it. */
  versionAuthor: (version: bigint) => string = () => { throw new Error('no answer'); };
  async getKnowledgeAssetVersionAuthor(_kaId: bigint, version: bigint): Promise<string> { return this.versionAuthor(version); }
  override async getKnowledgeAssetOwner(): Promise<string> { return this.owner(); }
  /** Set when an early look found the receipt. */
  receipt: Pick<TxResult, 'receiptFoundEarlyAtMs'> = {};
  override async updateKnowledgeCollectionV10(params: V10UpdateKAParams): Promise<TxResult> {
    this.submitted.push(params);
    return { success: true, hash: `0x${'ab'.repeat(32)}`, blockNumber: 2, txIndex: 0, publisherAddress: STRANGER.address, ...this.receipt };
  }
}

/** The first version by FORMER, then a chain that answers `owner` when asked who owns the asset. */
async function published(owner: () => string, settings: object = {}) {
  const store = new OxigraphStore();
  const publisher = new DKGPublisher({
    store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(), publisherAddress: FORMER.address,
  });
  await publisher.publish({ ...envelope, quads: content('one'), publisherPeerId: 'peer', assertionVersion: 1, ...settings });
  const chain = new OwnedAssetChain(owner);
  const useChain = (next: ChainAdapter) => { (publisher as unknown as { chain: ChainAdapter }).chain = next; };
  useChain(chain);
  const update = async (author: ethers.Wallet, more: { privateQuads?: ReturnType<typeof content>; [option: string]: unknown } = {}) => publisher.update(KA_ID, {
    ...envelope, quads: content('two'), assertionVersion: 2, ...more,
    precomputedUpdateAttestation: await buildUpdateSeal({ kaId: KA_ID, quads: content('two'), privateQuads: more.privateQuads, author, ctx: mockSealCtx() }),
  });
  const values = async (graph: string, subject: string, predicate: string) =>
    (await allRows(store)).filter(row => row.graph === graph && row.subject === subject && row.predicate.endsWith(predicate)).map(row => row.object);
  return {
    store, publisher, chain, useChain, update,
    held: () => values(VM, 'urn:test:entity', 'value'),
    author: () => values(contextGraphMetaUri(CG), UAL, 'wasAttributedTo'),
    settings: async () => {
      const [policy, peer, allowed] = await Promise.all(['accessPolicy', 'publisherPeerId', 'allowedPeer']
        .map(name => values(contextGraphMetaUri(CG), UAL, name)));
      return { policy, peer, allowed };
    },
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

  it('says when an early look found the receipt, for whoever tells other nodes about it', async () => {
    const asset = await published(() => NEXT.address);
    asset.chain.receipt = { receiptFoundEarlyAtMs: 1_234 };
    expect((await asset.update(NEXT)).onChainResult?.receiptFoundEarlyAtMs).toBe(1_234);
    asset.chain.receipt = {};
    expect((await asset.update(NEXT, { assertionVersion: 3 })).onChainResult).not.toHaveProperty('receiptFoundEarlyAtMs');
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

describe('the settings of an asset after an update', () => {
  const first = { accessPolicy: 'allowList', allowedPeers: ['reader'] };
  const secret = content('secret');
  const withPrivatePart = { privateQuads: secret, privateTripleCount: 1, privateMerkleRoot: computePrivateRootV10(secret) };

  it.each([
    ['ownerOnly for a version with a private part', withPrivatePart, { policy: ['"ownerOnly"'], allowed: [] }],
    ['public for a version without one', {}, { policy: ['"public"'], allowed: [] }],
    ['what the new owner names', { accessPolicy: 'allowList', allowedPeers: ['other reader'] }, { policy: ['"allowList"'], allowed: ['"other reader"'] }],
  ])('start with the new owner: %s', async (_what, more, expected) => {
    const asset = await published(() => NEXT.address, first);
    expect(await asset.settings()).toEqual({ policy: ['"allowList"'], peer: ['"peer"'], allowed: ['"reader"'] });
    await expect(asset.update(NEXT, { publisherPeerId: 'next peer', ...more })).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.settings()).toEqual({ ...expected, peer: ['"next peer"'] });
  });

  it('start with the new owner also when this node keeps its own record of the version before', async () => {
    const asset = await published(() => NEXT.address, { ...first, ...withPrivatePart });
    const records = new PrivateContentAccessRecords(asset.store, new PrivateContentStore(asset.store, new GraphManager(asset.store)));
    const recorded = (version: number) => records.read({ contextGraphId: CG, scope: createGraphKnowledgeAssetScope(UAL, version) });
    expect(await recorded(1)).toEqual({ accessPolicy: 'allowList', publisherPeerId: 'peer', allowedPeers: ['reader'] });
    await expect(asset.update(NEXT, { publisherPeerId: 'next peer', ...withPrivatePart })).resolves.toMatchObject({ status: 'confirmed' });
    expect(await recorded(2)).toEqual({ accessPolicy: 'ownerOnly', publisherPeerId: 'next peer', allowedPeers: [] });
    expect(await asset.settings()).toEqual({ policy: ['"ownerOnly"'], peer: ['"next peer"'], allowed: [] });
  });

  it('are not completed from the former owner\'s when the new owner names only a part of them', async () => {
    const asset = await published(() => NEXT.address, first);
    const before = await allRows(asset.store);
    await expect(asset.update(NEXT, { publisherPeerId: 'next peer', accessPolicy: 'allowList' })).rejects.toThrow(/requires non-empty "allowedPeers"/);
    await expect(asset.update(NEXT, withPrivatePart)).rejects.toThrow(/requires a non-empty "publisherPeerId"/);
    expect(asset.chain.submitted).toEqual([]);
    expect(await allRows(asset.store)).toEqual(before);
  });

  it.each([['with', withPrivatePart], ['without', {}]])('stay as they are when the owner is the same, for a version %s a private part', async (_which, more) => {
    const asset = await published(() => FORMER.address, first);
    await expect(asset.update(FORMER, more)).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.settings()).toEqual({ policy: ['"allowList"'], peer: ['"peer"'], allowed: ['"reader"'] });
  });

  it('stay with the new owner at their next update, and end when the asset goes on to somebody else', async () => {
    let owner = NEXT;
    const asset = await published(() => owner.address, first);
    await asset.update(NEXT, { publisherPeerId: 'next peer', accessPolicy: 'allowList', allowedPeers: ['other reader'] });
    expect(await asset.author()).toEqual([did(NEXT)]);

    await expect(asset.update(NEXT, { assertionVersion: 3 })).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.settings()).toEqual({ policy: ['"allowList"'], peer: ['"next peer"'], allowed: ['"other reader"'] });

    owner = STRANGER;
    await expect(asset.update(STRANGER, { assertionVersion: 4, publisherPeerId: 'third peer' })).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.settings()).toEqual({ policy: ['"public"'], peer: ['"third peer"'], allowed: [] });
  });

  it.each([['a new owner', NEXT, { policy: ['"public"'], peer: ['"next peer"'], allowed: [] }],
    ['the author in the UAL', FORMER, { policy: ['"allowList"'], peer: ['"next peer"'], allowed: ['"reader"'] }],
  ])('go by the UAL when the record names no author, for %s', async (_who, signer, expected) => {
    const asset = await published(() => signer.address, first);
    await asset.store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: UAL, predicate: 'http://www.w3.org/ns/prov#wasAttributedTo' });
    await expect(asset.update(signer, { publisherPeerId: 'next peer' })).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.settings()).toEqual(expected);
  });

  const anew = { policy: ['"public"'], peer: ['"third peer"'], allowed: [] };
  const kept = { policy: ['"allowList"'], peer: ['"third peer"'], allowed: ['"other reader"'] };
  it.each([
    ['stay with the later owner who signed it', NEXT, () => NEXT.address, kept],
    ['start anew for the first owner, who got the asset back', FORMER, () => NEXT.address, anew],
    ['start anew for a third owner', STRANGER, () => NEXT.address, anew],
    ['start anew when the chain names nobody for it', NEXT, () => ethers.ZeroAddress, anew],
  ])('of a second version whose record lost its author: %s', async (_what, signer, versionAuthor, expected) => {
    let owner = NEXT;
    const asset = await published(() => owner.address, first);
    await asset.update(NEXT, { publisherPeerId: 'next peer', accessPolicy: 'allowList', allowedPeers: ['other reader'] });
    await asset.store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: UAL, predicate: 'http://www.w3.org/ns/prov#wasAttributedTo' });
    owner = signer;
    const asked = vi.fn<(version: bigint) => string>(versionAuthor);
    asset.chain.versionAuthor = asked;

    await expect(asset.update(signer, { assertionVersion: 3, publisherPeerId: 'third peer' })).resolves.toMatchObject({ status: 'confirmed' });

    expect(asked.mock.calls).toEqual([[2n]]);
    expect(await asset.settings()).toEqual(expected);
    expect(await asset.author()).toEqual([did(signer)]);
  });

  /** NEXT's second version comes once more through sync: the record names no author, and its settings are the node's own. */
  const replaySecondVersion = async ({ store }: Awaited<ReturnType<typeof published>>) => {
    const meta = contextGraphMetaUri(CG);
    const own = (await allRows(store)).filter(row => row.graph === meta && row.subject === UAL);
    const dropped = ['wasAttributedTo', 'assertionVersion', 'merkleRoot', 'accessPolicy', 'allowedPeer', 'publisherPeerId'];
    const root = ethers.hexlify(computeFlatKCRootV10(content('two'), [])).slice(2);
    const incoming = [
      ...own.filter(row => !dropped.some(name => row.predicate.endsWith(name))),
      { subject: UAL, predicate: 'http://dkg.io/ontology/assertionVersion', object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: meta },
      { subject: UAL, predicate: 'http://dkg.io/ontology/merkleRoot', object: `"${root}"`, graph: meta },
    ];
    const record = await overlayLocallyTrustedKnowledgeAssetControls(store, meta, UAL, incoming);
    await store.deleteByPattern({ graph: meta, subject: UAL });
    await store.insert(record);
  };

  it('start anew for a later owner when the replayed record has the settings of the first version', async () => {
    const asset = await published(() => NEXT.address, first);
    await replaySecondVersion(asset);
    expect(await asset.settings()).toEqual({ policy: ['"allowList"'], peer: ['"peer"'], allowed: ['"reader"'] });
    expect(await asset.author()).toEqual([]);
    asset.chain.versionAuthor = () => NEXT.address;

    await expect(asset.update(NEXT, { assertionVersion: 3, publisherPeerId: 'third peer' })).resolves.toMatchObject({ status: 'confirmed' });

    expect(await asset.settings()).toEqual(anew);
  });

  const unavailable = Object.assign(new Error('no endpoint answers'), { code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE' });
  it.each([
    ['fails without a reason', () => { throw new Error('no answer'); }, 'RPC_ENDPOINTS_EXHAUSTED'],
    ['can\'t be reached', () => { throw unavailable; }, 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE'],
  ])('are not guessed when the chain %s: the update is refused for now, with nothing sent or stored', async (_what, versionAuthor, code) => {
    const asset = await published(() => NEXT.address, first);
    await asset.update(NEXT, { publisherPeerId: 'next peer' });
    await asset.store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: UAL, predicate: 'http://www.w3.org/ns/prov#wasAttributedTo' });
    asset.chain.versionAuthor = versionAuthor;
    const before = await allRows(asset.store);

    await expect(asset.update(NEXT, { assertionVersion: 3 })).rejects.toMatchObject({ code });

    expect(asset.chain.submitted).toHaveLength(1);
    expect(await allRows(asset.store)).toEqual(before);
  });

  it('go by the UAL for a second version too when the chain adapter has no way to ask', async () => {
    const asset = await published(() => NEXT.address, first);
    await asset.update(NEXT, { publisherPeerId: 'next peer', accessPolicy: 'allowList', allowedPeers: ['other reader'] });
    await asset.store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: UAL, predicate: 'http://www.w3.org/ns/prov#wasAttributedTo' });
    Object.assign(asset.chain, { getKnowledgeAssetVersionAuthor: undefined });
    await expect(asset.update(NEXT, { assertionVersion: 3, publisherPeerId: 'third peer' })).resolves.toMatchObject({ status: 'confirmed' });
    expect(await asset.settings()).toEqual(anew);
  });
});

describe('an update of an asset that does not exist', () => {
  const missing = () => { throw Object.assign(new Error('execution reverted'), { revert: { name: 'ERC721NonexistentToken' } }); };

  it('is told apart from an owner that could not be read', async () => {
    const chain = new OwnedAssetChain(missing);
    const seal = await buildUpdateSeal({ kaId: KA_ID, quads: content('two'), author: NEXT, ctx: mockSealCtx() });
    const check = () => assertValidPrecomputedUpdateAttestation(chain, KA_ID, seal.expectedNewMerkleRoot, seal);
    await expect(check()).rejects.toMatchObject({ code: 'KA_UPDATE_ASSET_NOT_FOUND' });
    chain.getKnowledgeAssetOwner = async () => { throw new Error('the endpoint does not answer'); };
    await expect(check()).rejects.not.toHaveProperty('code');
  });

  it('still ends as a failed update at the publisher, with nothing sent or stored', async () => {
    const asset = await published(missing);
    const before = await allRows(asset.store);
    await expect(asset.update(NEXT)).resolves.toMatchObject({ status: 'failed' });
    expect(asset.chain.submitted).toEqual([]);
    expect(await allRows(asset.store)).toEqual(before);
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
