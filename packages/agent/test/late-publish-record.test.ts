import { MockChainAdapter, RpcEndpointsExhaustedError, createRpcTimeoutError, type CanonicalFinalizationReceipt, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { TypedEventBus, buildAuthorAttestationTypedData, contextGraphMetaUri, createOperationContext } from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher, readLocallyTrustedKnowledgeAssetControlEnvelope, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssertionFinalizeResult } from '../src/assertion-finalize-types.js';
import { DKGAgent } from '../src/dkg-agent.js';
import { ConfirmedCatalogObligationErrorV1 } from '../src/confirmed-catalog-obligation-error.js';
import { settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { openPublishWait } from '../src/internal/open-publish-wait.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';

const contextGraphId = 'late';
const name = 'asset';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const kav10Address = `0x${'11'.repeat(20)}`;
const txHash = `0x${'ab'.repeat(32)}`;
const replacedBy = `0x${'ef'.repeat(32)}`;
const MINUTE = 60_000;
const RECORDS = 'urn:dkg:local:unconfirmed-publishes';

/** The chain's answer about the publish transaction is set by each test. */
class PublishChain extends MockChainAdapter {
  answers = new Map<string, PublishTransactionResolution>();
  constructor() { super('mock:31337'); }
  override async getKnowledgeAssetsLifecycleAddress() { return kav10Address; }
  override async resolvePublishTransaction(hash: string): Promise<PublishTransactionResolution> {
    return this.answers.get(hash) ?? { status: 'not-found' };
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

describe('a first publish whose transaction is mined after the wait for it ended', () => {
  let store: OxigraphStore;
  let chain: PublishChain;
  const allocator = makeTestKaNumberAllocator();
  beforeEach(() => { store = new OxigraphStore(); chain = new PublishChain(); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); return store.close(); });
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
      kaNumberAllocator: allocator, writeLocks: new Map(), reconciledKaAuthors: new Set(), localAgents: new Map(),
      eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address,
      getContextGraphOnChainId: async () => '5', invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {},
      publishFromSharedMemory: send, node: { peerId: 'peer' },
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input),
    });
    return { agent: agent as DKGAgent, publisher, send,
      publish: () => (agent as DKGAgent).publishFromFinalizedAssertion(contextGraphId, name),
      history: () => agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address }) };
  }
  let recordsAtSend: number[] = [];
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

  const seal = ({ agent }: { agent: DKGAgent }): Promise<AssertionFinalizeResult> =>
    agent.assertion.finalize(contextGraphId, name, {
      authorAgentAddress: wallet.address,
      authorSignTypedData: async (typed: ReturnType<typeof buildAuthorAttestationTypedData>) => {
        const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    } as never);
  async function sealAndShare(node: { agent: DKGAgent }) {
    const sealed = await seal(node);
    await node.agent.assertion.promote(contextGraphId, name);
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

  async function timedOutPublish({ withPrivatePart = true } = {}) {
    recordsAtSend = [];
    const node = await startNode();
    const { assertion } = node.agent;
    await assertion.create(contextGraphId, name);
    await writeFirst(node, withPrivatePart);
    const sealed = await sealAndShare(node);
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

  it('is recorded by the timer after a restart, without a second transaction', async () => {
    const { sealed } = await timedOutPublish();
    // The transaction was in the store before it was sent.
    expect(recordsAtSend).toEqual([1]);
    const restarted = await startNode();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await settleUnconfirmedPublishes(restarted.agent);
    expect(await restarted.history()).not.toMatchObject({ state: 'published' });

    chain.confirm(sealed);
    await settleUnconfirmedPublishes(restarted.agent);
    await expectRecorded(restarted, sealed);
    // Its access settings are among the node's own, as after a publish in time.
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'ownerOnly', publisherPeerId: 'peer', allowedPeers: [] });
    expect(restarted.send).not.toHaveBeenCalled();
  });

  it.each(['beside', 'instead of'] as const)('takes its access settings from the kept transaction, with others %s them in the metadata', async (place) => {
    const { sealed, ...node } = await timedOutPublish();
    const row = (predicate: string, value: string) => ({ graph: META, subject: sealed.kaUal, predicate: `http://dkg.io/ontology/${predicate}`, object: `"${value}"` });
    const handler = node.agent.getOrCreateFinalizationHandler();
    const write = handler.handleChainReconciledKC.bind(handler);
    const written = vi.spyOn(handler, 'handleChainReconciledKC').mockImplementation(async (...input) => {
      const outcome = await write(...input);
      if (place === 'instead of') await store.deleteByPattern({ graph: META, subject: sealed.kaUal, predicate: 'http://dkg.io/ontology/accessPolicy' });
      await store.insert([row('accessPolicy', 'allowList'), row('allowedPeer', 'peer-x')]);
      return outcome;
    });
    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    expect(written).toHaveBeenCalledOnce();
    await expectRecorded(node, sealed);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'ownerOnly', publisherPeerId: 'peer', allowedPeers: [] });
  });

  it('is recorded and returned when the user publishes again', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'pending-awaiting-confirmation' });
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash,
      message: expect.stringContaining('No second transaction was sent') });

    chain.confirm(sealed);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', ual: sealed.kaUal, kaId: sealed.reservedKaId,
      onChainResult: { txHash, blockNumber: 7 } });
    await expectRecorded(node, sealed);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is recorded when chain reconciliation has already moved its public content to verified memory', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    await reconcile(node, sealed);
    expect(await node.history()).not.toMatchObject({ state: 'published' });

    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'public', publisherPeerId: 'peer', allowedPeers: [] });
  });

  it.each(['is still shared', 'is a draft with other content'])(
    'is recorded as the publish of another node when its own transaction fails later, while it %s', async (own) => {
      const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
      const isEdited = own !== 'is still shared';
      if (isEdited) {
        await reopen(node);
        await edit(node);
      }
      // The version is on the chain, by another transaction. The one of this node still waits.
      chain.confirm(sealed);
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await reconcile(node, sealed);
      await settleUnconfirmedPublishes(node.agent);
      await node.agent['workLifetime'].drain();
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

      chain.answers.set(txHash, { status: 'reverted' });
      await settleUnconfirmedPublishes(node.agent);
      await node.agent['workLifetime'].drain();

      expect(await records()).toEqual([]);
      expect(node.send).toHaveBeenCalledOnce();
      if (isEdited) await expectNextPublishIsUpdate(node, sealed);
      else await expectRecorded(node, sealed);
    });

  it('is not recorded when the transaction carries other content', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.confirm(sealed, new Uint8Array(32).fill(9));
    await settleUnconfirmedPublishes(node.agent);
    await expect(node.publish()).rejects.toThrow('does not match queued seal');
    expect(await node.history()).not.toMatchObject({ state: 'published' });
    expect(await node.publisher.hasSwmShareComplete(contextGraphId, name, wallet.address)).toBe(true);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it.each([['reverted', 0], ['not-found', 2 * MINUTE], ['pending-mempool', 15 * MINUTE]] as const)(
    'can be sent again when the transaction is %s after %i ms, not before', async (status, wait) => {
      const node = await timedOutPublish();
      chain.answers.set(txHash, { status });
      if (wait > 0) {
        later(wait - 5_000);
        await expect(node.publish()).rejects.toThrow(/No second transaction was sent.*publish again after 20/);
        expect(node.send).toHaveBeenCalledOnce();
        vi.useRealTimers();
        later(wait + 5_000);
      }
      await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
      expect(node.send).toHaveBeenCalledTimes(2);
    });

  describe('when an endpoint refuses the transaction for funds', () => {
    const refusal = Object.assign(new Error('insufficient funds for gas * price + value: balance 1, tx cost 2, overshot 1'),
      { code: 'INSUFFICIENT_FUNDS' });
    /** What the chain adapter reports when another endpoint may have taken the transaction before the refusal. */
    const unknownOutcome = new RpcEndpointsExhaustedError(
      `V10 publish broadcast failed on all configured RPC endpoints for tx ${replacedBy}: This operation was aborted`,
      { txHash: replacedBy, mayHaveBeenAccepted: true });

    /** The first publish of the asset was dropped by the chain; the next one signs `hashes` and ends with `error`. */
    async function endedPublish(error: Error, ...hashes: string[]) {
      const node = await timedOutPublish();
      chain.answers.set(txHash, { status: 'reverted' });
      node.send.mockImplementationOnce(async (_graph, _selection, options) => {
        for (const [index, hash] of hashes.entries()) {
          await options!.onPhase?.(`chain:${index === 0 ? 'txsigned' : 'txreplaced'}:tx-${hash}`, 'start');
        }
        throw error;
      });
      await expect(node.publish()).rejects.toBe(error);
      return node;
    }

    it('sends a repeat at once', async () => {
      const node = await endedPublish(refusal, replacedBy);
      expect(await records()).toEqual([]);
      await expect(node.publish()).rejects.toThrow('timed out waiting for a receipt');
      expect(node.send).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['another endpoint may have taken it', unknownOutcome, [replacedBy]],
      ['the publish also sent a speed-up', refusal, [replacedBy, `0x${'01'.repeat(32)}`]],
    ] as const)('still holds a repeat back when %s', async (_case, error, hashes) => {
      const node = await endedPublish(error, ...hashes);
      expect(await records()).toHaveLength(hashes.length);
      await expect(node.publish()).rejects.toThrow('No second transaction was sent');
      expect(node.send).toHaveBeenCalledTimes(2);
    });

    it('still keeps the hash when an earlier publish had signed the same transaction', async () => {
      const node = await timedOutPublish();
      later(3 * MINUTE);
      node.send.mockImplementationOnce(async (_graph, _selection, options) => {
        await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
        throw refusal;
      });
      await expect(node.publish()).rejects.toBe(refusal);
      expect(await records()).not.toEqual([]);
    });
  });

  it('is recorded when the same content was shared again meanwhile', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await reopen(node);
    await sealAndShare(node);
    chain.confirm(sealed);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
  });

  it('is recorded beside a draft that was re-opened meanwhile, whose publish is then an update', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await records()).toEqual([]);
    await expectNextPublishIsUpdate(node, sealed);
  });

  it.each([false, true])('is recorded beside edited content that was shared meanwhile, whose publish is then an update (catalog update fails: %s)', async (catalogFails) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    await reconcile(node, sealed);
    // The transaction itself is not found for a while, so the edited content is shared without waiting for it. That the
    // version is here already is not recorded, as when the store is busy.
    chain.answers.delete(txHash);
    later(3 * MINUTE);
    const record = vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue();
    await sealAndShare(node);
    record.mockRestore();
    chain.confirm(sealed);
    if (catalogFails) failCatalogUpdateOnce(node);

    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
      message: expect.stringContaining('is an update of it') });
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await node.publisher.hasSwmShareComplete(contextGraphId, name, wallet.address)).toBe(true);
    expect(await records()).toHaveLength(catalogFails ? 1 : 0);
    await settleUnconfirmedPublishes(node.agent);
    expect(await records()).toEqual([]);
    await reopen(node);
    await expectNextPublishIsUpdate(node, sealed);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is recorded before edited content gets its number, also while no node knows the transaction', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    await reconcile(node, sealed);
    chain.answers.delete(txHash);
    later(3 * MINUTE);

    await expectNextPublishIsUpdate(node, sealed);

    // It is kept, because only it brings the access settings.
    expect(await records()).toHaveLength(1);
    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    expect(await records()).toEqual([]);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'public', publisherPeerId: 'peer', allowedPeers: [] });
    expect(await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).toMatchObject({ assertionVersion: '2' });
  });

  it.each([
    ['another node publishes it', true],
    ['the timer asks again', false],
  ])('is recorded although its transaction is still open after a quarter of an hour, when %s, and gets its access settings once that is mined', async (_when, isPublishedLate) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    if (isPublishedLate) later(16 * MINUTE);
    await reconcile(node, sealed);
    if (!isPublishedLate) {
      // Its own transaction could still record it, so far.
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      later(16 * MINUTE);
      await settleUnconfirmedPublishes(node.agent);
    }
    expect(await node.history()).toMatchObject({ state: 'published' });
    expect(await records()).toHaveLength(1);

    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, sealed);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'public', publisherPeerId: 'peer', allowedPeers: [] });
  });

  it('is not recorded while a second transaction for it is open, although the first one has failed', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.answers.set(txHash, { status: 'pending-mempool' });
    later(16 * MINUTE);
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
    expect(await records()).toHaveLength(2);
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'reverted' }).set(replacedBy, { status: 'pending-mempool' });
    await reconcile(node, sealed);

    await settleUnconfirmedPublishes(node.agent);
    expect(await records()).toHaveLength(1);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    chain.answers.set(replacedBy, { status: 'reverted' });
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, sealed);
  });

  it.each([['first', txHash, replacedBy], ['second', replacedBy, txHash]])('is not recorded while one of its two transactions is open, although no node knows the %s one', async (_which, unknown, open) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.answers.set(txHash, { status: 'reverted' });
    // The repeat signs that transaction again, and later a faster one in its place.
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
      later(MINUTE);
      await options!.onPhase?.(`chain:txreplaced:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
    chain.confirm(sealed);
    chain.answers.delete(unknown);
    chain.answers.set(open, { status: 'pending-mempool' });
    later(5 * MINUTE);
    await reconcile(node, sealed);

    // Both stay kept: an unknown transaction can turn up again.
    await settleUnconfirmedPublishes(node.agent);
    expect(await records()).toHaveLength(2);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    later(15 * MINUTE);
    await settleUnconfirmedPublishes(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('is recorded before the recovery of its queue job, which then adds its receipt', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    // What the recovery of a job gets. A job keeps no transaction beside itself.
    const recovery = vi.spyOn(node.agent, 'finalizeRecoveredQueuedKnowledgeAssetVmPublish').mockRejectedValueOnce(new Error('stopped'));
    await settleUnconfirmedPublishes(node.agent);
    const [input] = recovery.mock.calls[0]!;
    await store.deleteByPattern({ graph: RECORDS });
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'published' });

    await node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(input);

    await expectRecorded(node, sealed);
    expect(await store.query(`ASK { GRAPH <${META}> { ?asset ?p "${txHash}" } }`)).toMatchObject({ value: true });
  });

  it('holds back edited content, and is recorded once its own content, which that replaced, is shared again', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await reopen(node);
    await edit(node);
    // No node knows the transaction for a while, so newer content is shared. Then it turns up again.
    later(3 * MINUTE);
    await sealAndShare(node);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });

    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
      message: expect.stringContaining('you need your own copy of that content') });
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    expect(await records()).toHaveLength(1);

    await restoreFirst(node, false);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is not recorded while its private part is replaced by that of a newer finalized draft', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await reopen(node);
    await node.agent.assertion.write(contextGraphId, name, { private: { '@id': 'urn:asset', 'urn:more': 'hidden' } } as never);
    later(3 * MINUTE);
    await seal(node);
    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    expect(await records()).toHaveLength(1);

    await node.agent.assertion.promote(contextGraphId, name);
    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
      message: expect.stringContaining('no longer holds the private part') });
    await restoreFirst(node, true);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
    await node.agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
    expect(await node.agent.assertion.queryPrivate(contextGraphId, name)).toHaveLength(1);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is not recorded with a private part that is not its own, though its draft and share are unchanged', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await store.update!(`DELETE { GRAPH ?g { ?s <urn:secret> ?o } } INSERT { GRAPH ?g { ?s <urn:secret> "other" } } WHERE { GRAPH ?g { ?s <urn:secret> ?o } }`);
    chain.confirm(sealed);
    await expect(node.publish()).rejects.toThrow('no longer holds the private part of the published version');
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    expect(await records()).toHaveLength(1);
  });

  it('gives every old transaction a turn when there are more than one turn asks about', async () => {
    const { agent } = await timedOutPublish();
    const found = await store.query(`SELECT ?r WHERE { GRAPH <${RECORDS}> { ?tx <${RECORDS}:record> ?r } }`);
    const first = JSON.parse(Buffer.from((found as { bindings: Record<string, string>[] }).bindings[0]!['r']!.split('"')[1]!, 'base64url').toString());
    const hashes = Array.from({ length: 45 }, (_, index) => `0x${(index + 1).toString(16).padStart(64, '0')}`);
    await store.insert(hashes.flatMap((hash, index) => {
      const record = { ...first, txHash: hash, signedAtMs: Date.now() - 120 * MINUTE + index };
      return [
        { graph: RECORDS, subject: `${RECORDS}:${hash}`, predicate: `${RECORDS}:ual`, object: `"${first.request.kaUal}"` },
        { graph: RECORDS, subject: `${RECORDS}:${hash}`, predicate: `${RECORDS}:record`,
          object: `"${Buffer.from(JSON.stringify(record)).toString('base64url')}"` },
      ];
    }));
    const ask = vi.spyOn(chain, 'resolvePublishTransaction');
    const asked = () => new Set(ask.mock.calls.map(([hash]) => hash));
    await settleUnconfirmedPublishes(agent);
    expect(asked()).toEqual(new Set(hashes.slice(0, 20)));
    for (let turn = 1; turn <= 20; turn++) await settleUnconfirmedPublishes(agent);
    expect(asked()).toEqual(new Set([txHash, ...hashes]));
  });

  it('is sent when its record cannot be written, and the write is tried again', async () => {
    const insert = store.insert.bind(store);
    let failures = 1;
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (quads[0]?.graph === RECORDS && failures-- > 0) throw new Error('store is busy');
      return insert(quads, ...rest);
    });
    await timedOutPublish();
    expect(recordsAtSend).toEqual([0]);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1), { timeout: 4_000 });
  });

  it.each([[1, 'before the send'], [2, 'beside the send']])('is kept when the first reads of what it publishes fail (%i), %s', async (failures) => {
    const read = vi.spyOn(DKGAgent.prototype, 'resolveFinalizedAssertionVmPublishIntent');
    for (let i = 0; i < failures; i++) read.mockRejectedValueOnce(new Error('store is busy'));
    const { sealed, ...node } = await timedOutPublish();
    expect(recordsAtSend).toEqual([failures === 1 ? 1 : 0]);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1), { timeout: 4_000 });
    chain.confirm(sealed);
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is not kept with content that is not the one it carries', async () => {
    const read = vi.spyOn(DKGAgent.prototype, 'resolveFinalizedAssertionVmPublishIntent');
    const other = { sealMerkleRoot: `0x${'99'.repeat(32)}` } as Awaited<ReturnType<DKGAgent['resolveFinalizedAssertionVmPublishIntent']>>;
    read.mockRejectedValueOnce(new Error('store is busy')).mockResolvedValue(other);
    await timedOutPublish();
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(await records()).toEqual([]);
  });

  it('is sent after five seconds when the write of its record hangs', async () => {
    const insert = store.insert.bind(store);
    let release = () => {};
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (quads[0]?.graph === RECORDS) {
        await new Promise<void>(resolve => { release = resolve; });
      }
      return insert(quads, ...rest);
    });
    const started = performance.now();
    await timedOutPublish();
    expect(performance.now() - started).toBeGreaterThan(4_900);
    expect(recordsAtSend).toEqual([0]);
    release();
    await vi.waitFor(async () => expect(await records()).toHaveLength(1));
  }, 15_000);

  it('leaves no record of the transactions it replaced', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'reverted' });
    node.send.mockImplementationOnce(async (_graph, _selection, options) => {
      await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
      await options!.onPhase?.(`chain:txreplaced:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError('timed out', { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
    expect(await records()).toHaveLength(2);
    chain.answers.delete(txHash);
    chain.confirm(sealed, sealed.merkleRoot, replacedBy);
    await expect(node.publish()).resolves.toMatchObject({ onChainResult: { txHash: replacedBy } });
    await expectRecorded(node, sealed);
  });

  it('is asked about once when a timer turn starts before the last one ended', async () => {
    const { agent } = await timedOutPublish();
    const ask = vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce(async () => {
      await settleUnconfirmedPublishes(agent);
      return { status: 'pending-mempool' };
    });
    await settleUnconfirmedPublishes(agent);
    expect(ask).toHaveBeenCalledOnce();
  });

  it('is left alone until the publish of the asset ended', async () => {
    const node = await timedOutPublish();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    later(16 * MINUTE);
    let end = () => {};
    const open = new Promise<void>(resolve => { end = resolve; });
    node.send.mockImplementationOnce(async () => { await open; throw new Error('ended'); });
    const publish = node.publish().catch((error: Error) => error.message);
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
    const ask = vi.spyOn(chain, 'resolvePublishTransaction');
    await settleUnconfirmedPublishes(node.agent);
    expect(ask).not.toHaveBeenCalled();
    end();
    expect(await publish).toBe('ended');
    await settleUnconfirmedPublishes(node.agent);
    expect(ask).toHaveBeenCalledOnce();
  });

  describe('when a second request for the asset arrives while the first one still publishes', () => {
    /** The first request has begun to send; `end` lets it go on with `outcome`. */
    async function publishing(outcome: () => Promise<never>) {
      const node = await startNode();
      await node.agent.assertion.create(contextGraphId, name);
      await writeFirst(node, false);
      const sealed = await sealAndShare(node);
      let end = () => {};
      const open = new Promise<void>(resolve => { end = resolve; });
      node.send.mockImplementation(async () => { await open; return outcome(); });
      const first = node.publish();
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledOnce());
      return { ...node, sealed, first, end };
    }

    it('gives the second one the result of the first, and sends one transaction', async () => {
      const onChainResult = { txHash, blockNumber: 7, batchId: 1n };
      const node = await publishing(async () => ({ status: 'confirmed', kaId: 1n, ual: 'did:dkg:x', kaManifest: [], onChainResult }) as never);
      const clear = vi.spyOn(node.publisher, 'clearRemainingSharedMemory').mockResolvedValue(undefined as never);
      const second = node.agent.publishFromFinalizedAssertion(contextGraphId, name, { clearSharedMemoryAfter: true });
      node.end();
      const results = await Promise.all([node.first, second]);
      for (const result of results) expect(result).toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
      expect(node.send).toHaveBeenCalledOnce();
      // Asked for by the second request only.
      expect(clear).toHaveBeenCalledOnce();
    });

    it('gives the second one the error of the first, after which a new request sends again', async () => {
      const node = await publishing(async () => { throw new Error('refused'); });
      const second = node.publish();
      node.end();
      await expect(node.first).rejects.toThrow('refused');
      await expect(second).rejects.toThrow('refused');
      expect(node.send).toHaveBeenCalledOnce();
      await expect(node.publish()).rejects.toThrow('refused');
      expect(node.send).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['epochs', () => ({ publishEpochs: 12 })],
      ['pricing', () => ({ pricingPolicy: 'full-content' as const })],
      ['publisher identity', () => ({ publisherNodeIdentityIdOverride: 5n })],
      ['wallet', (node: { publisher: DKGPublisher }) => ({ publisherOverride: Object.create(node.publisher) as DKGPublisher })],
    ])('asks the second one to try again when it names another %s', async (_, options) => {
      const node = await publishing(async () => { throw new Error('refused'); });
      await expect(node.agent.publishFromFinalizedAssertion(contextGraphId, name, options(node)))
        .rejects.toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' });
      const same = node.agent.publishFromFinalizedAssertion(contextGraphId, name);
      node.end();
      for (const request of [node.first, same]) await expect(request).rejects.toThrow('refused');
      expect(node.send).toHaveBeenCalledOnce();
    });

    it('asks the second one to try again when the content is another by then', async () => {
      const node = await publishing(async () => { throw new Error('refused'); });
      await reopen(node);
      await edit(node);
      const { timeoutMs } = openPublishWait;
      openPublishWait.timeoutMs = 0;
      await expect(sealAndShare(node)).rejects.toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS',
        message: expect.stringContaining('Nothing was changed') });
      openPublishWait.timeoutMs = timeoutMs;
      expect(node.send).toHaveBeenCalledOnce();
      node.end();
      await expect(node.first).rejects.toThrow('refused');
    });
  });

  it('leaves an asset alone while its own publish still waits', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'reverted' });
    node.send.mockImplementationOnce(async (_graph, _selection, options) => {
      await options!.onPhase?.(`chain:txreplaced:tx-${txHash}`, 'start');
      chain.confirm(sealed);
      await settleUnconfirmedPublishes(node.agent);
      throw new Error((await node.history())!.state);
    });
    await expect(node.publish()).rejects.not.toThrow('published');
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, sealed);
  });

  describe('and a queued publish of the same content', () => {
    const queued = ({ agent }: { agent: DKGAgent }) => agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name);
    /** What the queue asks before it prepares a publish. */
    const preflight = async (node: { agent: DKGAgent }, request?: Awaited<ReturnType<typeof queued>>) =>
      node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(request ?? await queued(node));
    const waits = { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' };

    it('is finished by its job when the transaction is mined after ten minutes', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.answers.set(txHash, { status: 'pending-mempool' });
      const start = 1_000_000;
      let now = start;
      const queue = new TripleStoreAsyncLiftPublisher(store, { now: () => now, rand: () => 0.5, knowledgeAssetVmPublishHandler: {
        preflight: async ({ request }) => node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
        execute: async () => { throw new Error('nothing may be sent'); },
      } });
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(await queued(node));
      while (now < start + 600_000) {
        const job = await queue.processNext('wallet');
        expect(job).toMatchObject({ jobId, status: 'failed', failure: { code: 'workspace_unavailable' }, retries: { retryCount: 0 } });
        now = job!.timestamps.nextRetryAt!;
      }
      chain.confirm(sealed);
      expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'finalized' });
      await expectRecorded(node, sealed);
    });

    it('waits while the transaction is open, and finds the asset published once it is mined', async () => {
      const { sealed, ...node } = await timedOutPublish();
      const request = await queued(node);
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await expect(preflight(node, request)).rejects.toMatchObject({ ...waits, message: expect.stringContaining(txHash) });
      vi.spyOn(chain, 'resolvePublishTransaction').mockRejectedValueOnce(new Error('no answer'));
      await expect(preflight(node, request)).rejects.toMatchObject(waits);
      chain.confirm(sealed);
      await expect(preflight(node, request)).resolves.toEqual({ action: 'noop', reason: 'already-published' });
      await expectRecorded(node, sealed);
    });

    it('finds the asset published when only its catalog update is still open', async () => {
      const { sealed, ...node } = await timedOutPublish();
      const request = await queued(node);
      chain.confirm(sealed);
      const finalize = node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish.bind(node.agent);
      node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish = async (input) => {
        await finalize(input);
        throw Object.assign(Object.create(ConfirmedCatalogObligationErrorV1.prototype), { message: 'catalog' });
      };
      await expect(preflight(node, request)).resolves.toMatchObject({ action: 'noop' });
    });

    it('is sent when the transaction was refused by the chain', async () => {
      const node = await timedOutPublish();
      chain.answers.set(txHash, { status: 'reverted' });
      await expect(preflight(node)).resolves.toEqual({ action: 'execute' });
    });

    it('is out of date when the mined transaction carried other content', async () => {
      const { sealed, ...node } = await timedOutPublish();
      await reopen(node);
      await edit(node);
      later(3 * MINUTE);
      await sealAndShare(node);
      const request = await queued(node);
      chain.confirm(sealed);
      await expect(preflight(node, request)).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    });

    it('waits while a publish without a job runs, before and after its preflight', async () => {
      const node = await timedOutPublish();
      const request = await queued(node);
      chain.answers.set(txHash, { status: 'reverted' });
      let end = () => {};
      const open = new Promise<void>(resolve => { end = resolve; });
      node.send.mockImplementationOnce(async () => { await open; throw new Error('ended'); });
      const direct = node.publish().catch((error: Error) => error.message);
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
      await expect(preflight(node, request)).rejects.toMatchObject(waits);
      await expect(node.agent.publishQueuedKnowledgeAssetVmPublish(request, {} as never)).rejects.toMatchObject(waits);
      end();
      expect(await direct).toBe('ended');
      await expect(preflight(node, request)).resolves.toEqual({ action: 'execute' });
    });

    it('holds back a publish without a job while it runs, and while its transaction is open', async () => {
      const node = await timedOutPublish();
      const request = await queued(node);
      chain.answers.set(txHash, { status: 'reverted' });
      const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
        execute: async ({ request: job, publishOptions }) => {
          await node.agent.publishQueuedKnowledgeAssetVmPublish(job, { get quads(): never { throw new Error('prepared'); } } as never)
            .catch((error: Error) => { expect(error.message).toBe('prepared'); });
          await publishOptions.onBeforeBroadcast!({ txHash: replacedBy, nonce: 1, operationKind: 'create' } as never);
          throw new Error('timed out');
        },
      } });
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(request);

      // While the queue prepares its publish.
      let end = () => {};
      const open = new Promise<void>(resolve => { end = resolve; });
      const running = node.agent.publishQueuedKnowledgeAssetVmPublish.bind(node.agent);
      vi.spyOn(chain, 'getKnowledgeAssetsLifecycleAddress').mockImplementationOnce(async () => { await open; return kav10Address; });
      const preparing = running(request, { quads: [] } as never).catch(() => 'over');
      await expect(node.publish()).rejects.toMatchObject(waits);
      end();
      expect(await preparing).toBe('over');

      expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'broadcast' });
      await expect(node.publish()).rejects.toMatchObject({ code: 'LIFT_JOB_PENDING_CHAIN_PROOF', existingJobId: jobId, retryable: true });
      expect(node.send).toHaveBeenCalledOnce();
    });
  });

  describe('before its content is replaced', () => {
    it('is recorded with that content once it is mined, so what follows is an update', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.confirm(sealed);
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(true);
      await expectRecorded(node, sealed);
      await node.publisher.assertionReopenEmpty(contextGraphId, name, wallet.address);
      await edit(node);
      await expectNextPublishIsUpdate(node, sealed);
      expect(node.send).toHaveBeenCalledOnce();
    });

    it.each([['pending-mempool', 60 * MINUTE], ['pending-awaiting-confirmation', 60 * MINUTE], ['not-found', MINUTE]] as const)(
      'keeps the content while the transaction is %s after %i ms', async (status, wait) => {
        const { sealed, ...node } = await timedOutPublish();
        chain.answers.set(txHash, { status });
        later(wait);
        await expect(node.agent.settleOpenPublish(sealed.kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash,
          message: expect.stringContaining('keeps its content for now') });
        expect(await records()).toHaveLength(1);
      });

    it.each([['reverted', 0], ['not-found', 3 * MINUTE]] as const)(
      'may be replaced when the transaction is %s after %i ms', async (status, wait) => {
        const { sealed, ...node } = await timedOutPublish();
        chain.answers.set(txHash, { status });
        later(wait);
        await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(false);
      });

    it('keeps the content while the chain gives no answer, or the mined transaction cannot be recorded yet', async () => {
      const { sealed, ...node } = await timedOutPublish();
      const ask = vi.spyOn(chain, 'resolvePublishTransaction').mockRejectedValueOnce(new Error('no endpoint answers'));
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).rejects.toThrow('no endpoint answers');
      ask.mockRestore();
      chain.confirm(sealed, new Uint8Array(32).fill(9));
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).rejects.toThrow('is not recorded as published yet');
      expect(await records()).toHaveLength(1);
    });

    it('may be replaced when only the catalog update is open, which stays with the timer', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.confirm(sealed);
      failCatalogUpdateOnce(node);
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(true);
      expect(await node.history()).toMatchObject({ state: 'published' });
      expect(await records()).toHaveLength(1);
      await settleUnconfirmedPublishes(node.agent);
      await expectRecorded(node, sealed);
    });

    it('asks no chain when no transaction is open, and no store once that is known', async () => {
      const { sealed, ...node } = await timedOutPublish();
      await store.dropGraph(RECORDS);
      const ask = vi.spyOn(chain, 'resolvePublishTransaction');
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(false);
      await settleUnconfirmedPublishes(node.agent);
      const query = vi.spyOn(store, 'query');
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(false);
      expect(query).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    });

    it('finds the open transaction also while a timer turn reads the records', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.answers.set(txHash, { status: 'pending-mempool' });
      const query = store.query.bind(store);
      let during: Promise<unknown> | undefined;
      vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
        during = node.agent.settleOpenPublish(sealed.kaUal).catch((error: { code?: string }) => error.code);
        await during;
        return query(...args);
      });
      await settleUnconfirmedPublishes(node.agent);
      expect(await during).toBe('RPC_TIMEOUT');
    });
  });

  describe('when the node stopped before it marked the confirmed asset', () => {
    const forget = () => vi.spyOn(store, 'deleteByPatternWithoutCount');
    /** The published copy and its record are written; the record of the transaction is still there. */
    async function confirmedNotMarked() {
      const { sealed, ...first } = await timedOutPublish({ withPrivatePart: false });
      chain.confirm(sealed);
      await reconcile(first, sealed);
      expect(await first.history()).toMatchObject({ state: 'promoted' });
      expect(await records()).toHaveLength(1);
      return { ...await startNode(), sealed };
    }

    it('drops the record with the mark', async () => {
      const { sealed, ...node } = await confirmedNotMarked();
      const ask = vi.spyOn(chain, 'resolvePublishTransaction');
      await expect(node.agent.finishConfirmedPublish(contextGraphId, name)).resolves.toBe(true);
      await expectRecorded(node, sealed);
      expect(ask).not.toHaveBeenCalled();
    });

    /** The first version is marked, but its record stays. Then the second version is published. */
    async function replacedWithRecordLeft() {
      const { sealed, ...node } = await confirmedNotMarked();
      const remove = store.deleteByPatternWithoutCount.bind(store);
      const fault = forget().mockImplementation(async (pattern, ...rest) => {
        if (pattern.graph === RECORDS) throw new Error('store is busy');
        return remove(pattern, ...rest);
      });
      await expect(node.agent.finishConfirmedPublish(contextGraphId, name)).resolves.toBe(true);
      fault.mockRestore();
      await node.publisher.assertionReopenEmpty(contextGraphId, name, wallet.address);
      await edit(node);
      const second = await sealAndShare(node);
      const snapshot = { latestRoot: ethers.hexlify(second.merkleRoot), rootCount: 2n, latestAuthor: wallet.address,
        latestPublisher: wallet.address, blockNumber: 9 };
      const onChain = (value: Partial<typeof snapshot> | null) => {
        chain.readKnowledgeAssetVersionSnapshot = async () => value && { ...snapshot, ...value };
      };
      onChain({});
      chain.getMerkleRootCount = async () => 2n;
      chain.getLatestMerkleRoot = async () => second.merkleRoot;
      await reconcile(node, second);
      await expect(node.agent.finishConfirmedPublish(contextGraphId, name)).resolves.toBe(true);
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(second.merkleRoot).slice(2) });
      expect(await records()).toHaveLength(1);
      const { info } = node.agent['log'] as unknown as { info: ReturnType<typeof vi.fn> };
      const dropped = () => info.mock.calls.filter(([, line]) => String(line).includes('is no longer kept'));
      return { ...node, sealed, second, onChain, dropped };
    }

    it('drops a record that stayed once a newer version is published, with one line in the log', async () => {
      const { agent, history, dropped, second } = await replacedWithRecordLeft();
      const finalize = vi.spyOn(agent, 'finalizeRecoveredQueuedKnowledgeAssetVmPublish');
      await settleUnconfirmedPublishes(agent);
      expect(await records()).toEqual([]);
      expect(finalize).not.toHaveBeenCalled();
      await settleUnconfirmedPublishes(agent);
      expect(dropped()).toHaveLength(1);
      expect(await history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(second.merkleRoot).slice(2) });
    });

    it.each([
      ['has only the first version', { rootCount: 1n }],
      ['names other content', { latestRoot: `0x${'99'.repeat(32)}` }],
      ['gives no answer', null],
    ])('keeps the record while the chain %s', async (_case, answer) => {
      const { agent, dropped, onChain } = await replacedWithRecordLeft();
      onChain(answer);
      await settleUnconfirmedPublishes(agent);
      expect(await records()).toHaveLength(1);
      expect(dropped()).toEqual([]);
    });

    it('keeps the record while the node names other content without a newer version of its own', async () => {
      const { agent, dropped, sealed } = await replacedWithRecordLeft();
      await store.deleteByPattern({ subject: sealed.kaUal, predicate: 'http://dkg.io/ontology/assertionVersion' });
      await settleUnconfirmedPublishes(agent);
      expect(await records()).toHaveLength(1);
      expect(dropped()).toEqual([]);
    });
  });
});
