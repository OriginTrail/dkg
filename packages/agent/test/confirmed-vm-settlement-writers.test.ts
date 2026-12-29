// SPDX-License-Identifier: Apache-2.0
/**
 * Whoever wrote a healthy confirmed copy, it settles below a workspace head of
 * another version. Each copy here comes from the real writer: a publish of this
 * node, a share it received and then saw finalized, and a sync from a peer.
 */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import { MockChainAdapter, type ChainAdapter, type PublisherPublishPlanRequest } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  TypedEventBus,
  createGraphKnowledgeAssetScope,
  encodeFinalizationMessage,
  encodeWorkspacePublishRequest,
  generateEd25519Keypair,
} from '@origintrail-official/dkg-core';
import {
  DKGPublisher,
  SharedMemoryHandler,
  computeFlatKCRootV10,
  computePrivateRootV10,
  generateSubGraphRegistration,
  replaceLocallyTrustedKnowledgeAssetControlEnvelope,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { mockChainStubACKProvider } from '../../publisher/test/_helpers/acks.js';
import { signedWorkspaceShare } from '../../publisher/test/_helpers/rootless-workspace.js';
import { buildSeal, mockSealCtx } from '../../publisher/test/_helpers/seal.js';
import { resolveConfirmedVmBelowWorkspaceHead } from '../src/confirmed-vm-below-workspace-head.js';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { parseGraphScopedDescriptor } from '../src/sync/durable-integrity.js';
import { readHeldGraphScopedAssets } from '../src/sync/requester/stored-graph-assets.js';
import { knowledgeAssetIdFromUal } from '../src/vm-promotion-audit.js';
import {
  AUTHOR, AUTHOR_WALLET, CG, PUBLISHER, UAL, createGraphFinalizationFixture, legacyFinalizationChain,
} from './_helpers/graph-finalization-fixture.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';

type Access = { accessPolicy: 'public' | 'ownerOnly' | 'allowList'; allowedPeers?: string[] };
type Copy = { store: TripleStore; contextGraphId: string; ual: string; merkleRoot: Uint8Array };

const PEER = '12D3KooWPublisher';
const triple = (subject: string, value: string, predicate = 'urn:predicate:value') => (
  { subject, predicate, object: `"${value}"`, graph: '' }
);
const PUBLIC = [triple('urn:asset:one', 'one'), triple('urn:asset:two', 'two')];

/** The mock chain, able to seal and publish for one wallet. */
class PublishingChain extends MockChainAdapter {
  constructor(private readonly wallet: ethers.Wallet) {
    super('mock:31337', wallet.address);
    this.seedIdentity(wallet.address, 1n);
    this.minimumRequiredSignatures = 1;
  }

  override async signMessage(hash: Uint8Array) {
    const signature = ethers.Signature.from(await this.wallet.signMessage(hash));
    return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
  }

  override async createKnowledgeAssets(...args: Parameters<MockChainAdapter['createKnowledgeAssets']>) {
    // The mock's own hash is too long for the metadata of a confirmed copy.
    return { ...await super.createKnowledgeAssets(...args), txHash: `0x${'ab'.repeat(32)}` };
  }

  async resolvePublisherPublishPlan(request: PublisherPublishPlanRequest) {
    return {
      publisherAddress: this.wallet.address,
      publishEpochs: request.explicitPublishEpochs ?? request.defaultPublishEpochs,
      tokenAmount: request.effectiveByteSize,
    };
  }
}

const writers: Record<string, (access: Access, subGraphName?: string) => Promise<Copy>> = {
  'published by this node': async (access, subGraphName) => {
    const store = new OxigraphStore();
    const contextGraphId = '1';
    const wallet = new ethers.Wallet(`0x${'59'.repeat(32)}`);
    if (subGraphName) {
      await store.insert(generateSubGraphRegistration({
        contextGraphId, subGraphName, createdBy: PEER, timestamp: new Date(0),
      }));
    }
    const privateQuads = [triple('urn:asset:one', 'hidden', 'urn:predicate:secret')];
    const seal = await buildSeal({
      quads: PUBLIC, privateQuads, author: wallet, contextGraphId, ctx: mockSealCtx(),
    }) as NonNullable<Parameters<DKGPublisher['publish']>[0]['precomputedAttestation']>;
    const publisher = new DKGPublisher({
      store,
      chain: new PublishingChain(wallet),
      eventBus: new TypedEventBus(),
      keypair: await generateEd25519Keypair(),
      publisherNodeIdentityId: 1n,
    });
    const published = await publisher.publish({
      contextGraphId, onChainContextGraphId: contextGraphId, publishContextGraphId: contextGraphId, subGraphName,
      quads: PUBLIC, privateQuads, publisherPeerId: PEER, ...access,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: `did:dkg:mock:31337/${wallet.address.toLowerCase()}/${seal.reservedKaId & ((1n << 96n) - 1n)}`,
      assertionVersion: 1,
      publicTripleCount: PUBLIC.length, privateTripleCount: 1, privateMerkleRoot: computePrivateRootV10(privateQuads),
      precomputedAttestation: seal, v10ACKProvider: mockChainStubACKProvider(),
    });
    expect(published.status).toBe('confirmed');
    return { store, contextGraphId, ual: published.ual!, merkleRoot: published.merkleRoot };
  },

  'shared by a peer and then finalized': async (access, subGraphName) => {
    const { message } = await createGraphFinalizationFixture().stageGraph(undefined, subGraphName);
    const { store, graphManager } = createGraphFinalizationFixture();
    if (subGraphName) await graphManager.ensureSubGraph(CG, subGraphName);
    const shared = await new SharedMemoryHandler(store, new TypedEventBus()).handle(await signedWorkspaceShare(encodeWorkspacePublishRequest({
      contextGraphId: CG, subGraphName, shareOperationId: 'share', timestampMs: Date.now(), manifest: [],
      nquads: new TextEncoder().encode(PUBLIC
        .map(({ subject, predicate, object }) => `<${subject}> <${predicate}> ${object} <did:dkg:context-graph:${CG}> .`)
        .join('\n')),
      publisherPeerId: PEER, agentAddress: AUTHOR, kaNumber: '7', kaUal: UAL, assertionVersion: '1',
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      publicTripleCount: PUBLIC.length, privateTripleCount: 1, privateMerkleRoot: message.privateMerkleRoot, ...access,
    }), AUTHOR_WALLET), PEER);
    expect(shared).toMatchObject({ applied: true });
    await new FinalizationHandler(store, legacyFinalizationChain())
      .handleFinalizationMessage(encodeFinalizationMessage({ ...message, ...access }), CG, PEER);
    return { store, contextGraphId: CG, ual: UAL, merkleRoot: message.kcMerkleRoot };
  },

  'fetched from a peer by sync': async (access, subGraphName) => {
    const store = new OxigraphStore();
    const privateMerkleRoot = computePrivateRootV10([triple('urn:asset:secret', 'hidden')])!;
    // The peer always claims "public". Sync stores what this node trusts for the version and root.
    await replaceLocallyTrustedKnowledgeAssetControlEnvelope(
      store, UAL, { assertionVersion: '1', merkleRoot: computeFlatKCRootV10(PUBLIC, [privateMerkleRoot]) },
      { allowedPeers: [], ...access, publisherPeerId: PEER },
    );
    const merkleRoot = await storeKnowledgeAssetThroughSync({
      store, contextGraphId: CG, scope: createGraphKnowledgeAssetScope(UAL, '1'), triples: PUBLIC, subGraphName,
      privateMerkleRoot, privateTripleCount: 1,
    });
    return { store, contextGraphId: CG, ual: UAL, merkleRoot };
  },
};

describe.each(Object.keys(writers))('a confirmed copy %s', (writer) => {
  it.each<[string, Access, string | undefined]>([
    ['public', { accessPolicy: 'public' }, undefined],
    ['for its owner, in a sub-graph', { accessPolicy: 'ownerOnly' }, 'reports'],
    ['for an allow list', { accessPolicy: 'allowList', allowedPeers: ['12D3KooWReader', '12D3KooWOther'] }, undefined],
    ['for an allow list, in a sub-graph', { accessPolicy: 'allowList', allowedPeers: ['12D3KooWReader'] }, 'reports'],
  ])('settles: %s', async (_name, access, subGraphName) => {
    const { store, contextGraphId, ual, merkleRoot } = await writers[writer]!(access, subGraphName);
    const contextGraph = `did:dkg:context-graph:${contextGraphId}`;
    await store.insert([{
      subject: contextGraph, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph', graph: `${contextGraph}/_meta`,
    }]);
    const rows = await store.query(`SELECT ?predicate ?object WHERE { GRAPH <${contextGraph}/_meta> { <${ual}> ?predicate ?object } }`);
    if (rows.type !== 'bindings') throw new Error('expected metadata rows');
    const stored = (field: string) => rows.bindings
      .filter((row) => row['predicate'] === `http://dkg.io/ontology/${field}`).map((row) => row['object']).sort();
    expect(stored('accessPolicy')).toEqual([`"${access.accessPolicy}"`]);
    expect(stored('allowedPeer')).toEqual((access.allowedPeers ?? []).map((peer) => `"${peer}"`).sort());

    const kaId = knowledgeAssetIdFromUal(ual)!;
    const chain = {
      readKnowledgeAssetVersionSnapshot: async () => ({
        latestRoot: ethers.hexlify(merkleRoot), rootCount: 1n, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: 9,
      }),
      getMerkleRootCount: async () => 1n,
    } as unknown as ChainAdapter;

    await expect(resolveConfirmedVmBelowWorkspaceHead(store, chain, {
      contextGraphId, ual, subGraphName, kaId, batchId: kaId, merkleRoot,
      publisherAddress: PUBLISHER, headAssertionVersion: '2', minFinalizedBlock: 9,
    })).resolves.toEqual({ status: 'settled', assertionVersion: '1' });

    // Sync still replays a copy that this node wrote, because a replay drops its attribution.
    const held = await readHeldGraphScopedAssets(store, {
      contextGraphId,
      descriptors: [parseGraphScopedDescriptor(ual, rows.bindings.map((row) => (
        { subject: ual, predicate: row['predicate']!, object: row['object']!, graph: `${contextGraph}/_meta` }
      )))],
    });
    expect(held.has(ual)).toBe(writer === 'fetched from a peer by sync');
  });
});
