import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type CanonicalFinalizationReceiptReadOptions, type CanonicalFinalizationReceiptResolution, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { MemoryLayer, TypedEventBus, assertionLifecycleUri, buildUpdateAuthorAttestationTypedData, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher, generateGraphKnowledgeAssetMetadata, type UpdateOptions } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { DKGAgent } from '../../src/dkg-agent.js';
import { NamedKaRecoveryPendingLog } from '../../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './ka-allocator.js';
import { createPromotionAgentForTest } from './promotion-agent.js';

export const contextGraphId = 'share-and-publish';
export const name = 'asset';
export const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const contract = `0x${'11'.repeat(20)}`;
export const hashOf = (send: number) => `0x${send.toString(16).padStart(64, '0')}`;

/** A transaction is signed, and then waits for `mined`. Without a result in time the node stops waiting for it. */
export class Chain extends MockChainAdapter {
  sent: string[] = [];
  mined: Promise<boolean> = Promise.resolve(true);
  answers = new Map<string, PublishTransactionResolution>();
  receipts = new Map<string, CanonicalFinalizationReceipt>();
  constructor() { super('mock:31337', wallet.address); }
  override async getEvmChainId() { return 31337n; }
  override async getKnowledgeAssetsLifecycleAddress() { return contract; }
  async getKnowledgeAssetOwner() { return wallet.address; }
  async getContextGraphAccessPolicy() { return 0; }
  /** Sign and send one transaction; `keep` is what the node does with its hash before the send. */
  async send(keep: (txHash: string) => Promise<unknown> | undefined): Promise<string> {
    const txHash = hashOf(this.sent.length + 1);
    await keep(txHash);
    this.sent.push(txHash);
    if (!await this.mined) throw createRpcTimeoutError(`tx ${txHash} timed out waiting for a receipt`, { txHash });
    return txHash;
  }
  override async updateKnowledgeCollectionV10(params: Parameters<MockChainAdapter['updateKnowledgeCollectionV10']>[0]) {
    const hash = await this.send(async (txHash) => params.onBroadcast?.({ txHash } as never));
    return { success: true, hash, blockNumber: 7, txIndex: 0, publisherAddress: wallet.address };
  }
  override async resolvePublishTransaction(hash: string) { return this.answers.get(hash) ?? { status: 'not-found' as const }; }
  override async resolveCanonicalFinalizationReceipt(
    hash: string, options: CanonicalFinalizationReceiptReadOptions = {},
  ): Promise<CanonicalFinalizationReceiptResolution> {
    const receipt = this.receipts.get(hash);
    return receipt && options.includeKnowledgeAssetUpdates ? { status: 'confirmed', receipt } : { status: 'rejected' };
  }
  /** The chain has `merkleRoot` as this version of the asset. */
  has(merkleRoot: Uint8Array, version: bigint) {
    this.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: version,
      latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 7 });
    this.getMerkleRootCount = async () => version;
    this.getLatestMerkleRoot = async () => merkleRoot;
    this.getLatestMerkleRootAuthor = async () => wallet.address;
    this.getKAContextGraphId = async () => 5n;
    this.isContextGraphActiveOnChain = async () => true;
  }
}

/**
 * Nodes that share an asset, publish it and update it, without a network. For the top of a `describe`: each test gets a
 * new store and chain, which are `current`.
 */
