// SPDX-License-Identifier: Apache-2.0

/**
 * This node's own publish and the periodic look at the chain both record a published asset. Whichever writes
 * first, and whichever ends last, the asset has one record and can be queried. Real publisher, finalization
 * handler and query engine on one in-memory store; only the chain is a stand-in.
 */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { MockChainAdapter, type PublisherPublishPlanRequest } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, createGraphKnowledgeAssetScope, createOperationContext, generateEd25519Keypair,
  type FinalizationMessageMsg,
} from '@origintrail-official/dkg-core';
import { DKGPublisher } from '@origintrail-official/dkg-publisher';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { mockChainStubACKProvider } from '../../publisher/test/_helpers/acks.js';
import { buildSeal, mockSealCtx } from '../../publisher/test/_helpers/seal.js';
import { createGraphFinalizationFixture } from './_helpers/graph-finalization-fixture.js';
import { stageKnowledgeAssetInSharedMemory } from './_helpers/staged-knowledge-asset.js';

const CG = '1';
const META = `did:dkg:context-graph:${CG}/_meta`;
const OWN_PEER = '12D3KooWOwn';
const WALLET = new ethers.Wallet(`0x${'59'.repeat(32)}`);
const PUBLIC = [
  { subject: 'urn:asset:one', predicate: 'urn:predicate:value', object: '"one"', graph: '' },
  { subject: 'urn:asset:two', predicate: 'urn:predicate:value', object: '"two"', graph: '' },
];

/** The mock chain, able to seal and publish for one wallet, with a step between the mint and the publisher's own write. */
class PublishingChain extends MockChainAdapter {
  afterMint: () => Promise<void> = async () => {};

  constructor() {
    super('mock:31337', WALLET.address);
    this.seedIdentity(WALLET.address, 1n);
    this.minimumRequiredSignatures = 1;
  }

  override async signMessage(hash: Uint8Array) {
    const signature = ethers.Signature.from(await WALLET.signMessage(hash));
    return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
  }

  override async createKnowledgeAssets(...args: Parameters<MockChainAdapter['createKnowledgeAssets']>) {
    // The mock's own hash is too long for the metadata of a confirmed copy.
    const minted = { ...await super.createKnowledgeAssets(...args), txHash: `0x${'ab'.repeat(32)}` };
    await this.afterMint();
    return minted;
  }

  async resolvePublisherPublishPlan(request: PublisherPublishPlanRequest) {
    return {
      publisherAddress: WALLET.address,
      publishEpochs: request.explicitPublishEpochs ?? request.defaultPublishEpochs,
      tokenAmount: request.effectiveByteSize,
    };
  }
}

/** One asset that this node has shared, ready to be published and to be seen by the periodic look. */
async function sharedAsset() {
  const { store, makePublicReconcileHandler } = createGraphFinalizationFixture();
  await store.insert([{
    subject: `did:dkg:context-graph:${CG}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'https://dkg.network/ontology#ContextGraph', graph: META,
  }]);
  const seal = await buildSeal({
    quads: PUBLIC, author: WALLET, contextGraphId: CG, ctx: mockSealCtx(),
  }) as NonNullable<Parameters<DKGPublisher['publish']>[0]['precomputedAttestation']> & { reservedKaId: bigint };
  const kaId = seal.reservedKaId;
  const scope = createGraphKnowledgeAssetScope(
    `did:dkg:mock:31337/${WALLET.address.toLowerCase()}/${kaId & ((1n << 96n) - 1n)}`, 1,
  );
  await stageKnowledgeAssetInSharedMemory({
    store, contextGraphId: CG, scope, triples: PUBLIC, shareOperationId: 'own-share', publisherPeerId: OWN_PEER, accessPolicy: 'public',
  });
  const chain = new PublishingChain();
  const publisher = new DKGPublisher({
    store, chain, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(), publisherNodeIdentityId: 1n,
  });

  /** One periodic look at the chain, which now names the published root. `beforeAnswer` holds the chain's answer back. */
  const look = (beforeAnswer: () => Promise<void> = async () => {}) => makePublicReconcileHandler(
    { kcMerkleRoot: seal.expectedMerkleRoot } as FinalizationMessageMsg,
    {
      getLatestMerkleRootAuthor: async () => WALLET.address,
      getMerkleRootCount: async () => { await beforeAnswer(); return 1n; },
    },
  ).handleChainReconciledKC({
    contextGraphId: CG, onChainCgId: CG, ual: scope.ual, merkleRoot: seal.expectedMerkleRoot, publisherAddress: WALLET.address,
    kaId, batchId: kaId, versionBlock: 500, authorAddress: WALLET.address,
  }, createOperationContext('system'));

  return {
    chain, look,
    publish: async () => {
      const published = await publisher.publish({
        contextGraphId: CG, onChainContextGraphId: CG, publishContextGraphId: CG, quads: PUBLIC,
        publisherPeerId: OWN_PEER, accessPolicy: 'public', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        kaUal: scope.ual, assertionVersion: 1, publicTripleCount: PUBLIC.length, privateTripleCount: 0,
        precomputedAttestation: seal, v10ACKProvider: mockChainStubACKProvider(),
      });
      expect(published.status).toBe('confirmed');
    },
    /** One value per field, and the asset answers with its content. */
    expectOneRecord: async () => {
      const rows = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${scope.ual}> ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected rows');
      const names = rows.bindings.map(row => row['p']!);
      expect(names).toContain('http://dkg.io/ontology/publisherPeerId');
      expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
      const asset = await new DKGQueryEngine(store).resolveKnowledgeAsset(scope.ual);
      expect(asset).toMatchObject({ ual: scope.ual, assertionVersion: '1', contextGraphId: CG });
      expect('quads' in asset ? asset.quads.map(quad => quad.object).sort() : []).toEqual(['"one"', '"two"']);
    },
  };
}

describe('one record for an asset that this node publishes', () => {
  it('when the periodic look records it before the publish does', async () => {
    const f = await sharedAsset();
    f.chain.afterMint = async () => {
      expect(await f.look()).toBe('promoted');
      await f.expectOneRecord();
    };
    await f.publish();
    await f.expectOneRecord();
    await f.look();
    await f.expectOneRecord();
  });

  it('when the publish records it first', async () => {
    const f = await sharedAsset();
    await f.publish();
    await f.expectOneRecord();
    await f.look();
    await f.expectOneRecord();
  });

  it('when a look that began before the publish recorded it ends after it', async () => {
    const f = await sharedAsset();
    let look: Promise<unknown> | undefined;
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    f.chain.afterMint = () => new Promise<void>(asked => {
      look = f.look(async () => { asked(); await held; });
    });
    await f.publish();
    await f.expectOneRecord();
    answer();
    await look;
    await f.expectOneRecord();
  });
});
