// SPDX-License-Identifier: Apache-2.0

/**
 * A node that has received a share of a version and then writes the same version itself has one entry with its access
 * settings: its own. Real publisher, receiver and in-memory store over the mock chain.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, NoChainAdapter, type TxResult } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope, decodeAccessResponse,
  ed25519Sign, encodeAccessRequest, encodeWorkspacePublishRequest, generateEd25519Keypair,
} from '@origintrail-official/dkg-core';
import { GraphManager, LOCAL_TRUSTED_KA_CONTROLS_GRAPH, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher, computeFlatKCRootV10, computePrivateRootV10, readLocallyTrustedKnowledgeAssetControlEnvelope } from '../src/index.js';
import { AccessHandler } from '../src/access-handler.js';
import { PrivateContentAccessRecords } from '../src/private-content-access.js';
import { parseSimpleNQuads } from '../src/publish-handler.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { allRows } from './_helpers/published-asset.js';
import { buildSeal, buildUpdateSeal, mockSealCtx } from './_helpers/seal.js';

const AUTHOR = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const CG = '42';
const META = contextGraphMetaUri(CG);
const OWN = 'own-peer';
const SENDER = 'sending-peer';
const READER = 'reader-peer';
const OTHER = 'other-peer';
const FOR_READER = { accessPolicy: 'allowList', allowedPeers: [READER] } as const;
const OWN_SETTINGS = { ...FOR_READER, publisherPeerId: OWN };

const triple = (value: string): Quad => ({ subject: 'urn:test:entity', predicate: 'urn:test:value', object: `"${value}"`, graph: '' });

class UpdatingChain extends MockChainAdapter {
  override async getKnowledgeAssetOwner(): Promise<string> { return AUTHOR.address; }
  override async updateKnowledgeCollectionV10(): Promise<TxResult> {
    return { success: true, hash: `0x${'ab'.repeat(32)}`, blockNumber: 1000, txIndex: 0, publisherAddress: AUTHOR.address };
  }
}

async function fixture({ withChain = true, privatePart = false } = {}) {
  const store = new OxigraphStore();
  await store.insert([{
    subject: `did:dkg:context-graph:${CG}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    object: 'https://dkg.network/ontology#ContextGraph', graph: META,
  }]);
  const chain = new UpdatingChain('mock:31337', AUTHOR.address);
  chain.minimumRequiredSignatures = 0;
  const keypair = await generateEd25519Keypair();
  const publisher = new DKGPublisher({
    store, chain: withChain ? chain : new NoChainAdapter(), eventBus: new TypedEventBus(), keypair,
    publisherPrivateKey: AUTHOR.privateKey, publisherNodeIdentityId: 1n,
  });
  const parts = (version: number) => ({
    quads: [triple(`public ${version}`)], privateQuads: privatePart ? [triple(`private ${version}`)] : [],
  });
  const seal = await buildSeal({ ...parts(1), author: AUTHOR, contextGraphId: CG, ctx: mockSealCtx() });
  const kaId = seal.reservedKaId;
  const ual = `did:dkg:mock:31337/${AUTHOR.address.toLowerCase()}/${kaId & ((1n << 96n) - 1n)}`;
  const scope = (version: number) => createGraphKnowledgeAssetScope(ual, version);
  const envelope = (version: number) => {
    const { privateQuads } = parts(version);
    return {
      contextGraphId: CG, contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: version,
      publicTripleCount: 1, privateTripleCount: privateQuads.length,
      ...(privatePart ? { privateMerkleRoot: computePrivateRootV10(privateQuads)! } : {}),
    };
  };
  const rootOf = (version: number) => {
    const privateRoot = computePrivateRootV10(parts(version).privateQuads);
    return computeFlatKCRootV10(parts(version).quads, privateRoot ? [privateRoot] : []);
  };

  return {
    /** Another node shares the version, with its own name and open to everybody. */
    receive: async (version: number) => {
      const { agentAddress, kaNumber } = scope(version);
      const [quad] = parts(version).quads;
      const received = await new SharedMemoryHandler(store, new TypedEventBus()).handle(encodeWorkspacePublishRequest({
        ...envelope(version), assertionVersion: String(version), manifest: [], agentAddress, kaNumber,
        nquads: new TextEncoder().encode(`<${quad!.subject}> <${quad!.predicate}> ${quad!.object} <did:dkg:context-graph:${CG}> .`),
        publisherPeerId: SENDER, shareOperationId: `received-${version}`, timestampMs: Date.now(), accessPolicy: 'public',
      }), SENDER);
      expect(received).toMatchObject({ applied: true });
    },
    publish: (settings: object = FOR_READER) => publisher.publish({
      ...envelope(1), ...parts(1), publisherPeerId: OWN, ...settings,
      ...(withChain ? {
        onChainContextGraphId: CG, publishContextGraphId: CG, precomputedAttestation: seal,
        v10ACKProvider: async () => [{ peerId: 'peer-core', signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32), nodeIdentityId: 1n }],
      } : {}),
    }),
    /** What this node keeps when it shares a version itself: the private part and who may read it. */
    share: async (version: number, settings: object = {}) => {
      const privateStore = new PrivateContentStore(store, new GraphManager(store));
      await new PrivateContentAccessRecords(store, privateStore)
        .recordShare({ contextGraphId: CG, scope: scope(version) }, META, { publisherPeerId: OWN, ...settings });
      await privateStore.replaceKnowledgeAssetPrivateTriples(CG, scope(version), parts(version).privateQuads);
    },
    update: async (version: number, settings: object) => publisher.update(kaId, {
      ...envelope(version), ...parts(version), publisherPeerId: OWN, ...settings,
      precomputedUpdateAttestation: await buildUpdateSeal({ kaId, ...parts(version), author: AUTHOR, ctx: mockSealCtx() }),
    }),
    /** The settings that this node keeps for a version, as rows and as a reader gets them. */
    settings: async (version: number) => {
      const rows = (await allRows(store)).filter(row => row.graph === LOCAL_TRUSTED_KA_CONTROLS_GRAPH
        && row.subject.startsWith(`${ual}/_local_controls/${version}/`));
      const values = (name: string) => rows.filter(row => row.predicate.endsWith(`/${name}`)).map(row => row.object);
      return {
        entries: new Set(rows.map(row => row.subject)).size,
        rows: { policy: values('accessPolicy'), peer: values('publisherPeerId'), allowed: values('allowedPeer') },
        read: await readLocallyTrustedKnowledgeAssetControlEnvelope(
          store, META, ual, [
            { subject: ual, predicate: 'http://dkg.io/ontology/assertionVersion', object: `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`, graph: META },
            { subject: ual, predicate: 'http://dkg.io/ontology/merkleRoot', object: `"${ethers.hexlify(rootOf(version)).slice(2)}"`, graph: META },
          ],
        ).catch((error: Error) => error.message),
      };
    },
    /** Ask this node for the private part, as another node does. */
    ask: async (peerId: string) => {
      const response = decodeAccessResponse(await new AccessHandler(store, new TypedEventBus()).handler(encodeAccessRequest({
        kaUal: ual, requesterPeerId: peerId, paymentProof: new Uint8Array(0),
        requesterSignature: await ed25519Sign(new TextEncoder().encode(ual), keypair.secretKey), requesterPublicKey: keypair.publicKey,
      }), peerId as never));
      return response.granted ? parseSimpleNQuads(new TextDecoder().decode(response.nquads)).map(quad => quad.object) : 'refused';
    },
  };
}

