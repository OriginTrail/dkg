import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type CanonicalFinalizationReceiptReadOptions, type CanonicalFinalizationReceiptResolution, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { MemoryLayer, TypedEventBus, buildUpdateAuthorAttestationTypedData, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, decodeAccessResponse, ed25519Sign, encodeAccessRequest, generateEd25519Keypair, knowledgeAssetLayerGraphUri, startWriteAnswerDeadline, withWriteAnswerClock } from '@origintrail-official/dkg-core';
import { AccessHandler, TripleStoreAsyncLiftPublisher, generateGraphKnowledgeAssetMetadata, generateSubGraphRegistration, resolveKnowledgeAssetWorkspaceHead, type UpdateOptions } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { keepPrivatePartOfDraft } from '../src/internal/draft-beside-update.js';
import { openPublishWait, waitForOpenPublish } from '../src/internal/open-publish-wait.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';

const contextGraphId = 'share-during-publish';
const name = 'asset';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const contract = `0x${'11'.repeat(20)}`;
const MINUTE = 60_000;
const realNow = Date.now.bind(Date);
const hashOf = (send: number) => `0x${send.toString(16).padStart(64, '0')}`;
const inProgress = { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS', retryable: true, message: expect.stringContaining('Nothing was changed') };

const runWithTimeLeft = <T>(ms: number, run: () => Promise<T>) => withWriteAnswerClock({}, () => { startWriteAnswerDeadline(ms); return run(); });

/** What the queue hands over once it finds the transaction mined. */
const recoveryOf = (request: { sealMerkleRoot: string; kaUal?: string }, jobId: string, kaId: bigint) => ({
  walletId: 'wallet', request, job: { jobId, status: 'broadcast' }, lookup: { operationKind: 'create', txHash: hashOf(1) },
  recovery: {
    inclusion: { txHash: hashOf(1), blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}` },
    finalization: { mode: 'published', txHash: hashOf(1), ual: request.kaUal, batchId: `${kaId}`, startKAId: `${kaId}`, endKAId: `${kaId}`,
      publisherAddress: wallet.address },
    publishProof: { merkleRoot: request.sealMerkleRoot, authorAddress: wallet.address, txIndex: 0, operationKind: 'create' },
  },
});

/** A transaction is signed, and then waits for `mined`. Without a result in time the node stops waiting for it. */
class Chain extends MockChainAdapter {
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
  /** The first transaction, which made the asset, is mined after the node stopped waiting for it. */
  mineFirst(merkleRoot: Uint8Array, kaId: bigint) {
    const receipt: CanonicalFinalizationReceipt = { txHash: hashOf(1), blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot,
      publisherAddress: wallet.address, authorAddress: wallet.address, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId };
    this.has(merkleRoot, 1n);
    this.answers.set(hashOf(1), { status: 'confirmed', publish: { ...receipt, blockTimestamp: 0 }, canonicalReceipt: receipt });
  }
}

describe('content that is shared while a publish of the same asset is open', () => {
  let store: OxigraphStore;
  let chain: Chain;
  const allocator = makeTestKaNumberAllocator();
  const { timeoutMs, askEveryMs } = openPublishWait;
  beforeEach(() => { store = new OxigraphStore(); chain = new Chain(); openPublishWait.askEveryMs = 20; });
  afterEach(() => { vi.restoreAllMocks(); Object.assign(openPublishWait, { timeoutMs, askEveryMs }); return store.close(); });
  /** The clock goes on from there. */
  const later = (ms: number) => { const ahead = Date.now() + ms - realNow(); vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead); };

  /** A node process over the same store. The lifecycle locks are those of the publisher, as on a node. */
  async function startNode() {
    // What a publish still writes after its test must not reach the store of the next one.
    const own = store;
    const { agent, publisher } = await createPromotionAgentForTest(own, { agentAddress: wallet.address, peerId: 'peer', chain });
    delete agent.prepareAtomicAssertionShare;
    Object.assign(agent, {
      kaNumberAllocator: allocator, reconciledKaAuthors: new Set(),
      localAgents: new Map([[wallet.address, { mode: 'custodial', privateKey: wallet.privateKey }]]),
      eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address, _resolveInlineEncryption: async () => ({}),
      createV10UpdateACKProvider: () => undefined, createV10ACKProvider: () => undefined, node: { peerId: 'peer' }, getContextGraphOnChainId: async () => '5',
      invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {}, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => applyPublishedNamedKaVmLifecycle(own, input),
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
        return { kaId: reservedKaId, ual, status: 'confirmed', kaManifest: [], onChainResult: { txHash, blockNumber: 7, batchId: reservedKaId, publisherAddress: wallet.address } };
      },
    });
    return agent as DKGAgent;
  }
  const history = (agent: DKGAgent) => agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address });
  const write = (agent: DKGAgent, label: string, withPrivatePart = true) => agent.assertion.write(contextGraphId, name, {
    public: { '@id': 'urn:asset', 'urn:label': label }, ...(withPrivatePart ? { private: { '@id': 'urn:asset', 'urn:secret': `secret ${label}` } } : {}),
  } as never);
  const share = (agent: DKGAgent) => agent.assertion.promote(contextGraphId, name, { authorAgentAddress: wallet.address } as never);
  /** The sealed content as the publish takes it. */
  const intent = (agent: DKGAgent) => agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name);
  const secretsOf = async (ual: string, version: string) => (await new PrivateContentStore(store, new GraphManager(store))
    .getKnowledgeAssetPrivateTriples(contextGraphId, createGraphKnowledgeAssetScope(ual, version))).map(({ object }) => object);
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
    chain.has(ethers.getBytes((await intent(agent)).sealMerkleRoot), 1n);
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
    return send(ethers.getBytes(/yielded (0x[0-9a-f]{64})/.exec(refusal.message)![1]!));
  }
  const queueOf = (agent: DKGAgent, execute?: (hooks: any) => Promise<never>) => new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
    preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
    execute: ({ request, publishOptions }) => execute ? execute(publishOptions) : agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
  } });

  const lanes = {
    'a first publish': async () => { const agent = await sharedFirst(); return { agent, version: 1, send: () => agent.publishFromFinalizedAssertion(contextGraphId, name) }; },
    'an update by name': async () => {
      const agent = await publishedFirst();
      await edit(agent, 'sent', 'vm');
      await share(agent);
      return { agent, version: 2, send: () => agent.publishFromFinalizedAssertion(contextGraphId, name) };
    },
    'a queued update': async () => {
      const agent = await publishedFirst();
      await edit(agent, 'sent', 'vm');
      await share(agent);
      const queue = queueOf(agent);
      await queue.enqueueKnowledgeAssetVmPublish(await intent(agent));
      return { agent, version: 2, send: () => queue.processNext('wallet') };
    },
    'a direct update': async () => {
      const agent = await publishedFirst();
      const { reservedUal, kaNumber } = (await history(agent))!;
      expect(reservedUal).toEqual(expect.any(String));
      return { agent, version: 2, send: () => directUpdate(agent, BigInt(wallet.address) << 96n | BigInt(kaNumber!), 'sent') };
    },
  };
  /** Begin to publish, and stop where the transaction is sent and not mined. */
  async function publishing(lane: keyof typeof lanes) {
    const { agent, version, send } = await lanes[lane]();
    let mine = (_inTime: boolean) => {};
    chain.mined = new Promise((resolve) => { mine = resolve; });
    const before = chain.sent.length;
    const result = send().catch((error: Error) => error);
    await vi.waitFor(() => expect(chain.sent).toHaveLength(before + 1), 5_000);
    return { agent, version, result, mine, ual: (await history(agent))!.reservedUal! };
  }

  it.each(Object.keys(lanes) as (keyof typeof lanes)[])('beside %s waits for it and gets the number after it, with its own private part', async (lane) => {
    const { agent, version, result, mine, ual } = await publishing(lane);
    await edit(agent, 'new', lane === 'a direct update' ? 'vm' : 'swm');
    const shared = share(agent);
    let isOver = false;
    void shared.finally(() => { isOver = true; }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(isOver).toBe(false);
    const sent = lane === 'a first publish' ? 'secret first' : 'secret sent';
    expect(await secretsOf(ual, `${version}`)).toEqual([`"${sent}"`]);

    mine(true);
    expect(await result).toMatchObject({ status: lane === 'a queued update' ? 'finalized' : 'confirmed' });
    await expect(shared).resolves.toMatchObject({ sealed: true, publishReady: true });
    const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId, kaUal: ual });
    expect(head).toMatchObject({ assertionVersion: `${version + 1}`, privateTripleCount: 1 });
    expect(await secretsOf(ual, `${version}`)).toEqual([`"${sent}"`]);
    expect(await secretsOf(ual, `${version + 1}`)).toEqual(['"secret new"']);
    expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: `${version + 1}`, vmCurrentAssertion: expect.any(String) });
    chain.mined = Promise.resolve(true);
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
  });

  /** The first publish was sent, and the node stopped waiting for it. */
  async function timedOutFirst() {
    const agent = await sharedFirst();
    const { kaUal, sealMerkleRoot } = await intent(agent);
    chain.mined = Promise.resolve(false);
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).rejects.toThrow('timed out');
    chain.mined = Promise.resolve(true);
    return { agent, ual: kaUal!, mine: () => chain.mineFirst(ethers.getBytes(sealMerkleRoot), BigInt(wallet.address) << 96n | BigInt(kaUal!.split('/').at(-1)!)) };
  }
  const expectShared = async (agent: DKGAgent, ual: string, version: string) => {
    openPublishWait.timeoutMs = timeoutMs;
    await expect(share(agent)).resolves.toMatchObject({ sealed: true, publishReady: true });
    expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: version });
    expect(await secretsOf(ual, version)).toEqual(['"secret new"']);
  };

  it('is told to try again when the result takes too long, keeps its draft, and is shared later by the same call', async () => {
    const { agent, ual, mine } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await edit(agent, 'new');
    openPublishWait.timeoutMs = 60;
    const before = await history(agent);
    await expect(share(agent)).rejects.toMatchObject({ ...inProgress, message: expect.stringContaining(hashOf(1)) });
    expect(await history(agent)).toEqual(before);
    expect(await secretsOf(ual, '1')).toEqual(['"secret first"']);
    // More can be written to the draft, as to any other.
    await agent.assertion.write(contextGraphId, name, { public: { '@id': 'urn:asset', 'urn:note': 'more' } } as never);
    mine();
    await expectShared(agent, ual, '2');
  });

  it('waits after a restart as well, and for no longer than the request has', async () => {
    const { agent: stopped, ual, mine } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await edit(stopped, 'new');
    const agent = await startNode();
    const tooLate = runWithTimeLeft(5_050, () => share(agent));
    await expect(tooLate).rejects.toMatchObject(inProgress);
    const shared = share(agent);
    setTimeout(mine, 60);
    await expect(shared).resolves.toMatchObject({ publishReady: true });
    expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: '2' });
  });

  it('gets the same number when the chain refused the transaction', async () => {
    const { agent, ual } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'reverted' });
    await edit(agent, 'new');
    await expectShared(agent, ual, '1');
  });

  it.each([
    ['no node knows the transaction', 3, undefined],
    ['the transaction is still not mined', 16, { status: 'pending-mempool' }],
    ['the chain cannot be asked', 16, 'error'],
  ] as const)('is shared after a while when %s', async (_case, minutes, answer) => {
    const { agent, ual } = await timedOutFirst();
    if (answer === 'error') chain.resolvePublishTransaction = async () => { throw new Error('no answer'); };
    else if (answer) chain.answers.set(hashOf(1), answer);
    await edit(agent, 'new');
    openPublishWait.timeoutMs = 60;
    await expect(share(agent)).rejects.toMatchObject(inProgress);
    later(minutes * MINUTE);
    await expectShared(agent, ual, '1');
  });

  it('waits when it was finalized before the transaction was sent, and then gets the number after it', async () => {
    const { agent } = await lanes['a direct update']();
    await edit(agent, 'new', 'vm', false);
    await agent.assertion.finalize(contextGraphId, name, { authorAgentAddress: wallet.address });
    const { reservedUal: ual, kaNumber } = (await history(agent))!;
    let mine = (_inTime: boolean) => {};
    chain.mined = new Promise((resolve) => { mine = resolve; });
    const result = directUpdate(agent, BigInt(wallet.address) << 96n | BigInt(kaNumber!), 'sent');
    await vi.waitFor(() => expect(chain.sent).toHaveLength(2), 5_000);
    const shared = share(agent);
    setTimeout(() => mine(true), 60);
    await expect(shared).resolves.toMatchObject({ publishReady: true });
    await expect(result).resolves.toMatchObject({ status: 'confirmed' });
    expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: '3' });
    expect(await secretsOf(ual!, '2')).toEqual(['"secret sent"']);
    await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
  });

  describe('beside a draft of its next version, a direct update', () => {
    const finalize = (agent: DKGAgent) => agent.assertion.finalize(contextGraphId, name, { authorAgentAddress: wallet.address });
    const drafts = {
      'that is only written': (agent: DKGAgent) => edit(agent, 'new', 'vm'),
      'that is finalized': async (agent: DKGAgent) => { await edit(agent, 'new', 'vm'); await finalize(agent); },
      'that is finalized and has only a private part': async (agent: DKGAgent) => {
        await agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
        await agent.assertion.discard(contextGraphId, name);
        await agent.assertion.create(contextGraphId, name);
        await agent.assertion.write(contextGraphId, name, { private: { '@id': 'urn:asset', 'urn:secret': 'secret new' } } as never);
        await finalize(agent);
      },
      'that was shared, changed and finalized again': async (agent: DKGAgent) => {
        await edit(agent, 'old', 'vm');
        await share(agent);
        await edit(agent, 'new');
        await finalize(agent);
      },
    };
    async function besideDraft(draft: keyof typeof drafts) {
      const agent = await publishedFirst();
      const { reservedUal: ual, kaNumber } = (await history(agent))!;
      await drafts[draft](agent);
      return { agent, ual: ual!, kaId: BigInt(wallet.address) << 96n | BigInt(kaNumber!) };
    }

    describe.each(Object.keys(drafts) as (keyof typeof drafts)[])('%s', (draft) => {
      it.each([true, false])('leaves its private part alone (the update has one: %s)', async (withPrivatePart) => {
        const { agent, ual, kaId } = await besideDraft(draft);
        await expect(directUpdate(agent, kaId, 'sent', withPrivatePart)).resolves.toMatchObject({ status: 'confirmed' });
        expect(await secretsOf(ual, '2')).toEqual(withPrivatePart ? ['"secret sent"'] : []);

        await expectShared(agent, ual, '3');
        await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
        expect(await secretsOf(ual, '2')).toEqual(withPrivatePart ? ['"secret sent"'] : []);
        expect(await secretsOf(ual, '3')).toEqual(['"secret new"']);
      });
    });

    /** `run` comes after a share has noted its operation, and before it writes to shared memory. */
    function beforeSharing(agent: DKGAgent, run: () => Promise<void>) {
      const publisher = agent.publisher as any;
      const replace = publisher.replaceExactKnowledgeAssetGraph.bind(publisher);
      return vi.spyOn(publisher, 'replaceExactKnowledgeAssetGraph').mockImplementation(async (...input: any[]) => {
        if (String(input[0]).includes('_shared_memory')) await run();
        return replace(...input);
      });
    }

    /** Where the private part of the draft is, whatever its place is called. */
    async function placesOfDraft(ual: string) {
      const found = await store.query('SELECT ?g WHERE { GRAPH ?g { ?s <urn:secret> "secret new" } } ORDER BY ?g');
      return (found.type === 'bindings' ? found.bindings : []).map(({ g }) => g!.split('/_private/')[1]!.replace(ual.split('/').slice(-2).join('/'), 'asset'));
    }
    const ofDraft = `_working_memory/${wallet.address.toLowerCase()}:${name}`;

    it('moves it to the place of open drafts, where it is until the draft is shared, finalized again or discarded', async () => {
      const { agent, ual, kaId } = await besideDraft('that is finalized');
      expect(await placesOfDraft(ual)).toEqual(['asset/assertions/2']);
      await directUpdate(agent, kaId, 'sent');
      expect(await placesOfDraft(ual)).toEqual([ofDraft]);
      await expect(write(agent, 'more')).rejects.toMatchObject({ code: 'KA_ASSERTION_ALREADY_FINALIZED' });
      await expect(finalize(agent)).resolves.toMatchObject({ assertionVersion: '3', privateTripleCount: 1 });
      expect(await placesOfDraft(ual)).toEqual(['asset/assertions/3']);
      // The next update takes that number as well.
      await directUpdate(agent, kaId, 'sent again');
      expect(await placesOfDraft(ual)).toEqual([ofDraft]);
      expect(await secretsOf(ual, '3')).toEqual(['"secret sent again"']);
      await agent.assertion.discard(contextGraphId, name);
      expect(await placesOfDraft(ual)).toEqual([]);
      expect(await secretsOf(ual, '2')).toEqual(['"secret sent"']);
    });

    it('that is refused before it is sent, and then repeated, leaves the draft complete each time', async () => {
      const { agent, ual, kaId } = await besideDraft('that is finalized');
      const send = vi.spyOn(chain, 'send').mockRejectedValue(new Error('not enough funds'));
      await expect(directUpdate(agent, kaId, 'refused')).rejects.toThrow('not enough funds');
      await expect(directUpdate(agent, kaId, 'refused again')).rejects.toThrow('not enough funds');
      expect(await placesOfDraft(ual)).toEqual([ofDraft]);
      send.mockRestore();
      await expectShared(agent, ual, '2');
      await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
      expect(await secretsOf(ual, '2')).toEqual(['"secret new"']);
    });

    it('waits for a finalize that has begun, and keeps what that finalizes', async () => {
      const { agent, ual, kaId } = await besideDraft('that is only written');
      const materialize = agent.publisher.materializeCanonicalWorkingMemory.bind(agent.publisher);
      let updated: Promise<unknown> | undefined;
      vi.spyOn(agent.publisher, 'materializeCanonicalWorkingMemory').mockImplementationOnce(async (...input) => {
        updated = directUpdate(agent, kaId, 'sent');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(chain.sent).toHaveLength(1);
        return materialize(...input);
      });
      await expect(finalize(agent)).resolves.toMatchObject({ assertionVersion: '2' });
      await expect(updated).resolves.toMatchObject({ status: 'confirmed' });
      expect(await secretsOf(ual, '2')).toEqual(['"secret sent"']);
      await expectShared(agent, ual, '3');
    });

    it('is not sent when the private part of the draft cannot be kept', async () => {
      const { agent, ual, kaId } = await besideDraft('that is finalized');
      vi.spyOn(PrivateContentStore.prototype, 'storeKnowledgeAssetPrivateDraftTriples').mockRejectedValue(new Error('the disk is full'));
      await expect(directUpdate(agent, kaId, 'sent')).rejects.toThrow('the disk is full');
      expect(chain.sent).toHaveLength(1);
      expect(await secretsOf(ual, '2')).toEqual(['"secret new"']);
    });

    it('of the same sub-graph finds the draft there, and one of another place leaves it', async () => {
      const agent = await startNode();
      const subGraphName = 'notes';
      await store.insert(generateSubGraphRegistration({ contextGraphId, subGraphName, createdBy: wallet.address, timestamp: new Date(0) }));
      await agent.assertion.create(contextGraphId, name, { subGraphName });
      await agent.assertion.write(contextGraphId, name, { private: { '@id': 'urn:asset', 'urn:secret': 'secret new' } } as never, { subGraphName });
      const { kaUal, assertionVersion } = await agent.assertion.finalize(contextGraphId, name, { subGraphName, authorAgentAddress: wallet.address });
      const keep = (place?: string) => keepPrivatePartOfDraft(agent, new PrivateContentStore(store, new GraphManager(store)), contextGraphId,
        createGraphKnowledgeAssetScope(kaUal!, assertionVersion!), place);
      await keep();
      await keep('others');
      expect(await placesOfDraft(kaUal!)).toEqual(['asset/assertions/1']);
      await keep(subGraphName);
      expect(await placesOfDraft(kaUal!)).toEqual(['asset/assertions/1', ofDraft]);
    });

    describe('of a draft with blank nodes, after a finalize that failed at its last step', () => {
      const quad = (subject: string, predicate: string, object: string): Quad => ({ subject, predicate, object, graph: '' });
      it.each([
        ['in the private part', [quad('urn:asset', 'urn:label', '"new"')]],
        ['in both parts', [quad('urn:asset', 'urn:about', '_:z'), quad('_:z', 'urn:label', '"new"'), quad('_:a', 'urn:label', '"other"')]],
      ])('leaves a draft that can be shared (%s)', async (_where, publicQuads) => {
        const agent = await publishedFirst();
        const { reservedUal: ual, kaNumber } = (await history(agent))!;
        await agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
        await agent.assertion.discard(contextGraphId, name);
        await agent.assertion.create(contextGraphId, name);
        await agent.publisher.assertionWrite(contextGraphId, name, wallet.address, publicQuads);
        await agent.publisher.assertionWritePrivate(contextGraphId, name, wallet.address, [
          quad('urn:asset', 'urn:part', '_:z'), quad('_:z', 'urn:secret', '"secret new"'), quad('_:z', 'urn:part', '_:a'), quad('_:a', 'urn:secret', '"secret too"')]);
        vi.spyOn(PrivateContentStore.prototype, 'deleteKnowledgeAssetPrivateDraft').mockRejectedValueOnce(new Error('the store is gone'));
        await expect(finalize(agent)).rejects.toThrow('the store is gone');

        await expect(directUpdate(agent, BigInt(wallet.address) << 96n | BigInt(kaNumber!), 'sent')).resolves.toMatchObject({ status: 'confirmed' });
        await expect(share(agent)).resolves.toMatchObject({ publishReady: true });
        expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: '3' });
        await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });
        expect((await secretsOf(ual!, '3')).filter((object) => object.startsWith('"')).sort()).toEqual(['"secret new"', '"secret too"']);
        expect(await secretsOf(ual!, '3')).toHaveLength(4);
      });
    });

    it('that a share holds up for too long is told to try again, and nothing of it is sent later', async () => {
      const { agent, ual, kaId } = await besideDraft('that is finalized');
      let answer = () => {};
      const curator = new Promise<void>((resolve) => { answer = resolve; });
      const reached = vi.fn(() => curator);
      beforeSharing(agent, reached);
      const shared = share(agent);
      await vi.waitFor(() => expect(reached).toHaveBeenCalled());
      openPublishWait.timeoutMs = 60;
      await expect(directUpdate(agent, kaId, 'sent')).rejects.toMatchObject(inProgress);
      answer();
      await expect(shared).resolves.toMatchObject({ publishReady: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(chain.sent).toHaveLength(1);
      expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: '2' });
      expect(await secretsOf(ual, '2')).toEqual(['"secret new"']);
      await expect(directUpdate(agent, kaId, 'sent')).resolves.toMatchObject({ status: 'confirmed' });
    });

    it('counts the time that it has waited before', async () => {
      const { agent, ual } = await besideDraft('that is finalized');
      openPublishWait.timeoutMs = 60_000;
      let release = () => {};
      const held = agent.publisher['withAssertionLifecycleWriteLock'](contextGraphId, name, wallet.address, undefined, () => new Promise<void>((resolve) => { release = resolve; }));
      const scope = createGraphKnowledgeAssetScope(ual, '2');
      const keep = (arrivedAtMs: number) => keepPrivatePartOfDraft(agent, new PrivateContentStore(store, new GraphManager(store)), contextGraphId, scope, undefined, arrivedAtMs);
      await expect(keep(Date.now() - 60_000)).rejects.toMatchObject(inProgress);
      release();
      await held;
      // With no time left, a draft that nobody holds is no reason to stop.
      await expect(keep(Date.now() - 60_000)).resolves.toBeUndefined();
    });

    describe('with access settings of its own', () => {
      /** What `peerId` gets when it asks for the private part of the asset: of the shared version, else of the published one. */
      async function readBy(peerId: string, kaUal: string) {
        await store.insert([{ graph: contextGraphMetaUri(contextGraphId), subject: `did:dkg:context-graph:${contextGraphId}`,
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/ContextGraph' }]);
        const { publicKey, secretKey } = await generateEd25519Keypair();
        const answer = decodeAccessResponse(await new AccessHandler(store, new TypedEventBus()).handler(encodeAccessRequest({
          kaUal, requesterPeerId: peerId, paymentProof: new Uint8Array(0), requesterPublicKey: publicKey,
          requesterSignature: await ed25519Sign(new TextEncoder().encode(kaUal), secretKey),
        }), peerId as never));
        return answer.granted ? /"(.*)"/.exec(new TextDecoder().decode(answer.nquads))?.[1] : 'refused';
      }

      it.each([
        ['ownerOnly', {}, ['refused', 'refused']],
        ['allowList', { allowedPeers: ['friend'] }, ['secret sent', 'refused']],
        ['public', {}, ['secret sent', 'secret sent']],
      ] as const)('(%s) has them for its own version, and the draft gets its settings when it is shared', async (accessPolicy, peers, answers) => {
        const { agent, ual, kaId } = await besideDraft('that is finalized');
        await directUpdate(agent, kaId, 'sent', true, { accessPolicy, ...peers } as never);
        expect([await readBy('friend', ual), await readBy('somebody', ual), await readBy('peer', ual)])
          .toEqual([...answers, accessPolicy === 'allowList' ? 'refused' : 'secret sent']);
        await finalize(agent);
        expect([await readBy('friend', ual), await readBy('somebody', ual)]).toEqual(answers);
      });

      it('that is refused before it is sent leaves no settings to the draft that takes the number', async () => {
        const { agent, ual, kaId } = await besideDraft('that is finalized');
        const send = vi.spyOn(chain, 'send').mockRejectedValue(new Error('not enough funds'));
        await expect(directUpdate(agent, kaId, 'sent', true, { accessPolicy: 'public' })).rejects.toThrow('not enough funds');
        send.mockRestore();
        await finalize(agent);
        expect(await readBy('somebody', ual)).toBe('refused');
        await expectShared(agent, ual, '2');
        await agent.publishFromFinalizedAssertion(contextGraphId, name);
        expect([await readBy('somebody', ual), await readBy('peer', ual)]).toEqual(['refused', 'secret new']);
      });

      const settings = {
        ownerOnly: [{ accessPolicy: 'ownerOnly' }, ['refused', 'refused']],
        allowList: [{ accessPolicy: 'allowList', allowedPeers: ['friend'] }, ['secret new', 'refused']],
        public: [{ accessPolicy: 'public' }, ['secret new', 'secret new']],
      } as const;
      const refusals = {
        'is refused': [[{ accessPolicy: 'public' }], [{ accessPolicy: 'ownerOnly' }], [{ accessPolicy: 'allowList', allowedPeers: ['somebody'] }]],
        'is refused twice': [[{ accessPolicy: 'ownerOnly' }, { accessPolicy: 'public' }], [{ accessPolicy: 'public' }, { accessPolicy: 'ownerOnly' }]],
        'is confirmed': [[{ accessPolicy: 'public' }], [{ accessPolicy: 'ownerOnly' }]],
      } as const;
      describe.each(Object.keys(refusals) as (keyof typeof refusals)[])('%s', (outcome) => {
        describe.each(Object.keys(settings) as (keyof typeof settings)[])('a draft keeps the settings that its share names (%s)', (policy) => {
          it.each([true, false])('(the share had begun before: %s)', async (hadBegun) => {
            for (const updates of refusals[outcome]) {
              store = new OxigraphStore(); chain = new Chain();
              const { agent, ual, kaId } = await besideDraft('that is finalized');
              const [access, answers] = settings[policy];
              const named = () => agent.assertion.promote(contextGraphId, name, { authorAgentAddress: wallet.address, ...access } as never);
              if (hadBegun) {
                const stopped = beforeSharing(agent, async () => { throw new Error('the store is gone'); });
                await expect(named()).rejects.toThrow('the store is gone');
                stopped.mockRestore();
              }
              const send = outcome === 'is confirmed' ? undefined : vi.spyOn(chain, 'send').mockRejectedValue(new Error('not enough funds'));
              for (const update of updates) {
                const result = directUpdate(agent, kaId, 'sent', true, update as never);
                await (send ? expect(result).rejects.toThrow('not enough funds') : expect(result).resolves.toMatchObject({ status: 'confirmed' }));
              }
              send?.mockRestore();
              await expect(named()).resolves.toMatchObject({ publishReady: true });
              await agent.publishFromFinalizedAssertion(contextGraphId, name);
              expect([await readBy('friend', ual), await readBy('somebody', ual)], JSON.stringify(updates)).toEqual(answers);
            }
          });
        });
      });

      it.each([
        ['that is only written', 'allowList', { allowedPeers: ['friend'] }, ['secret new', 'refused']],
        ['that is finalized', 'allowList', { allowedPeers: ['friend'] }, ['secret new', 'refused']],
        ['that is only written', 'ownerOnly', {}, ['refused', 'refused']],
        ['that is finalized', 'ownerOnly', {}, ['refused', 'refused']],
        ['that is only written', 'public', {}, ['secret new', 'secret new']],
        ['that is finalized', 'public', {}, ['secret new', 'secret new']],
      ] as const)('passes them on to a draft %s once that is published after it, as every version does to the next (%s)', async (draft, accessPolicy, peers, answers) => {
        const { agent, ual, kaId } = await besideDraft(draft);
        await directUpdate(agent, kaId, 'sent', true, { accessPolicy, ...peers } as never);
        await expectShared(agent, ual, '3');
        await agent.publishFromFinalizedAssertion(contextGraphId, name);
        expect([await readBy('friend', ual), await readBy('somebody', ual)]).toEqual(answers);
      });
    });
  });

  it.each([[2, true], [20, true], [2, false]])('succeeds for each of %i calls that wait together (with a public part: %s)', async (calls, withPublicPart) => {
    const { agent, result, mine, ual } = await publishing('an update by name');
    await edit(agent, 'new');
    if (!withPublicPart) {
      await agent.assertion.discard(contextGraphId, name);
      await agent.assertion.create(contextGraphId, name);
      await agent.assertion.write(contextGraphId, name, { private: { '@id': 'urn:asset', 'urn:secret': 'secret new' } } as never);
    }
    const shared = Promise.all(Array.from({ length: calls }, () => share(agent)));
    setTimeout(() => mine(true), 60);
    for (const each of await shared) expect(each).toMatchObject({ sealed: true, publishReady: true });
    await expect(result).resolves.toMatchObject({ status: 'confirmed' });
    expect(await history(agent)).toMatchObject({ memoryLayer: 'SWM' });
    expect(await intent(agent)).toMatchObject({ kaUal: ual, assertionVersion: '3' });
    expect(await secretsOf(ual, '3')).toEqual(['"secret new"']);
  });

  it.each(['the draft was discarded', 'the store does not answer'])('fails when %s in the meantime', async (problem) => {
    const { agent, mine } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await edit(agent, 'new');
    const asked = vi.spyOn(chain, 'resolvePublishTransaction');
    const shared = share(agent).then((value) => ({ value }), (error: Error) => ({ error: error.message }));
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    if (problem.startsWith('the draft')) await agent.assertion.discard(contextGraphId, name);
    else vi.spyOn(agent.publisher, 'assertionQueryPrivate').mockRejectedValue(new Error(problem));
    mine();
    expect(await shared).toEqual({ error: problem.startsWith('the draft') ? 'Graph-scoped KA sharing requires a finalized v2 assertion seal' : problem });
  });

  it('asks the chain and the store as often for twenty calls as for one', async () => {
    const { agent } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await edit(agent, 'new');
    Object.assign(openPublishWait, { timeoutMs: 1_000, askEveryMs: 100 });
    const asked = vi.spyOn(chain, 'resolvePublishTransaction');
    const queries = vi.spyOn(store, 'query');
    const start = Date.now();
    const answers = await Promise.allSettled(Array.from({ length: 20 }, () => share(agent)));
    // One question is due every 90 ms; without sharing it is twenty.
    const due = (Date.now() - start) / 90 + 2;
    for (const answer of answers) expect(answer).toMatchObject({ status: 'rejected', reason: inProgress });
    expect(asked.mock.calls.length).toBeGreaterThan(2);
    expect(asked.mock.calls.length).toBeLessThanOrEqual(due);
    // Each call looks once more by itself, under the lock.
    expect(queries.mock.calls.filter(([, options]) => options?.source === 'agent.latePublish.records').length).toBeLessThanOrEqual(20 + due);
  });

  it.each(['chain', 'store'])('is told to try again when a question to the %s does not end, and is shared by the next call', async (asked) => {
    const { agent, ual, mine } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await edit(agent, 'new');
    Object.assign(openPublishWait, { timeoutMs: 300, askEveryMs: 20 });
    const endless = vi.fn(() => new Promise<never>(() => {}));
    if (asked === 'chain') vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce(endless);
    else {
      const query = store.query.bind(store);
      let looks = 0;
      // The first look is the one under the lock, the second the first of those who wait.
      vi.spyOn(store, 'query').mockImplementation((...args) => (args[1]?.source === 'agent.latePublish.records' && ++looks === 2 ? endless() : query(...args)));
    }
    await expect(share(agent)).rejects.toMatchObject(inProgress);
    expect(endless).toHaveBeenCalledOnce();
    mine();
    await expectShared(agent, ual, '2');
  });

  it('can be asked for before anything is written', async () => {
    const { agent, ual, mine } = await timedOutFirst();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    openPublishWait.timeoutMs = 60;
    const content = { contextGraphId, name, agentAddress: wallet.address, kaUal: ual };
    await expect(waitForOpenPublish(agent, content)).rejects.toMatchObject(inProgress);
    mine();
    openPublishWait.timeoutMs = timeoutMs;
    await expect(waitForOpenPublish(agent, content)).resolves.toBeUndefined();
  });

  describe('a version that is shared and queued, when a sync runs over the published one first', () => {
    /** The root that the confirmed record names. */
    async function confirmedRoot(ual: string): Promise<string> {
      const found = await store.query(`SELECT ?root WHERE { GRAPH ?g { <${ual}> <http://dkg.io/ontology/merkleRoot> ?root } }`);
      return /[0-9a-f]{64}/.exec((found as { bindings: { root: string }[] }).bindings[0]!.root)![0];
    }
    /** What a sync says of each version the node holds, here the confirmed one. */
    async function sync(agent: DKGAgent, ual: string): Promise<string> {
      const root = await confirmedRoot(ual);
      await agent.recordVersionConfirmed({ contextGraphId, ual, merkleRoot: `0x${root}` });
      return root;
    }
    const published = async (agent: DKGAgent) => (await history(agent))!.vmCurrentAssertion;

    /** Version 1 is published. With a direct update, version 2 is too, and the record by name still names version 1. */
    async function sharedNext(afterDirectUpdate: boolean) {
      const agent = await publishedFirst();
      const { reservedUal: ual, kaNumber, vmCurrentAssertion: named } = (await history(agent))!;
      await edit(agent, 'new', 'vm');
      if (afterDirectUpdate) {
        await directUpdate(agent, BigInt(wallet.address) << 96n | BigInt(kaNumber!), 'sent');
        chain.has(ethers.getBytes(`0x${await confirmedRoot(ual!)}`), 2n);
      }
      await share(agent);
      expect(await published(agent)).toBe(named);
      return { agent, ual: ual!, named, request: await intent(agent) };
    }

    it.each([[true, '3'], [false, '2']])('is published by its job (after a direct update: %s)', async (afterDirectUpdate, version) => {
      const { agent, ual, named, request } = await sharedNext(afterDirectUpdate);
      expect(request.assertionVersion).toBe(version);
      const queue = queueOf(agent);
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(request);
      const before = chain.sent.length;

      await sync(agent, ual);
      expect(await published(agent)).toBe(named);
      await queue.processNext('wallet');

      expect(await queue.getStatus(jobId)).toMatchObject({ status: 'finalized' });
      expect(chain.sent).toHaveLength(before + 1);
    });

    it('leaves the record of the direct update to a sync after the share is given up', async () => {
      const { agent, ual, named } = await sharedNext(true);
      await sync(agent, ual);
      expect(await published(agent)).toBe(named);
      await edit(agent, 'other');

      const held = await sync(agent, ual);

      expect(held).not.toBe(named);
      expect(await published(agent)).toBe(held);
    });
  });

  describe('through the queue', () => {
    /** A job whose transaction was sent, and that failed before its result was known. */
    async function sentJob() {
      const agent = await sharedFirst();
      const request = await intent(agent);
      const queue = queueOf(agent, async (hooks) => {
        await hooks.onBeforeBroadcast({ txHash: hashOf(1), nonce: 1, operationKind: 'create' });
        throw createRpcTimeoutError('timed out', { txHash: hashOf(1) });
      });
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(request);
      await queue.processNext('wallet');
      expect(await queue.getStatus(jobId)).toMatchObject({ status: 'broadcast', broadcast: { txHash: hashOf(1) } });
      await edit(agent, 'new');
      openPublishWait.timeoutMs = 60;
      await expect(share(agent)).rejects.toMatchObject(inProgress);
      return { agent, request, queue, jobId, ual: request.kaUal! };
    }

    it('gives way to it while nothing is sent', async () => {
      const agent = await sharedFirst();
      const queue = queueOf(agent);
      await queue.enqueueKnowledgeAssetVmPublish(await intent(agent));
      await edit(agent, 'new');
      await expectShared(agent, (await history(agent))!.reservedUal!, '1');
      expect(await queue.processNext('wallet')).toMatchObject({ status: 'failed', failure: { code: 'publish_intent_stale' } });
      expect(chain.sent).toEqual([]);
    });

    it('holds it back for at most 15 minutes after a transaction it learns nothing about', async () => {
      const { agent, ual, queue, jobId } = await sentJob();
      later(14 * MINUTE);
      // It keeps the job for as long as nothing is known of the transaction, if need be for good.
      expect(await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' }))
        .toMatchObject({ status: 'failed' });
      await expect(share(agent)).rejects.toMatchObject(inProgress);
      later(2 * MINUTE);
      await expectShared(agent, ual, '1');
    });

    it('records the mined version beside the draft, which then gets the number after it', async () => {
      const { agent, request, jobId, ual } = await sentJob();
      const kaId = BigInt(wallet.address) << 96n | BigInt(ual.split('/').at(-1)!);
      chain.mineFirst(ethers.getBytes(request.sealMerkleRoot), kaId);
      await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryOf(request, jobId, kaId) as never);
      expect(await history(agent)).toMatchObject({ memoryLayer: 'WM', vmCurrentAssertion: expect.any(String) });
      later(16 * MINUTE);
      await expectShared(agent, ual, '2');
    });
  });
});
