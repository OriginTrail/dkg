// SPDX-License-Identifier: Apache-2.0
/** A node for tests about the name of a shared asset: who made it, who published it, and when it expired. */
import { expect } from 'vitest';
import {
  MemoryLayer, TypedEventBus, assertionLifecycleUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri,
  contextGraphSubGraphUri, createGraphKnowledgeAssetScope, generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { DKGPublisher, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { applyPublishedNamedKaVmLifecycle, type PublishedNamedKaVmLifecycleInput } from '../../src/named-ka-vm-lifecycle.js';
import { selectVerifiedDurableSyncQuads } from '../../src/sync/durable-integrity.js';
import { readDurableMetaPage } from '../../src/sync/responder/graph-plan.js';
import { stubAgent } from './foreign-author-resolution-fixtures.js';
import { makeTestKaNumberAllocator } from './ka-allocator.js';

export const CG = 'expired-share-cg';
export const NAME = 'weekly-report';
export const DKG = 'http://dkg.io/ontology/';
export const META = contextGraphMetaUri(CG);
export const WALLET = new ethers.Wallet('0x59c6995e998f97a5a0044976f7d4b21ddc10b15f2b79366a0a69c3fcf4e7f5c2');
export const AUTHOR = WALLET.address;
export const DAY = 24 * 60 * 60_000;
export const START = Date.UTC(2026, 0, 1);
export const int = (value: bigint | number | string) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
export const q = (subject: string, predicate: string, object: string, graph = ''): Quad => ({ subject, predicate, object, graph });

export type Seal = {
  assertionVersion: string; kaUal: string; reservedKaId: bigint; merkleRoot: Uint8Array; publicTripleCount: number; privateTripleCount: number;
};

/** A node with the real agent facade, publisher and clean-up, over an in-memory store and a chain stub. */
export async function openNamedShareNode(subGraphName?: string) {
  const store = new OxigraphStore();
  if (subGraphName) {
    const uri = contextGraphSubGraphUri(CG, subGraphName);
    await store.createGraph(META);
    await store.insert([
      q(uri, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}SubGraph`, META),
      q(uri, 'http://schema.org/name', `"${subGraphName}"`, META),
      q(uri, `${DKG}createdBy`, 'did:dkg:agent:test-agent', META),
    ]);
  }
  const chain = {
    chainId: 'mock:31337', getEvmChainId: async () => 31337n, hasContractCode: async () => false,
    getKnowledgeAssetsLifecycleAddress: async () => '0x1111111111111111111111111111111111111111',
  };
  const agent = stubAgent(store, AUTHOR);
  const publisher = new DKGPublisher({
    store, chain: chain as never, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
  });
  Object.assign(agent, {
    node: { peerId: agent.peerId }, chain, publisher, writeLocks: publisher.writeLocks, workspaceOwnedEntities: new Map(), localAgents: new Map(),
    kaNumberAllocator: makeTestKaNumberAllocator(), reconciledKaAuthors: new Set<string>(),
    invalidateListContextGraphsCache: () => {},
    publishedNamedKaVmLifecycleWriter: (input: PublishedNamedKaVmLifecycleInput) => applyPublishedNamedKaVmLifecycle(store, input),
  });
  const opts = { subGraphName };
  const finalize = async () => await agent.assertion.finalize(CG, NAME, {
    ...opts, authorAgentAddress: AUTHOR,
    authorSignTypedData: async (data: any) => {
      const signature = ethers.Signature.from(await WALLET.signTypedData(data.domain, data.types, data.message));
      return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
    },
  }) as Seal;
  const write = (text: string) => agent.assertion.write(CG, NAME, [q('urn:report', 'urn:text', `"${text}"`)], opts);
  const promote = async () => {
    await publisher.assertionPromote(CG, NAME, AUTHOR, { ...opts, publisherPeerId: agent.peerId });
    await agent._stampSwmPointer(CG, NAME, AUTHOR, subGraphName);
  };
  const share = async (text: string) => {
    await write(text);
    const seal = await finalize();
    await promote();
    return seal;
  };
  const sharePrivate = async (text: string) => {
    await publisher.assertionWritePrivate(CG, NAME, AUTHOR, [q('urn:report', 'urn:secret', `"${text}"`)], subGraphName);
    const seal = await finalize();
    await promote();
    return seal;
  };
  const layerGraph = (seal: Seal, layer: MemoryLayer) =>
    knowledgeAssetLayerGraphUri(CG, layer, createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion), subGraphName);
  const rows = async (graph: string, subject?: string): Promise<string[]> => {
    const result = await store.query(`SELECT ?p ?o WHERE { GRAPH <${graph}> { ${subject ? `<${subject}>` : '?s'} ?p ?o } }`);
    return result.type === 'bindings' ? result.bindings.map(row => `${row['p']!.replace(DKG, '')} ${row['o']}`).sort() : [];
  };
  /** The confirmed version of `seal`, as every node of the graph has it after a publish. */
  const confirm = async (seal: Seal) => {
    const shared = layerGraph(seal, MemoryLayer.SharedWorkingMemory);
    const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${shared}> { ?s ?p ?o } }`);
    const vm = layerGraph(seal, MemoryLayer.VerifiableMemory);
    await store.insert((result.type === 'quads' ? result.quads : []).map(quad => ({ ...quad, graph: vm })));
    await store.deleteByPattern({ graph: META, subject: seal.kaUal });
    await store.insert(generateGraphKnowledgeAssetMetadata({
      ual: seal.kaUal, contextGraphId: CG, subGraphName, merkleRoot: seal.merkleRoot, assertionGraph: vm, assertionVersion: seal.assertionVersion,
      publicTripleCount: seal.publicTripleCount, privateTripleCount: seal.privateTripleCount,
      accessPolicy: 'public', publisherPeerId: 'peer-publisher', timestamp: new Date(START),
    }, { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: {
      batchId: seal.reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } }));
    await store.dropGraph(shared);
    await store.deleteByPattern({ graph: contextGraphSharedMemoryMetaUri(CG, subGraphName) });
  };
  /** What a confirmed publish of `seal` by this node leaves on it. */
  const publish = async (seal: Seal, prior?: Seal) => {
    await confirm(seal);
    await publisher.clearSwmShareComplete(CG, NAME, AUTHOR, subGraphName);
    await applyPublishedNamedKaVmLifecycle(store, {
      contextGraphId: CG, agentAddress: AUTHOR, name: NAME, subGraphName, publishedUal: seal.kaUal,
      merkleRoot: ethers.hexlify(seal.merkleRoot), packedKaId: seal.reservedKaId, priorAssertion: prior && ethers.hexlify(prior.merkleRoot),
    });
  };
  const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME, subGraphName);
  return {
    store, agent, publisher, opts, write, finalize, promote, share, sharePrivate, confirm, publish, layerGraph, rows, lifecycle,
    create: () => agent.assertion.create(CG, NAME, opts), expire: () => agent.cleanupExpiredSharedMemory() as Promise<number>,
    history: () => agent.assertion.history(CG, NAME, opts), record: () => rows(META, lifecycle),
  };
}

export type NamedShareNode = Awaited<ReturnType<typeof openNamedShareNode>>;

/** The metadata of the context graph, as a member serves it and a node admits it, without that of the confirmed assets themselves. */
export async function serveMetadata(from: OxigraphStore): Promise<Quad[]> {
  const page = await readDurableMetaPage({ store: from, contextGraphId: CG, registeredSubGraphNames: [], offset: 0, limit: 10_000 });
  const quads = page.map(row => ({ subject: row.s, predicate: row.p, object: row.o, graph: row.g! }));
  const content = await from.query('SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), "/_verifiable_memory/")) }');
  const data = content.type === 'bindings' ? content.bindings.map(row => q(row['s']!, row['p']!, row['o']!, row['g']!)) : [];
  const { metaIndexes } = selectVerifiedDurableSyncQuads(data, quads, false);
  expect(metaIndexes.length).toBeGreaterThan(20);
  const assets = new Set(quads.filter(row => row.predicate === `${DKG}merkleRoot`).map(row => row.subject));
  return metaIndexes.map(index => quads[index]!).filter(row => !assets.has(row.subject));
}