const received = {
  entries: 1, rows: { policy: ['"public"'], peer: [`"${SENDER}"`], allowed: [] },
  read: { accessPolicy: 'public', publisherPeerId: SENDER, allowedPeers: [] },
};
const own = {
  entries: 1, rows: { policy: ['"allowList"'], peer: [`"${OWN}"`], allowed: [`"${READER}"`] }, read: OWN_SETTINGS,
};

describe('the access settings of a version that this node received as a share before', () => {
  it.each([['with', true], ['without', false]])('are its own after it publishes the version, %s a private part', async (_which, privatePart) => {
    const node = await fixture({ privatePart });
    await node.receive(1);
    expect(await node.settings(1)).toEqual(received);

    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed' });

    expect(await node.settings(1)).toEqual(own);
  });

  it.each([['with', true], ['without', false]])('pass on to its next update that names none, %s a private part', async (_which, privatePart) => {
    const node = await fixture({ privatePart });
    await node.receive(1);
    await node.publish();

    await expect(node.update(2, {})).resolves.toMatchObject({ status: 'confirmed' });

    expect(await node.settings(2)).toEqual(own);
  });

  it.each([
    // A share by name has recorded who may read the private part; the update itself names nobody.
    ['by name', async (node: Awaited<ReturnType<typeof fixture>>) => {
      await node.share(2);
      return node.update(2, { keepPrivateAccess: true });
    }],
    ['directly', (node: Awaited<ReturnType<typeof fixture>>) => node.update(2, FOR_READER)],
  ])('are its own after it updates the asset to the version %s, and decide who gets the private part', async (_how, update) => {
    const node = await fixture({ privatePart: true });
    await node.publish();
    await node.receive(2);
    expect(await node.settings(2)).toEqual(received);

    await expect(update(node)).resolves.toMatchObject({ status: 'confirmed' });

    expect(await node.settings(2)).toEqual(own);
    expect(await node.settings(1)).toEqual(own);
    expect(await node.ask(READER)).toEqual(['"private 2"']);
    expect(await node.ask(OTHER)).toBe('refused');
    expect(await node.ask(SENDER)).toBe('refused');
  });

  it('are its own after it publishes the version on a node without a chain', async () => {
    const node = await fixture({ withChain: false });
    await node.receive(1);
    expect(await node.settings(1)).toEqual(received);

    await expect(node.publish()).resolves.toMatchObject({ status: 'tentative' });

    expect(await node.settings(1)).toEqual(own);
  });
});
