import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { TypedEventBus, buildAuthorAttestationTypedData, contextGraphMetaUri, createOperationContext } from '@origintrail-official/dkg-core';
import { readLocallyTrustedKnowledgeAssetControlEnvelope } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { AssertionFinalizeResult } from '../../src/assertion-finalize-types.js';
import type { DKGAgent } from '../../src/dkg-agent.js';
import { ConfirmedCatalogObligationErrorV1 } from '../../src/confirmed-catalog-obligation-error.js';
import { NamedKaRecoveryPendingLog } from '../../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './ka-allocator.js';
import { createPromotionAgentForTest } from './promotion-agent.js';
import { stopWork } from './timer-turn.js';

export const contextGraphId = 'late';
export const name = 'asset';
export const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
export const kav10Address = `0x${'11'.repeat(20)}`;
export const txHash = `0x${'ab'.repeat(32)}`;
export const replacedBy = `0x${'ef'.repeat(32)}`;
export const MINUTE = 60_000;
/** A wait in a test: with a store on a server, each step before it takes longer. */
export const WAIT_MS = 10_000;
export const RECORDS = 'urn:dkg:local:unconfirmed-publishes';

/** The chain's answer about the publish transaction is set by each test. */
export class PublishChain extends MockChainAdapter {
  answers = new Map<string, PublishTransactionResolution>();
  constructor() { super('mock:31337'); }
  override async getKnowledgeAssetsLifecycleAddress() { return kav10Address; }
  override async resolvePublishTransaction(hash: string): Promise<PublishTransactionResolution> {
    return this.answers.get(hash) ?? { status: 'not-found' };
  }
  /** As the adapter: a mined transaction that published nothing, and is no update either, is "rejected" here. */
  override async resolveCanonicalFinalizationReceipt(...input: Parameters<MockChainAdapter['resolveCanonicalFinalizationReceipt']>) {
    return this.answers.get(input[0])?.status === 'unrecognized' ? { status: 'rejected' as const } : super.resolveCanonicalFinalizationReceipt(...input);
  }
  /** The transaction is mined and final, and the asset exists on chain with `merkleRoot`. */
  confirm(asset: AssertionFinalizeResult, merkleRoot = asset.merkleRoot, hash = txHash) {
    const kaId = asset.reservedKaId!;
    const receipt: CanonicalFinalizationReceipt = {
      txHash: hash, blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot,
      publisherAddress: wallet.address, authorAddress: wallet.address, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId,
    };
    this.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: 1n,
      latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 7 });
    this.getMerkleRootCount = async () => 1n;
    this.getLatestMerkleRoot = async () => merkleRoot;
    this.getLatestMerkleRootAuthor = async () => wallet.address;
    this.getKAContextGraphId = async () => 5n;
    this.isContextGraphActiveOnChain = async () => true;
    this.getContextGraphAccessPolicy = async () => 0;
    this.answers.set(hash, { status: 'confirmed', publish: { ...receipt, blockTimestamp: 0 }, canonicalReceipt: receipt });
  }
}

/**
 * A first publish whose wait for the receipt ends before its transaction is mined. For the top of a `describe`: each of
 * its tests gets a new store and chain, and the real clock. Take `store` and `chain` from it in a `beforeEach`.
 */
