// SPDX-License-Identifier: Apache-2.0

/** A seller of one offer, on a real agent, publisher and store. The chain answers without a node. */
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  MemoryLayer, assertionLifecycleUri, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { serviceIdOf, serviceOfferQuads } from '@origintrail-official/dkg-marketplace';
import { generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { makeTestKaNumberAllocator } from '../../../agent/test/_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from '../../../agent/test/_helpers/promotion-agent.js';
import { createPublishedNamedKaVmLifecycleWriter } from '../../../agent/src/named-ka-vm-lifecycle.js';
import { publishOfferAsset } from '../../src/daemon/marketplace-context-graph.js';

export const GRAPH = 'offers';
const MODEL = 'urn:test:model';
const SERVICE = serviceIdOf(MODEL);
export const NAME = `offer-${SERVICE}`;
export const META = contextGraphMetaUri(GRAPH);
export const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
export const lifecycle = assertionLifecycleUri(GRAPH, wallet.address, NAME);

/** An offer as a seller signs it: each version has its own signature, so its own subject. */
export const offer = (version: number, { price = version, validUntilEpoch = 12 } = {}) => serviceOfferQuads({
  seller: 1n, serviceId: SERVICE, serviceClass: 1, unit: 'token', model: MODEL, provenance: 'upstream-claimed', capacity: null,
  peerId: 'seller-peer', pricePerUnit: BigInt(price), priceEpoch: 1, validUntilEpoch, withdrawn: false, signedAt: version,
  signature: `0x${version.toString(16).padStart(2, '0').repeat(65)}`,
});

class OfferChain extends MockChainAdapter {
  updates = 0;
  /** What the next update meets in place of a confirmation. */
  failNext: Error | undefined;
  constructor() { super('mock:31337', wallet.address); }
  override async getEvmChainId() { return 31337n; }
  override async getKnowledgeAssetsLifecycleAddress() { return `0x${'11'.repeat(20)}`; }
  async getKnowledgeAssetOwner() { return wallet.address; }
  override async updateKnowledgeCollectionV10() {
    const failure = this.failNext;
    this.failNext = undefined;
    if (failure) throw failure;
    this.updates += 1;
    return { success: true, hash: `0x${this.updates.toString(16).padStart(64, '0')}`, blockNumber: 1 + this.updates, txIndex: 0, publisherAddress: wallet.address };
  }
}

/** `rows` is the store of an earlier seller, to go on from there. */
export async function startSeller(rows: Quad[] = []) {
  const store = new OxigraphStore();
  if (rows.length > 0) await store.insert(rows);
  const chain = new OfferChain();
  const { agent, publisher } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
  Object.assign(agent, {
    kaNumberAllocator: makeTestKaNumberAllocator(), writeLocks: new Map(), reconciledKaAuthors: new Set(),
    localAgents: new Map([[wallet.address, { mode: 'custodial', privateKey: wallet.privateKey }]]),
    resolveFinalizedAssertionPublishAuthor: async () => wallet.address,
    // The agent's own step, which the helper turns off: a share seals the draft first, here as the seller's agent.
    prepareAtomicAssertionShare: (graph: string, name: string, author: string) => Object.getPrototypeOf(agent)
      .prepareAtomicAssertionShare.call(agent, graph, name, author, { authorAgentAddress: wallet.address }),
    getContextGraphOnChainId: async () => null, _resolveInlineEncryption: async () => ({}),
    createV10UpdateACKProvider: () => undefined,
    publishedNamedKaVmLifecycleWriter: createPublishedNamedKaVmLifecycleWriter({
      updateStore: store, fallbackStore: store, executeMutation: async operation => operation(),
    }),
    observeRfc64ConfirmedVmV1: async () => {}, retireLegacySwmAfterVerifiedVmTwin: async () => {},
    // The confirmed first publish, without its chain: the published copy, its record, and the share used up.
    publishFromSharedMemory: async (_graph: string, _selection: string, options: any) => {
      const { kaUal: ual, assertionVersion, reservedKaId, sharedMemoryScope } = options;
      const assertionGraph = knowledgeAssetLayerGraphUri(GRAPH, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, assertionVersion));
      const content: Quad[] = await agent._loadSelectedSWMQuads(GRAPH, 'all', undefined, sharedMemoryScope);
      await store.insert([...content.map(quad => ({ ...quad, graph: assertionGraph })), ...generateGraphKnowledgeAssetMetadata(
        { ual, contextGraphId: GRAPH, assertionVersion, assertionGraph, merkleRoot: options.precomputedAttestation.expectedMerkleRoot,
          publicTripleCount: options.publicTripleCount, privateTripleCount: 0, publisherPeerId: 'peer', accessPolicy: 'public', timestamp: new Date(0) },
        { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
          provenance: { batchId: reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } })]);
      await publisher.clearPublishedKnowledgeAssetSwm(GRAPH, sharedMemoryScope, undefined, createOperationContext('publishFromSWM'), ual, assertionVersion);
      return { kaId: reservedKaId, ual, status: 'confirmed', kaManifest: [] };
    },
  });
  const ual = async () => (await agent.assertion.history(GRAPH, NAME)).reservedUal as string;
  const vmGraph = async () => knowledgeAssetLayerGraphUri(GRAPH, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(await ual(), 1));
  const terms = (quads: readonly { subject: string; predicate: string; object: string }[]) =>
    quads.map(quad => JSON.stringify([quad.subject, quad.predicate, quad.object])).sort();
  return {
    store, chain, agent, publisher, vmGraph, terms,
    publish: (quads: ReturnType<typeof offer>) => publishOfferAsset(agent as DKGAgent, GRAPH, NAME, quads),
    pull: () => agent.assertion.pullFrom(GRAPH, NAME, 'vm', { onConflict: 'replace' }),
    published: async () => {
      const graph = await vmGraph();
      const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      return terms(result.type === 'quads' ? result.quads.filter(quad => !quad.predicate.startsWith('http://dkg.io/ontology/')) : []);
    },
    version: async () => {
      const result = await store.query(`SELECT ?v WHERE { GRAPH <${META}> { <${await ual()}> <http://dkg.io/ontology/assertionVersion> ?v } }`);
      return result.type === 'bindings' ? result.bindings.map(row => /\d+/.exec(row.v!)![0]) : [];
    },
    /** One price in the published copy differs from what was sealed; the number of statements stays. */
    changePublishedCopy: async () => {
      const graph = await vmGraph();
      const predicate = 'https://dkg.network/marketplace#pricePerUnit';
      const found = await store.query(`SELECT ?s WHERE { GRAPH <${graph}> { ?s <${predicate}> ?o } }`);
      const subject = found.type === 'bindings' ? found.bindings[0]!.s! : '';
      await store.deleteByPattern({ graph, subject, predicate });
      await store.insert([{ graph, subject, predicate, object: '"998"' }]);
    },
    /** Every row of the store, to show that a refusal wrote nothing. */
    everything: async () => {
      const result = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
      return result.type === 'bindings' ? result.bindings.map(row => JSON.stringify([row.g, row.s, row.p, row.o])).sort() : [];
    },
    rows: async (): Promise<Quad[]> => {
      const result = await store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }');
      return result.type === 'bindings' ? result.bindings.map(row => ({ graph: row.g!, subject: row.s!, predicate: row.p!, object: row.o! })) : [];
    },
  };
}