export function shareAndPublishFixture() {
  const allocator = makeTestKaNumberAllocator();
  const current = {} as { store: OxigraphStore; chain: Chain };
  beforeEach(() => { Object.assign(current, { store: new OxigraphStore(), chain: new Chain() }); });
  afterEach(() => { vi.restoreAllMocks(); return current.store.close(); });

  /** A node process over the store of the test. The lifecycle locks are those of the publisher, as on a node. */
  async function startNode() {
    // What this node still does after its test must not reach the store of the next one.
    const { store, chain } = current;
    const { agent, publisher } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
    delete agent.prepareAtomicAssertionShare;
    Object.assign(agent, {
      kaNumberAllocator: allocator, reconciledKaAuthors: new Set(),
      localAgents: new Map([[wallet.address, { mode: 'custodial', privateKey: wallet.privateKey }]]),
      eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address, _resolveInlineEncryption: async () => ({}),
      createV10UpdateACKProvider: () => undefined, createV10ACKProvider: () => undefined, node: { peerId: 'peer' }, getContextGraphOnChainId: async () => '5',
      invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {}, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => applyPublishedNamedKaVmLifecycle(store, input),
      contextGraphBindingState: { isWithheld: () => false },
      // A first publish without the network: signed, sent and, once it is mined, the published copy and its record.
      publishFromSharedMemory: async (_graph: string, _selection: string, options: any) => {
        const { kaUal: ual, assertionVersion, reservedKaId, sharedMemoryScope, publicTripleCount, privateTripleCount, privateMerkleRoot } = options;
        const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, assertionVersion));
        const content: Quad[] = await agent._loadSelectedSWMQuads(contextGraphId, 'all', undefined, sharedMemoryScope);
        const txHash = await chain.send((hash) => options.onPhase?.(`chain:txsigned:tx-${hash}`, 'start'));
        await store.insert([...content.map(quad => ({ ...quad, graph: assertionGraph })), ...generateGraphKnowledgeAssetMetadata(
          { ual, contextGraphId, assertionVersion, assertionGraph, merkleRoot: options.precomputedAttestation.expectedMerkleRoot, publicTripleCount,
            privateTripleCount, privateMerkleRoot, publisherPeerId: 'peer', accessPolicy: 'ownerOnly', timestamp: new Date(0) },
          { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
            provenance: { batchId: reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } })]);
        await publisher.clearPublishedKnowledgeAssetSwm(contextGraphId, sharedMemoryScope, undefined, createOperationContext('publishFromSWM'), ual, assertionVersion,
          { publicQuads: content, privateMerkleRoot });
        return { kaId: reservedKaId, ual, merkleRoot: options.precomputedAttestation.expectedMerkleRoot, status: 'confirmed', kaManifest: [], onChainResult: { txHash, blockNumber: 7, batchId: reservedKaId, publisherAddress: wallet.address } };
      },
    });
    // The queue takes the same first publish one level lower.
    vi.spyOn(publisher, 'publish').mockImplementation((options: any) => agent.publishFromSharedMemory(contextGraphId, 'all', {
      ...options, reservedKaId: options.precomputedAttestation.reservedKaId,
      sharedMemoryScope: { kind: 'named-lifecycle', identity: { agentAddress: wallet.address, kaNumber: options.precomputedAttestation.reservedKaId & ((1n << 96n) - 1n) } } }));
    return agent as DKGAgent;
  }
  const history = (agent: DKGAgent) => agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address });
  const write = (agent: DKGAgent, label: string, withPrivatePart = true) => agent.assertion.write(contextGraphId, name, {
    public: { '@id': 'urn:asset', 'urn:label': label }, ...(withPrivatePart ? { private: { '@id': 'urn:asset', 'urn:secret': `secret ${label}` } } : {}),
  } as never);
  const share = (agent: DKGAgent) => agent.assertion.promote(contextGraphId, name, { authorAgentAddress: wallet.address } as never);
  /** The sealed content as the publish takes it. */
  const intent = (agent: DKGAgent) => agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name);
  /** Re-open the asset and replace its content. */
  async function edit(agent: DKGAgent, label: string, from: 'swm' | 'vm' = 'swm', withPrivatePart = true) {
    await agent.assertion.pullFrom(contextGraphId, name, from, { onConflict: 'replace' });
    await agent.assertion.discard(contextGraphId, name);
    await agent.assertion.create(contextGraphId, name);
    await write(agent, label, withPrivatePart);
  }
  async function sharedFirst() {
    const agent = await startNode();
    await agent.assertion.create(contextGraphId, name);
    await write(agent, 'first');
    await share(agent);
    return agent;
  }
  async function publishedFirst() {
    const agent = await sharedFirst();
    current.chain.has(ethers.getBytes((await intent(agent)).sealMerkleRoot), 1n);
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
    return agent;
  }
  /** `/api/update` with this content, signed by the asset's owner. */
  async function directUpdate(agent: DKGAgent, kaId: bigint, label: string, withPrivatePart = true, access: Pick<UpdateOptions, 'accessPolicy' | 'allowedPeers'> = {}) {
    const quad = (predicate: string, object: string): Quad => ({ subject: 'urn:asset', predicate, object: `"${object}"`, graph: '' });
    const send = async (root: Uint8Array) => {
      const typed = buildUpdateAuthorAttestationTypedData({ chainId: 31337n, kav10Address: contract, kaId, newMerkleRoot: root, authorAddress: wallet.address, schemeVersion: 1 });
      const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
      return agent.update(kaId, contextGraphId, [quad('urn:label', label)], withPrivatePart ? [quad('urn:secret', `secret ${label}`)] : [], { ...access, precomputedUpdateAttestation: {
        expectedNewMerkleRoot: root, authorAddress: wallet.address, schemeVersion: 1,
        signature: { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) } } });
    };
    // The refusal of a wrong root names the right one.
    const refusal: Error = await send(new Uint8Array(32)).then(() => { throw new Error('not refused'); }, (error: Error) => error);
    const right = /yielded (0x[0-9a-f]{64})/.exec(refusal.message)?.[1];
    if (!right) throw refusal;
    return send(ethers.getBytes(right));
  }
  const queueOf = (agent: DKGAgent) => new TripleStoreAsyncLiftPublisher(agent.store, { knowledgeAssetVmPublishHandler: {
    preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
    execute: ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
  } });

  const lifecycle = { graph: contextGraphMetaUri(contextGraphId), subject: assertionLifecycleUri(contextGraphId, wallet.address, name) };
  const D = 'http://dkg.io/ontology/';
  const bare = (root: string) => root.toLowerCase().replace(/^0x/, '');
  const kaIdOf = async (agent: DKGAgent) => BigInt(wallet.address) << 96n | BigInt((await history(agent))!.kaNumber!);
  const finalize = (agent: DKGAgent) => agent.assertion.finalize(contextGraphId, name, { authorAgentAddress: wallet.address });
  const pointer = async () => {
    const rows = await current.store.query(`SELECT ?o WHERE { GRAPH <${lifecycle.graph}> { <${lifecycle.subject}> <${D}swmCurrentAssertion> ?o } }`);
    return rows.type === 'bindings' ? rows.bindings.map(({ o }) => o) : [];
  };
  /** The next share stops where it tells the other nodes. */
  function holdGossip(agent: DKGAgent) {
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    (agent as any).publishWorkspaceGossip.mockImplementationOnce(async () => { entered(); await wait; });
    return { reached, release };
  }

  return { current, startNode, history, write, share, intent, edit, sharedFirst, publishedFirst, directUpdate, queueOf, lifecycle, bare, kaIdOf, finalize, pointer, holdGossip };
}
