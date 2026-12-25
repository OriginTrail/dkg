// SPDX-License-Identifier: Apache-2.0

/**
 * A seller's offer through several versions, on a real agent, publisher and store. The chain answers without a node.
 * An update goes all the way: seal, share, version check, published copy and confirmed record.
 */
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  MemoryLayer, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { serviceIdOf, serviceOfferQuads } from '@origintrail-official/dkg-marketplace';
import { VM_CURRENT_ASSERTION_PRED, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { makeTestKaNumberAllocator } from '../../agent/test/_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from '../../agent/test/_helpers/promotion-agent.js';
import { applyPublishedNamedKaVmLifecycle } from '../../agent/src/named-ka-vm-lifecycle.js';
import { publishOfferAsset } from '../src/daemon/marketplace-context-graph.js';

const GRAPH = 'offers';
const MODEL = 'urn:test:model';
const SERVICE = serviceIdOf(MODEL);
const NAME = `offer-${SERVICE}`;
const META = contextGraphMetaUri(GRAPH);
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const lifecycle = assertionLifecycleUri(GRAPH, wallet.address, NAME);

/** An offer as a seller signs it: each version has its own signature, so its own subject. */
const offer = (version: number, { price = version, validUntilEpoch = 12 } = {}) => serviceOfferQuads({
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

async function startSeller() {
  const store = new OxigraphStore();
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
    publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => applyPublishedNamedKaVmLifecycle(store, input),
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
  };
}

describe('renewing a published offer under its name', () => {
  it('updates the price twice and renews the term on one asset', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    for (const next of [offer(2), offer(3), offer(4, { price: 3, validUntilEpoch: 24 })]) {
      expect(await seller.publish(next)).toEqual({ kaId });
      expect(await seller.published()).toEqual(seller.terms(next));
    }
    expect(await seller.version()).toEqual(['4']);
    // The last version still opens the verified way, for a caller that wants its content.
    expect(await seller.pull()).toMatchObject({ assertionVersion: '4', kaUal: expect.any(String) });
    await seller.store.close();
  });

  it('renews an offer whose published copy no longer matches its seal, and takes nothing from that copy', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    await seller.publish(offer(2));
    await seller.changePublishedCopy();
    await expect(seller.pull()).rejects.toThrow(/Merkle mismatch: seal=0x[0-9a-f]{64}, vm-memory=0x/);

    expect(await seller.publish(offer(3))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(3)));
    expect(await seller.version()).toEqual(['3']);
    expect(await seller.publish(offer(4, { validUntilEpoch: 24 }))).toEqual({ kaId });
    await seller.store.close();
  });

  // Every offer has as many statements as the one before it. So a good copy without its own seal is compared with the
  // archived seal of an earlier version, and fails like a changed copy does.
  it('renews an offer whose published copy is good but has lost its seal', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    await seller.publish(offer(2));
    await seller.store.deleteByPattern({ graph: META, subject: contextGraphAssertionUri(GRAPH, wallet.address, NAME) });
    expect(await seller.published()).toEqual(seller.terms(offer(2)));
    await expect(seller.pull()).rejects.toThrow(/Merkle mismatch: seal=0x[0-9a-f]{64}, vm-memory=0x/);

    expect(await seller.publish(offer(3))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(3)));
    expect(await seller.version()).toEqual(['3']);
    await seller.store.close();
  });

  it('renews an offer after an update that got no confirmations and one that the chain rejected', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    seller.chain.failNext = new Error('too few confirmations');
    await expect(seller.publish(offer(2))).rejects.toThrow('too few confirmations');
    seller.chain.failNext = Object.assign(new Error('rejected'), { revert: { name: 'InvalidAuthorSignature' } });
    await expect(seller.publish(offer(3))).rejects.toThrow('was not confirmed on chain (failed)');
    expect(await seller.published()).toEqual(seller.terms(offer(1)));

    expect(await seller.publish(offer(4))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(4)));
    expect(await seller.version()).toEqual(['2']);
    await seller.store.close();
  });

  it('keeps the seal of the published version when the new version is never published', async () => {
    const seller = await startSeller();
    await seller.publish(offer(1));
    await seller.publish(offer(2));
    await seller.agent.assertion.reopenEmpty(GRAPH, NAME);
    expect(await seller.agent.assertion.query(GRAPH, NAME)).toEqual([]);
    expect(await seller.pull()).toMatchObject({ assertionVersion: '2', seeded: offer(2).length });
    expect(seller.terms(await seller.agent.assertion.query(GRAPH, NAME))).toEqual(seller.terms(offer(2)));
    await seller.store.close();
  });

  const DKG = 'http://dkg.io/ontology/';
  it.each([
    ['no published pointer', lifecycle, VM_CURRENT_ASSERTION_PRED, []],
    ['two published pointers', lifecycle, VM_CURRENT_ASSERTION_PRED, [`"${'ab'.repeat(32)}"`, `"${'cd'.repeat(32)}"`]],
    ['a pointer that is no root', lifecycle, VM_CURRENT_ASSERTION_PRED, ['"latest"']],
    ['a reservation of another asset', lifecycle, `${DKG}reservedUal`, [`"did:dkg:mock:31337/${wallet.address.toLowerCase()}/999"`]],
    ['a newer share', lifecycle, `${DKG}memoryLayer`, ['"SWM"']],
    ['no version', lifecycle, `${DKG}assertionVersion`, []],
    ['a record that is not confirmed', undefined, `${DKG}status`, ['"tentative"']],
  ] as const)('refuses to reopen an asset with %s, and writes nothing', async (_what, subject, predicate, objects) => {
    const seller = await startSeller();
    await seller.publish(offer(1));
    const target = subject ?? (await seller.agent.assertion.history(GRAPH, NAME)).reservedUal;
    await seller.store.deleteByPattern({ graph: META, subject: target, predicate });
    await seller.store.insert(objects.map(object => ({ graph: META, subject: target, predicate, object })));
    const before = await seller.everything();
    await expect(seller.agent.assertion.reopenEmpty(GRAPH, NAME)).rejects.toThrow();
    expect(await seller.everything()).toEqual(before);
    await seller.store.close();
  });
});
