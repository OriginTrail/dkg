import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type CanonicalFinalizationReceiptReadOptions, type CanonicalFinalizationReceiptResolution, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { MemoryLayer, TypedEventBus, buildAuthorAttestationTypedData, buildUpdateAuthorAttestationTypedData, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssertionFinalizeResult } from '../src/assertion-finalize-types.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';

const contextGraphId = 'late-update';
const name = 'asset';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const MINUTE = 60_000;
const RECORDS = 'urn:dkg:local:unconfirmed-publishes';
const META = contextGraphMetaUri(contextGraphId);
const hashOf = (send: number) => `0x${send.toString(16).padStart(64, '0')}`;
const bare = (sealed: AssertionFinalizeResult) => ethers.hexlify(sealed.merkleRoot).slice(2);

/** Signs each update, hands it to the caller's hook as the adapter does, and then stops waiting for it, or not if it `confirms`. */
class UpdateChain extends MockChainAdapter {
  confirms = false;
  sent: string[] = [];
  answers = new Map<string, PublishTransactionResolution>();
  receipts = new Map<string, CanonicalFinalizationReceipt>();
  /** What an update meets before it is signed. */
  refuseBeforeSigning: Error | undefined;
  onSigned = async () => {};
  constructor() { super('mock:31337', wallet.address); }
  override async getEvmChainId() { return 31337n; }
  override async getKnowledgeAssetsLifecycleAddress() { return `0x${'11'.repeat(20)}`; }
  async getKnowledgeAssetOwner() { return wallet.address; }
  override async updateKnowledgeCollectionV10(params: Parameters<MockChainAdapter['updateKnowledgeCollectionV10']>[0]) {
    if (this.refuseBeforeSigning) throw this.refuseBeforeSigning;
    const txHash = hashOf(this.sent.length + 1);
    await params.onBroadcast?.({ txHash } as never);
    this.sent.push(txHash);
    await this.onSigned();
    if (this.confirms) return { ...this.txResult(true), hash: txHash, publisherAddress: wallet.address };
    throw createRpcTimeoutError(`tx ${txHash} timed out waiting for a receipt`, { txHash });
  }
  override async resolvePublishTransaction(hash: string) { return this.answers.get(hash) ?? { status: 'not-found' as const }; }
  /** As the adapter: the receipt of an update is given only to a caller that asks for updates too. */
  override async resolveCanonicalFinalizationReceipt(
    hash: string, options: CanonicalFinalizationReceiptReadOptions = {},
  ): Promise<CanonicalFinalizationReceiptResolution> {
    const receipt = this.receipts.get(hash);
    return receipt && options.includeKnowledgeAssetUpdates ? { status: 'confirmed', receipt } : { status: 'rejected' };
  }
  /** The chain has `sealed` as version `version` of the asset. */
  has(sealed: AssertionFinalizeResult, version: bigint) {
    this.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(sealed.merkleRoot), rootCount: version,
      latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 7 });
    this.getMerkleRootCount = async () => version;
    this.getLatestMerkleRoot = async () => sealed.merkleRoot;
    this.getLatestMerkleRootAuthor = async () => wallet.address;
    this.getKAContextGraphId = async () => 5n;
    this.isContextGraphActiveOnChain = async () => true;
  }
  /** The update is mined and final. The adapter calls a mined transaction that created no asset "unrecognized". */
  mine(sealed: AssertionFinalizeResult, { hash = hashOf(1), merkleRoot = sealed.merkleRoot } = {}) {
    const kaId = sealed.reservedKaId!;
    this.has(sealed, 2n);
    this.answers.set(hash, { status: 'unrecognized' });
    this.receipts.set(hash, { txHash: hash, blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot,
      publisherAddress: wallet.address, authorAddress: wallet.address, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId, assertionVersion: 2n });
  }
}