export function latePublishFixture() {
  let store: OxigraphStore;
  let chain: PublishChain;
  const allocator = makeTestKaNumberAllocator();
  const started: DKGAgent[] = [];
  beforeEach(() => { store = new OxigraphStore(); chain = new PublishChain(); });
  afterEach(async () => { await stopWork(started); vi.restoreAllMocks(); vi.useRealTimers(); await store.close(); });
  const later = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

  /** A node process over the same store. Its publish signs `txHash`, then the wait for the receipt ends. */
  async function startNode() {
    const { agent, publisher } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
    const send = vi.fn(async (...[, , options]: Parameters<DKGAgent['publishFromSharedMemory']>): Promise<never> => {
      // The contract refuses a second mint of the asset's id.
      if (chain.answers.get(txHash)?.status === 'confirmed') throw new Error('KaIdAlreadyMinted');
      await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
      recordsAtSend.push((await records()).length);
      throw createRpcTimeoutError(`tx ${txHash} timed out waiting for a receipt`, { txHash });
    });
    Object.assign(agent, {
      kaNumberAllocator: allocator, reconciledKaAuthors: new Set(), localAgents: new Map(), workspaceOwnedEntities: new Map(),
      eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address,
      getContextGraphOnChainId: async () => '5', invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {},
      publishFromSharedMemory: send, node: { peerId: 'peer' },
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input),
    });
    started.push(agent as DKGAgent);
    return { agent: agent as DKGAgent, publisher, send,
      publish: (asset = name) => (agent as DKGAgent).publishFromFinalizedAssertion(contextGraphId, asset),
      history: (asset = name) => agent.assertion.history(contextGraphId, asset, { agentAddress: wallet.address }) };
  }
  /** How many records there were at each send. */
  const recordsAtSend: number[] = [];
  const records = async () => {
    const found = await store.query(`SELECT ?tx WHERE { GRAPH <${RECORDS}> { ?tx <${RECORDS}:record> ?r } }`);
    return found.type === 'bindings' ? found.bindings : [];
  };

  const META = contextGraphMetaUri(contextGraphId);
  /** The access settings that this node keeps as its own for the published version. */
  async function ownSettings(ual: string) {
    const rows = await store.query(`CONSTRUCT { <${ual}> ?p ?o } WHERE { GRAPH <${META}> { <${ual}> ?p ?o } }`);
    return readLocallyTrustedKnowledgeAssetControlEnvelope(store, META, ual, rows.type === 'quads' ? rows.quads : []);
  }

  const seal = ({ agent }: { agent: DKGAgent }, asset = name): Promise<AssertionFinalizeResult> =>
    agent.assertion.finalize(contextGraphId, asset, {
      authorAgentAddress: wallet.address,
      authorSignTypedData: async (typed: ReturnType<typeof buildAuthorAttestationTypedData>) => {
        const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    } as never);
  async function sealAndShare(node: { agent: DKGAgent }, asset = name) {
    const sealed = await seal(node, asset);
    await node.agent.assertion.promote(contextGraphId, asset);
    return sealed;
  }
  const reopen = ({ agent }: { agent: DKGAgent }) =>
    agent.assertion.pullFrom(contextGraphId, name, 'swm', { onConflict: 'replace' });
  const writeFirst = ({ agent }: { agent: DKGAgent }, withPrivatePart: boolean) =>
    agent.assertion.write(contextGraphId, name, { public: { '@id': 'urn:asset', 'urn:label': 'first' },
      ...(withPrivatePart ? { private: { '@id': 'urn:asset', 'urn:secret': 'hidden' } } : {}) } as never);
  /** The steps the answer to an edited asset names. */
  async function restoreFirst(node: { agent: DKGAgent }, withPrivatePart: boolean) {
    await reopen(node);
    await node.agent.assertion.discard(contextGraphId, name);
    // `wm/write` does this itself for a discarded asset.
    await node.agent.assertion.create(contextGraphId, name);
    await writeFirst(node, withPrivatePart);
    await sealAndShare(node);
  }
  const edit = ({ agent }: { agent: DKGAgent }) =>
    agent.assertion.write(contextGraphId, name, { public: { '@id': 'urn:asset', 'urn:label': 'second' } } as never);

  /** The chain sweep finds the asset by itself and moves its public content to verified memory. */
  const reconcile = async ({ agent }: { agent: DKGAgent }, sealed: AssertionFinalizeResult) => {
    await expect(agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
      contextGraphId, onChainCgId: '5', ual: sealed.kaUal, merkleRoot: sealed.merkleRoot, publisherAddress: wallet.address,
      kaId: sealed.reservedKaId!, batchId: sealed.reservedKaId!, versionBlock: 7, authorAddress: wallet.address,
    }, createOperationContext('system'))).resolves.toBe('promoted');
    await agent['workLifetime'].drain();
  };

  /** The newer draft is numbered as the second version, and the node plans its publish as an update. */
  async function expectNextPublishIsUpdate(node: { agent: DKGAgent }, first: AssertionFinalizeResult) {
    const second = await sealAndShare(node);
    expect(second.merkleRoot).not.toEqual(first.merkleRoot);
    expect(await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).toMatchObject({
      assertionVersion: '2', kaUal: first.kaUal, sealMerkleRoot: ethers.hexlify(second.merkleRoot),
      vmCurrentAssertion: ethers.hexlify(first.merkleRoot).slice(2) });
  }

  async function sharedAsset({ withPrivatePart = true } = {}) {
    recordsAtSend.length = 0;
    const node = await startNode();
    await node.agent.assertion.create(contextGraphId, name);
    await writeFirst(node, withPrivatePart);
    return { ...node, sealed: await sealAndShare(node) };
  }

  async function timedOutPublish(options?: { withPrivatePart?: boolean }) {
    const { sealed, ...node } = await sharedAsset(options);
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    return { ...node, sealed };
  }

  async function expectRecorded({ history, publisher }: Awaited<ReturnType<typeof startNode>>, sealed: AssertionFinalizeResult) {
    expect(await history()).toMatchObject({ state: 'published', memoryLayer: 'VM',
      vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await publisher.hasSwmShareComplete(contextGraphId, name, wallet.address)).toBe(false);
    expect(await records()).toEqual([]);
  }

  /** The next recovery records the asset, and only its catalog update fails. */
  function failCatalogUpdateOnce({ agent }: { agent: DKGAgent }) {
    const record = vi.spyOn(agent, 'finalizeRecoveredQueuedKnowledgeAssetVmPublish');
    const finalize = Object.getPrototypeOf(agent).finalizeRecoveredQueuedKnowledgeAssetVmPublish;
    record.mockImplementationOnce(async (input) => {
      await finalize.call(agent, input);
      throw new ConfirmedCatalogObligationErrorV1({} as never, undefined, new Error('catalog is busy'));
    });
  }

  return {
    get store() { return store; }, get chain() { return chain; },
    later, startNode, recordsAtSend, records, META, ownSettings, seal, sealAndShare, reopen,
    writeFirst, restoreFirst, edit, reconcile, expectNextPublishIsUpdate, sharedAsset, timedOutPublish, expectRecorded, failCatalogUpdateOnce,
  };
}