/** Unless a test says otherwise, the transaction is mined after the wait for it has ended. */
describe.each(['public', 'private'] as const)('an update of a named asset in a %s graph', (access) => {
  const withPrivatePart = access === 'private';
  let store: OxigraphStore;
  let chain: UpdateChain;
  const allocator = makeTestKaNumberAllocator();
  beforeEach(() => { store = new OxigraphStore(); chain = new UpdateChain(); chain.getContextGraphAccessPolicy = async () => withPrivatePart ? 1 : 0; });
  afterEach(() => { vi.useRealTimers(); return store.close(); });
  const later = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

  /** A node process over the same store. */
  async function startNode() {
    const { agent, publisher } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
    Object.assign(agent, {
      kaNumberAllocator: allocator, writeLocks: new Map(), reconciledKaAuthors: new Set(),
      localAgents: new Map([[wallet.address, { mode: 'custodial', privateKey: wallet.privateKey }]]),
      eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address, _resolveInlineEncryption: async () => ({}),
      createV10UpdateACKProvider: () => undefined, node: { peerId: 'peer' }, getContextGraphOnChainId: async () => '5',
      invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {}, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) =>
        applyPublishedNamedKaVmLifecycle(store, input),
      // The confirmed first publish, without its chain: the published copy, its record, and the share used up.
      publishFromSharedMemory: async (_graph: string, _selection: string, options: any) => {
        const { kaUal: ual, assertionVersion, reservedKaId, sharedMemoryScope, publicTripleCount, privateTripleCount, privateMerkleRoot } = options;
        const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, assertionVersion));
        const content: Quad[] = await agent._loadSelectedSWMQuads(contextGraphId, 'all', undefined, sharedMemoryScope);
        await store.insert([...content.map(quad => ({ ...quad, graph: assertionGraph })), ...generateGraphKnowledgeAssetMetadata(
          { ual, contextGraphId, assertionVersion, assertionGraph, merkleRoot: options.precomputedAttestation.expectedMerkleRoot, publicTripleCount,
            privateTripleCount, privateMerkleRoot, publisherPeerId: 'peer', accessPolicy: withPrivatePart ? 'ownerOnly' : 'public', timestamp: new Date(0) },
          { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
            provenance: { batchId: reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } })]);
        await publisher.clearPublishedKnowledgeAssetSwm(contextGraphId, sharedMemoryScope, undefined, createOperationContext('publishFromSWM'), ual, assertionVersion);
        return { kaId: reservedKaId, ual, status: 'confirmed', kaManifest: [] };
      },
    });
    return { agent: agent as DKGAgent, publisher,
      publish: () => (agent as DKGAgent).publishFromFinalizedAssertion(contextGraphId, name),
      history: () => agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address }) };
  }
  type Node = Awaited<ReturnType<typeof startNode>>;
  const records = async () => {
    const found = await store.query(`SELECT ?tx WHERE { GRAPH <${RECORDS}> { ?tx <${RECORDS}:record> ?r } }`);
    return found.type === 'bindings' ? found.bindings : [];
  };
  const write = ({ agent }: { agent: DKGAgent }, label: string) => agent.assertion.write(contextGraphId, name, {
    public: { '@id': 'urn:asset', 'urn:label': label }, ...(withPrivatePart ? { private: { '@id': 'urn:asset', 'urn:secret': `secret ${label}` } } : {}),
  } as never);
  async function sealAndShare({ agent }: { agent: DKGAgent }): Promise<AssertionFinalizeResult> {
    const sealed = await agent.assertion.finalize(contextGraphId, name, {
      authorAgentAddress: wallet.address,
      authorSignTypedData: async (typed: ReturnType<typeof buildAuthorAttestationTypedData>) => {
        const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    } as never) as AssertionFinalizeResult;
    await agent.assertion.promote(contextGraphId, name);
    return sealed;
  }
  /** Re-open the share. An update that ended has staged it again, so the node asks for the share step first. */
  async function reopenShare({ agent }: { agent: DKGAgent }) {
    await agent.assertion.promote(contextGraphId, name);
    await agent.assertion.pullFrom(contextGraphId, name, 'swm', { onConflict: 'replace' });
  }
  /** Replace the published copy or the share by `label`, finalize and share it. */
  async function shareVersion(node: Node, label: string, from: 'vm' | 'swm') {
    if (from === 'swm') await reopenShare(node);
    else await node.agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
    await node.agent.assertion.discard(contextGraphId, name);
    await node.agent.assertion.create(contextGraphId, name);
    await write(node, label);
    return sealAndShare(node);
  }
  /** `/api/update` of version 2 with the public content `label` and the private content `secret`. */
  async function updateDirectly({ agent }: { agent: DKGAgent }, kaId: bigint, label: string, secret?: string) {
    const quad = (predicate: string, object: string): Quad => ({ subject: 'urn:asset', predicate, object: `"${object}"`, graph: '' });
    const send = async (root: Uint8Array) => {
      const typed = buildUpdateAuthorAttestationTypedData({ chainId: 31337n, kav10Address: `0x${'11'.repeat(20)}`, kaId,
        newMerkleRoot: root, authorAddress: wallet.address, schemeVersion: 1 });
      const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
      return agent.update(kaId, contextGraphId, [quad('urn:label', label)], secret === undefined ? [] : [quad('urn:secret', secret)], { precomputedUpdateAttestation: {
        expectedNewMerkleRoot: root, authorAddress: wallet.address, schemeVersion: 1,
        signature: { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) } } });
    };
    // The refusal of a wrong root names the right one.
    const refusal: Error = await send(new Uint8Array(32)).then(() => { throw new Error('not refused'); }, (error: Error) => error);
    return send(ethers.getBytes(/yielded (0x[0-9a-f]{64})/.exec(refusal.message)![1]!));
  }
  async function publishedOnce() {
    const node = await startNode();
    await node.agent.assertion.create(contextGraphId, name);
    await write(node, 'first');
    const first = await sealAndShare(node);
    chain.has(first, 1n);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed' });
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: bare(first) });
    const second = await shareVersion(node, 'second', 'vm');
    return { ...node, first, second };
  }
  async function timedOutUpdate() {
    const node = await publishedOnce();
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(node.first) });
    return node;
  }
  /** Copy, record, lifecycle and private part all name the second version, and nothing is left open. */
  async function expectRecorded(node: Node, first: AssertionFinalizeResult, second: AssertionFinalizeResult, hash = hashOf(1)) {
    expect(await node.history()).toMatchObject({ state: 'published', memoryLayer: 'VM', vmCurrentAssertion: bare(second) });
    expect(await node.publisher.hasSwmShareComplete(contextGraphId, name, wallet.address)).toBe(false);
    expect(await records()).toEqual([]);
    const local = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual: second.kaUal });
    expect(local).toMatchObject({ state: 'confirmed', envelope: { assertionVersion: '2', merkleRoot: second.merkleRoot } });
    const rows = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${second.kaUal}> ?p ?o } }`);
    const facts = rows.type === 'bindings' ? rows.bindings.map(row => `${row['p']} ${row['o']}`).join('\n') : '';
    expect(facts).toContain(hash);
    expect(facts).toContain(`accessPolicy "${withPrivatePart ? 'ownerOnly' : 'public'}"`);
    const before = await store.query(`SELECT ?prior WHERE { GRAPH <${META}> { ?asset <http://www.w3.org/ns/prov#wasRevisionOf> ?prior } }`);
    expect(before.type === 'bindings' && before.bindings.map(row => row['prior'])).toEqual([expect.stringContaining(bare(first))]);
    await node.agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
    expect(JSON.stringify(await node.agent.assertion.query(contextGraphId, name))).toContain('second');
    if (withPrivatePart) {
      expect(JSON.stringify(await node.agent.assertion.queryPrivate(contextGraphId, name))).toContain('secret second');
    }
  }

  it('through the API that is confirmed at once frees the name of the share whose number it took', async () => {
    const node = await publishedOnce();
    chain.confirms = true;
    const updated = await updateDirectly(node, node.second.reservedKaId!, 'through the API');
    expect(updated.status).toBe('confirmed');
    expect(await node.history()).toMatchObject({ state: 'promoted', vmCurrentAssertion: bare(node.first) });

    await node.agent.assertion.create(contextGraphId, name);

    expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: ethers.hexlify(updated.merkleRoot).slice(2) });
    await write(node, 'third');
    expect((await sealAndShare(node)).assertionVersion).toBe('3');
  });

  it('is sent once when two requests for it arrive together, and both get its result', async () => {
    const node = await publishedOnce();
    const results = await Promise.allSettled([node.publish(), node.publish()]);
    expect(results).toEqual([0, 1].map(() => ({ status: 'rejected', reason: expect.objectContaining({ code: 'RPC_TIMEOUT', txHash: hashOf(1) }) })));
    expect(chain.sent).toEqual([hashOf(1)]);
  });

  it('is recorded by the timer after a restart, without a second transaction', async () => {
    const { first, second } = await timedOutUpdate();
    const restarted = await startNode();
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await settleUnconfirmedPublishes(restarted.agent);
    expect(await restarted.history()).toMatchObject({ vmCurrentAssertion: bare(first) });

    chain.mine(second);
    await settleUnconfirmedPublishes(restarted.agent);
    await expectRecorded(restarted, first, second);
    expect(chain.sent).toHaveLength(1);
  });

  it('is recorded and returned when the user publishes again', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    chain.answers.set(hashOf(1), { status: 'pending-awaiting-confirmation' });
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1),
      message: expect.stringContaining('No second transaction was sent') });

    chain.mine(second);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', ual: second.kaUal, kaId: second.reservedKaId,
      onChainResult: { txHash: hashOf(1), blockNumber: 7 } });
    await expectRecorded(node, first, second);
    expect(chain.sent).toHaveLength(1);
  });

  it('is recorded also when the update before it was refused after it had staged the content', async () => {
    const { first, second, ...node } = await publishedOnce();
    chain.refuseBeforeSigning = new Error('not enough signatures');
    await expect(node.publish()).rejects.toThrow('not enough signatures');
    expect(await records()).toEqual([]);
    chain.refuseBeforeSigning = undefined;
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });

    chain.mine(second);
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, first, second);
  });

  it('is recorded also when the first read of what it carries failed', async () => {
    const { first, second, ...node } = await publishedOnce();
    vi.spyOn(node.agent, 'resolveFinalizedAssertionVmPublishIntent').mockRejectedValueOnce(new Error('store is busy'));
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
    expect(await records()).toHaveLength(1);
    chain.mine(second);
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, first, second);
  });

  it('is in the store before it is sent, and asked about by no timer turn while its own publish waits', async () => {
    const { first, second, ...node } = await publishedOnce();
    chain.onSigned = async () => {
      expect(await records()).toHaveLength(1);
      chain.mine(second);
      await settleUnconfirmedPublishes(node.agent);
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });
    };
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, first, second);
  });

  if (!withPrivatePart) {
    it('is recorded when the node has already taken the new version over from the chain', async () => {
      const { first, second, ...node } = await timedOutUpdate();
      chain.mine(second);
      await expect(node.agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
        contextGraphId, onChainCgId: '5', ual: second.kaUal, merkleRoot: second.merkleRoot, publisherAddress: wallet.address,
        kaId: second.reservedKaId!, batchId: second.reservedKaId!, versionBlock: 7, authorAddress: wallet.address,
      }, createOperationContext('system'))).resolves.toBe('promoted');
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });
      await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
      await expectRecorded(node, first, second);
    });
  }

  it.each([['reverted', 0], ['not-found', 2 * MINUTE], ['pending-mempool', 15 * MINUTE]] as const)(
    'can be sent again when the transaction is %s after %i ms, not before', async (status, wait) => {
      const node = await timedOutUpdate();
      chain.answers.set(hashOf(1), { status });
      if (wait > 0) {
        later(wait - 5_000);
        await expect(node.publish()).rejects.toThrow(/No second transaction was sent.*publish again after 20/);
        expect(chain.sent).toHaveLength(1);
        vi.useRealTimers();
        later(wait + 5_000);
      }
      await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(2) });
    });

  it('is not recorded when the transaction carries other content', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    chain.mine(second, { merkleRoot: new Uint8Array(32).fill(9) });
    await settleUnconfirmedPublishes(node.agent);
    await expect(node.publish()).rejects.toThrow(/is confirmed, but its content is not recorded as published yet.*does not match queued seal/);
    expect(await node.history()).toMatchObject({ state: 'promoted', vmCurrentAssertion: bare(first) });
    expect(chain.sent).toHaveLength(1);
  });

  it('holds newer content back, and is recorded once its own content, which that replaced, is shared again', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    await shareVersion(node, 'third', 'swm');
    chain.answers.set(hashOf(1), { status: 'pending-mempool' });
    await expect(node.publish()).rejects.toThrow('No second transaction was sent');
    chain.mine(second);
    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('you need your own copy') });
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });

    expect((await shareVersion(node, 'second', 'swm')).merkleRoot).toEqual(second.merkleRoot);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
    await expectRecorded(node, first, second);
    expect(chain.sent).toHaveLength(1);
  });

  it('is not recorded with the private part of another update, which was staged and then refused', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    chain.refuseBeforeSigning = new Error('not enough signatures');
    await expect(updateDirectly(node, second.reservedKaId!, 'second', 'of another update')).rejects.toThrow('not enough signatures');
    chain.mine(second);
    await settleUnconfirmedPublishes(node.agent);
    await expect(node.publish()).rejects.toThrow('no longer holds the private part of the published version');
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });
    expect(await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual: second.kaUal }))
      .toMatchObject({ envelope: { assertionVersion: '1' } });
    expect(await records()).toHaveLength(1);

    // The same way puts the right one back: the contract has this version already, so that update is refused too.
    await expect(updateDirectly(node, second.reservedKaId!, 'second', withPrivatePart ? 'secret second' : undefined)).rejects.toThrow('not enough');
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
    await expectRecorded(node, first, second);
    expect(chain.sent).toHaveLength(1);
  });

  describe('and the chain already has a third version from elsewhere', () => {
    const thirdRoot = new Uint8Array(32).fill(7);
    async function overtaken() {
      const node = await timedOutUpdate();
      chain.mine(node.second);
      chain.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(thirdRoot), rootCount: 3n,
        latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 9 });
      return node;
    }
    /** The node takes the third version over. */
    async function holdThird(ual: string, kaId: bigint) {
      await store.deleteByPattern({ graph: META, subject: ual });
      await store.insert(generateGraphKnowledgeAssetMetadata(
        { ual, contextGraphId, assertionVersion: '3', merkleRoot: thirdRoot, publicTripleCount: 1, privateTripleCount: 0, publisherPeerId: 'other',
          assertionGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 3)),
          accessPolicy: withPrivatePart ? 'ownerOnly' : 'public', timestamp: new Date(0) },
        { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
          provenance: { batchId: kaId, materializedVersion: { blockNumber: 9, txIndex: 0 } } } }));
    }

    it('is waited for no longer once the node holds that one, and its content can follow as the fourth', async () => {
      const { second, ...node } = await overtaken();
      await holdThird(second.kaUal, second.reservedKaId!);
      await expect(node.agent.settleOpenPublish(second.kaUal)).resolves.toBe(false);
      expect(await records()).toEqual([]);
      await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
      expect(chain.sent).toHaveLength(1);
      await shareVersion(node, 'fourth', 'swm');
      expect(await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).toMatchObject({ assertionVersion: '4' });
    });

    it('blocks no renewal while the node does not hold that one, and a repeat says why nothing is sent', async () => {
      const { second, ...node } = await overtaken();
      await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
        message: expect.stringContaining('the chain already has version 3, which this node does not hold yet. Nothing was sent.') });
      await expect(node.agent.settleOpenPublish(second.kaUal)).resolves.toBe(false);
      expect(chain.sent).toHaveLength(1);
      expect(await records()).toHaveLength(1);
      later(8 * 24 * 60 * MINUTE);
      await settleUnconfirmedPublishes(node.agent);
      expect(await records()).toEqual([]);
    });
  });

  it('is recorded beside a draft that was re-opened meanwhile, whose publish is then the third version', async () => {
    const { second, ...node } = await timedOutUpdate();
    await reopenShare(node);
    chain.mine(second);
    await settleUnconfirmedPublishes(node.agent);
    expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: bare(second) });
    expect(await records()).toEqual([]);
    await node.agent.assertion.discard(contextGraphId, name);
    const third = await shareVersion(node, 'third', 'vm');
    expect(await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).toMatchObject({
      assertionVersion: '3', sealMerkleRoot: ethers.hexlify(third.merkleRoot), vmCurrentAssertion: bare(second) });
  });

  describe('before its content is replaced', () => {
    it('is recorded with that content once it is mined', async () => {
      const { first, second, ...node } = await timedOutUpdate();
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      later(60 * MINUTE);
      await expect(node.agent.settleOpenPublish(second.kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1),
        message: expect.stringContaining('keeps its content for now') });
      chain.mine(second);
      await expect(node.agent.settleOpenPublish(second.kaUal)).resolves.toBe(true);
      await expectRecorded(node, first, second);
    });

    it('is still waited for when the record of the version before it was left behind', async () => {
      const { first, second, ...node } = await timedOutUpdate();
      const found = await store.query(`SELECT ?r WHERE { GRAPH <${RECORDS}> { ?tx <${RECORDS}:record> ?r } }`);
      const update = JSON.parse(Buffer.from((found as { bindings: Record<string, string>[] }).bindings[0]!['r']!.split('"')[1]!, 'base64url').toString());
      const { vmCurrentAssertion: _prior, ...request } = update.request;
      const create = { txHash: hashOf(9), signedAtMs: update.signedAtMs - MINUTE, request: { ...request, assertionVersion: '1',
        sealMerkleRoot: ethers.hexlify(first.merkleRoot), seal: { ...request.seal, merkleRoot: ethers.hexlify(first.merkleRoot) } } };
      await store.insert([
        { graph: RECORDS, subject: `${RECORDS}:${hashOf(9)}`, predicate: `${RECORDS}:ual`, object: `"${first.kaUal}"` },
        { graph: RECORDS, subject: `${RECORDS}:${hashOf(9)}`, predicate: `${RECORDS}:record`, object: `"${Buffer.from(JSON.stringify(create)).toString('base64url')}"` },
      ]);
      const kaId = first.reservedKaId!;
      const canonicalReceipt = { txHash: hashOf(9), blockNumber: 1, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot: first.merkleRoot,
        publisherAddress: wallet.address, authorAddress: wallet.address, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId };
      chain.answers.set(hashOf(9), { status: 'confirmed', publish: { ...canonicalReceipt, blockTimestamp: 0 }, canonicalReceipt });
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      vi.spyOn(node.agent, 'finalizeRecoveredQueuedKnowledgeAssetVmPublish').mockResolvedValue(undefined);
      await expect(node.agent.settleOpenPublish(second.kaUal)).rejects.toMatchObject({ txHash: hashOf(1) });
    });
  });

  it('holds nothing back for good when the proof which version it wrote is missing, and is still recorded later', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    chain.mine(second);
    const receipt = chain.receipts.get(hashOf(1))!;
    chain.receipts.clear();
    await expect(node.agent.settleOpenPublish(second.kaUal)).rejects.toThrow('is not confirmed yet');
    later(16 * MINUTE);
    await expect(node.agent.settleOpenPublish(second.kaUal)).resolves.toBe(false);
    expect(await records()).toHaveLength(1);
    chain.receipts.set(hashOf(1), receipt);
    await settleUnconfirmedPublishes(node.agent);
    await expectRecorded(node, first, second);
  });

  it('is forgotten a week after it was sent when no endpoint can prove which version it wrote', async () => {
    const { second, ...node } = await timedOutUpdate();
    chain.mine(second);
    chain.receipts.clear();
    later(8 * 24 * 60 * MINUTE);
    await settleUnconfirmedPublishes(node.agent);
    expect(await records()).toEqual([]);
  });
});
