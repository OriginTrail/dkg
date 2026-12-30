import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type CanonicalFinalizationReceiptReadOptions, type CanonicalFinalizationReceiptResolution, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { MemoryLayer, TypedEventBus, buildAuthorAttestationTypedData, buildUpdateAuthorAttestationTypedData, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, decodeAccessResponse, ed25519Sign, encodeAccessRequest, generateEd25519Keypair, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { AccessHandler, RESERVED_UAL_PRED, generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope, readLocallyTrustedKnowledgeAssetControlEnvelope, replaceLocallyTrustedKnowledgeAssetControlEnvelope, type UpdateOptions } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssertionFinalizeResult } from '../src/assertion-finalize-types.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { clearSharesOfGraph } from '../src/internal/clear-shares-beside-publish.js';
import { hasOpenPublish, isPublishOpen, runQueuedPublish, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { keepTransaction, readRecords } from '../src/late-publish-store.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';
import { stopWork, timerTurn } from './_helpers/timer-turn.js';

const contextGraphId = 'late-update';
const name = 'asset';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const MINUTE = 60_000;
const RECORDS = 'urn:dkg:local:unconfirmed-publishes';
const META = contextGraphMetaUri(contextGraphId);
const contextGraphUri = `did:dkg:context-graph:${contextGraphId}`;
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
  /** Mined while the node still waits for it. */
  inTime = false;
  constructor() { super('mock:31337', wallet.address); }
  override async getEvmChainId() { return 31337n; }
  override async getKnowledgeAssetsLifecycleAddress() { return `0x${'11'.repeat(20)}`; }
  owner = wallet.address;
  async getKnowledgeAssetOwner() { return this.owner; }
  override async updateKnowledgeCollectionV10(params: Parameters<MockChainAdapter['updateKnowledgeCollectionV10']>[0]) {
    if (this.refuseBeforeSigning) throw this.refuseBeforeSigning;
    const txHash = hashOf(this.sent.length + 1);
    await params.onBroadcast?.({ txHash } as never);
    this.sent.push(txHash);
    await this.onSigned();
    if (this.confirms) return { ...this.txResult(true), hash: txHash, publisherAddress: wallet.address };
    if (this.inTime) return { success: true, hash: txHash, blockNumber: 7, txIndex: 0, publisherAddress: wallet.address };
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
  has(sealed: Pick<AssertionFinalizeResult, 'merkleRoot'>, version: bigint) {
    this.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(sealed.merkleRoot), rootCount: version,
      latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 7 });
    this.getMerkleRootCount = async () => version;
    this.getLatestMerkleRoot = async () => sealed.merkleRoot;
    this.getLatestMerkleRootAuthor = async () => wallet.address;
    this.getKAContextGraphId = async () => 5n;
    this.isContextGraphActiveOnChain = async () => true;
  }
  /** The update is mined and final. The adapter calls a mined transaction that created no asset "unrecognized". */
  mine(sealed: Pick<AssertionFinalizeResult, 'merkleRoot' | 'reservedKaId'>, { hash = hashOf(1), merkleRoot = sealed.merkleRoot, version = 2n, author = wallet.address } = {}) {
    const kaId = sealed.reservedKaId!;
    this.has(sealed, version);
    this.answers.set(hash, { status: 'unrecognized' });
    this.receipts.set(hash, { txHash: hash, blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot,
      publisherAddress: wallet.address, authorAddress: author, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId, assertionVersion: version });
  }
}

/** Unless a test says otherwise, the transaction is mined after the wait for it has ended. */
describe.each(['public', 'private'] as const)('an update of a named asset in a %s graph', (access) => {
  const withPrivatePart = access === 'private';
  let store: OxigraphStore;
  let chain: UpdateChain;
  const allocator = makeTestKaNumberAllocator();
  beforeEach(() => { store = new OxigraphStore(); chain = new UpdateChain(); chain.getContextGraphAccessPolicy = async () => withPrivatePart ? 1 : 0; });
  const started: DKGAgent[] = [];
  afterEach(async () => { await stopWork(started); vi.useRealTimers(); await store.close(); });
  const later = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

  /** A node process over the same store. */
  async function startNode() {
    const { agent, publisher } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
    Object.assign(agent, {
      kaNumberAllocator: allocator, reconciledKaAuthors: new Set(),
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
    started.push(agent as DKGAgent);
    return { agent: agent as DKGAgent, publisher,
      publish: () => (agent as DKGAgent).publishFromFinalizedAssertion(contextGraphId, name),
      history: () => agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address }) };
  }
  type Node = Awaited<ReturnType<typeof startNode>>;
  const records = async () => {
    const found = await store.query(`SELECT ?tx WHERE { GRAPH <${RECORDS}> { ?tx <${RECORDS}:record>|<${RECORDS}:direct-record> ?r } }`);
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
  /** `/api/update` with the public content `label` and the private content `secret`, signed by the asset's owner, or by `signer`. */
  async function directUpdate({ agent }: { agent: DKGAgent }, kaId: bigint, label: string, secret?: string, access: Pick<UpdateOptions, 'accessPolicy' | 'allowedPeers'> = {}, signer = wallet) {
    const quad = (predicate: string, object: string): Quad => ({ subject: 'urn:asset', predicate, object: `"${object}"`, graph: '' });
    const send = async (root: Uint8Array) => {
      const typed = buildUpdateAuthorAttestationTypedData({ chainId: 31337n, kav10Address: `0x${'11'.repeat(20)}`, kaId,
        newMerkleRoot: root, authorAddress: signer.address, schemeVersion: 1 });
      const signature = ethers.Signature.from(await signer.signTypedData(typed.domain, typed.types, typed.message));
      return agent.update(kaId, contextGraphId, [quad('urn:label', label)], secret === undefined ? [] : [quad('urn:secret', secret)], { ...access, precomputedUpdateAttestation: {
        expectedNewMerkleRoot: root, authorAddress: signer.address, schemeVersion: 1,
        signature: { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) } } });
    };
    // The refusal of a wrong root names the right one.
    const refusal: Error = await send(new Uint8Array(32)).then(() => { throw new Error('not refused'); }, (error: Error) => error);
    const merkleRoot = ethers.getBytes(/yielded (0x[0-9a-f]{64})/.exec(refusal.message)![1]!);
    return { merkleRoot, reservedKaId: kaId, send: () => send(merkleRoot) };
  }
  const updateDirectly = async (...input: Parameters<typeof directUpdate>) => (await directUpdate(...input)).send();
  async function firstPublished() {
    const node = await startNode();
    await node.agent.assertion.create(contextGraphId, name);
    await write(node, 'first');
    const first = await sealAndShare(node);
    chain.has(first, 1n);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed' });
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: bare(first) });
    return { ...node, first };
  }
  async function publishedOnce() {
    const { first, ...node } = await firstPublished();
    const second = await shareVersion(node, 'second', 'vm');
    return { ...node, first, second };
  }
  async function timedOutUpdate() {
    const node = await publishedOnce();
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(node.first) });
    return node;
  }
  /** The node takes a version over that another node has published, with the public content `label` where that matters. */
  async function holdFromElsewhere(ual: string, kaId: bigint, version: number, merkleRoot: Uint8Array, label?: string) {
    if (label !== undefined) {
      const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, version));
      await store.dropGraph(graph);
      await store.insert([{ graph, subject: 'urn:asset', predicate: 'urn:label', object: `"${label}"` }]);
    }
    await store.deleteByPattern({ graph: META, subject: ual });
    await store.insert(generateGraphKnowledgeAssetMetadata(
      { ual, contextGraphId, assertionVersion: `${version}`, merkleRoot, publicTripleCount: 1, privateTripleCount: 0, publisherPeerId: 'other',
        assertionGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, version)),
        accessPolicy: withPrivatePart ? 'ownerOnly' : 'public', timestamp: new Date(0) },
      { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
        provenance: { batchId: kaId, materializedVersion: { blockNumber: 9, txIndex: 0 } } } }));
  }
  /** The access settings that this node keeps as its own for the published version. */
  async function ownSettings(ual: string) {
    const rows = await store.query(`CONSTRUCT { <${ual}> ?p ?o } WHERE { GRAPH <${META}> { <${ual}> ?p ?o } }`);
    return readLocallyTrustedKnowledgeAssetControlEnvelope(store, META, ual, rows.type === 'quads' ? rows.quads : []);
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
    expect(await ownSettings(second.kaUal)).toEqual({ accessPolicy: withPrivatePart ? 'ownerOnly' : 'public', publisherPeerId: 'peer', allowedPeers: [] });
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

  const DKG = 'http://dkg.io/ontology/';
  /** What the asset's metadata names, whoever wrote it. */
  async function stored(graph: string, subject: string, predicate: string) {
    const rows = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { <${subject}> <${DKG}${predicate}> ?o } }`);
    return rows.type === 'bindings' ? rows.bindings.map(row => row['o']!) : [];
  }
  /** Settle while the metadata gets other access settings, before and after the version is written, and the share another sender. */
  async function settleBesideOtherSettings({ agent }: { agent: DKGAgent }, ual: string, place: 'beside' | 'instead of') {
    const change = async () => {
      if (place === 'instead of') await store.deleteByPattern({ graph: META, subject: ual, predicate: `${DKG}accessPolicy` });
      await store.insert([['accessPolicy', 'allowList'], ['allowedPeer', 'peer-x']].map(([predicate, value]) =>
        ({ graph: META, subject: ual, predicate: `${DKG}${predicate}`, object: `"${value}"` })));
    };
    const shares = await store.query(`SELECT ?g ?s ?o WHERE { GRAPH ?g { ?s <${DKG}publisherPeerId> ?o } FILTER(CONTAINS(STR(?g), "_shared_memory_meta")) }`);
    const rows = shares.type === 'bindings' ? shares.bindings : [];
    expect(rows).not.toEqual([]);
    for (const { g, s, o } of rows) {
      const row = { graph: g!, subject: s!, predicate: `${DKG}publisherPeerId`, object: o! };
      await store.delete([row]);
      await store.insert([{ ...row, object: '"other"' }]);
    }
    const handler = agent.getOrCreateFinalizationHandler();
    const write = handler.handleChainReconciledKC.bind(handler);
    const written = vi.spyOn(handler, 'handleChainReconciledKC').mockImplementation(async (...input) => {
      const outcome = await write(...input);
      await change();
      return outcome;
    });
    await change();
    await timerTurn(agent);
    expect(written).toHaveBeenCalledOnce();
    expect(await stored(META, ual, 'allowedPeer')).toContain('"peer-x"');
    expect(await records()).toEqual([]);
  }

  it.each(['beside', 'instead of'] as const)('takes its access settings from the kept transaction, with others %s them in the metadata', async (place) => {
    const { second, ...node } = await timedOutUpdate();
    chain.mine(second);
    await settleBesideOtherSettings(node, second.kaUal, place);
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(second) });
    expect(await ownSettings(second.kaUal)).toEqual({ accessPolicy: withPrivatePart ? 'ownerOnly' : 'public', publisherPeerId: 'peer', allowedPeers: [] });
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
    await timerTurn(restarted.agent);
    expect(await restarted.history()).toMatchObject({ vmCurrentAssertion: bare(first) });

    chain.mine(second);
    await timerTurn(restarted.agent);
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
    await timerTurn(node.agent);
    await expectRecorded(node, first, second);
  });

  it('is recorded also when the first read of what it carries failed', async () => {
    const { first, second, ...node } = await publishedOnce();
    vi.spyOn(node.agent, 'resolveFinalizedAssertionVmPublishIntent').mockRejectedValueOnce(new Error('store is busy'));
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
    expect(await records()).toHaveLength(1);
    chain.mine(second);
    await timerTurn(node.agent);
    await expectRecorded(node, first, second);
  });

  it('is in the store before it is sent, and asked about by no timer turn while its own publish waits', async () => {
    const { first, second, ...node } = await publishedOnce();
    chain.onSigned = async () => {
      expect(await records()).toHaveLength(1);
      chain.mine(second);
      await timerTurn(node.agent);
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });
    };
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
    await timerTurn(node.agent);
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
      await node.agent['workLifetime'].drain();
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
    await timerTurn(node.agent);
    await expect(node.publish()).rejects.toThrow(/is confirmed, but its content is not recorded as published yet.*does not match queued seal/);
    expect(await node.history()).toMatchObject({ state: 'promoted', vmCurrentAssertion: bare(first) });
    expect(chain.sent).toHaveLength(1);
  });

  it('holds newer content back, and is recorded once its own content, which that replaced, is shared again', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    // No node knows the transaction for a while, so newer content is shared. Then it turns up again.
    later(3 * MINUTE);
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

  it('keeps its content while it is open: a direct update of other content is not staged over it', async () => {
    const { first, second, ...node } = await timedOutUpdate();
    await expect(updateDirectly(node, second.reservedKaId!, 'second', 'of another update')).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
    chain.mine(second);
    await timerTurn(node.agent);
    await expectRecorded(node, first, second);
    expect(chain.sent).toHaveLength(1);
  });

  if (withPrivatePart) {
    it('is not recorded with other private content, and a direct update that brings the right one back records it unsent', async () => {
      const { first, second, ...node } = await timedOutUpdate();
      const scope = createGraphKnowledgeAssetScope(second.kaUal, 2);
      const secrets = new PrivateContentStore(store, new GraphManager(store));
      const [own] = await secrets.getKnowledgeAssetPrivateTriples(contextGraphId, scope);
      await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [{ ...own!, object: '"of another draft"' }]);
      chain.mine(second);
      await timerTurn(node.agent);
      await expect(node.publish()).rejects.toThrow('no longer holds the private part of the published version');
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });
      expect(await records()).toHaveLength(1);
      await expect(updateDirectly(node, second.reservedKaId!, 'something else')).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });

      await expect(updateDirectly(node, second.reservedKaId!, 'second', 'secret second')).resolves.toMatchObject({
        status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
      await expectRecorded(node, first, second);
      expect(chain.sent).toHaveLength(1);
    });

    it('keeps its private part beside a direct update that comes once a sync has brought its version: that is the next one', async () => {
      const { second, ...node } = await timedOutUpdate();
      later(3 * MINUTE);
      await timerTurn(node.agent); // No node knows the transaction, so other content no longer waits for it.
      chain.has(second, 2n);
      await holdFromElsewhere(second.kaUal, second.reservedKaId!, 2, second.merkleRoot, 'second');
      await expect(updateDirectly(node, second.reservedKaId!, 'third', 'secret third')).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(2) });
      const secrets = new PrivateContentStore(store, new GraphManager(store));
      const secretsOf = async (version: number) => (await secrets.getKnowledgeAssetPrivateTriples(
        contextGraphId, createGraphKnowledgeAssetScope(second.kaUal, version))).map(({ object }) => object);
      expect(await secretsOf(2)).toEqual(['"secret second"']);
      expect(await secretsOf(3)).toEqual(['"secret third"']);
    });

    it('is still open to a sync when it is mined after new content no longer waited for it, and its private part is missing', async () => {
      const { second, ...node } = await timedOutUpdate();
      later(3 * MINUTE);
      await timerTurn(node.agent);
      const scope = createGraphKnowledgeAssetScope(second.kaUal, 2);
      const secrets = new PrivateContentStore(store, new GraphManager(store));
      const [own] = await secrets.getKnowledgeAssetPrivateTriples(contextGraphId, scope);
      await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [{ ...own!, object: '"of another draft"' }]);
      const isOpen = () => isPublishOpen(node.agent, second.kaUal, () => {}, async (_about, ask) => (await ask(new AbortController().signal))()!);
      expect(await isOpen()).toBe(false);
      chain.mine(second);
      const receipt = chain.receipts.get(hashOf(1))!;
      chain.receipts.clear();
      expect(await isOpen(), 'no endpoint can prove which version it wrote').toBe(false);
      const adapter = chain as { resolveCanonicalFinalizationReceipt?: unknown };
      adapter.resolveCanonicalFinalizationReceipt = undefined;
      expect(await isOpen(), 'the adapter reads no such receipts').toBe(false);
      expect(await records(), 'for a recovery that can').toHaveLength(1);
      for (const status of ['pending', 'reorged', 'not-found'] as const) {
        adapter.resolveCanonicalFinalizationReceipt = async () => ({ status });
        expect(await isOpen(), `the endpoint that is asked for the receipt answers "${status}"`).toBe(true);
      }
      delete adapter.resolveCanonicalFinalizationReceipt;
      chain.receipts.set(hashOf(1), receipt);
      expect(await isOpen()).toBe(true);
      await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [own!]);
      expect(await isOpen()).toBe(false);
    });

    it('is not recorded by the sync that brings its version while its private part is missing, but by the timer once that is back', async () => {
      const { first, second, ...node } = await timedOutUpdate();
      later(3 * MINUTE);
      await timerTurn(node.agent); // No node knows the transaction, so new content no longer waits for it.
      const scope = createGraphKnowledgeAssetScope(second.kaUal, 2);
      const secrets = new PrivateContentStore(store, new GraphManager(store));
      const [own] = await secrets.getKnowledgeAssetPrivateTriples(contextGraphId, scope);
      await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [{ ...own!, object: '"of another draft"' }]);
      chain.mine(second);
      await holdFromElsewhere(second.kaUal, second.reservedKaId!, 2, second.merkleRoot, 'second');
      await store.dropGraph(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope)); // Used up, as after a publish.
      const receipts = vi.spyOn(chain, 'resolveCanonicalFinalizationReceipt');

      node.agent.onVersionConfirmed({ contextGraphId, ual: second.kaUal, merkleRoot: ethers.hexlify(second.merkleRoot) });
      await node.agent['workLifetime'].drain();

      expect(receipts.mock.calls).toEqual([[hashOf(1), { signal: expect.any(AbortSignal), includeKnowledgeAssetUpdates: true }]]);
      expect(await node.history()).toMatchObject({ state: 'promoted', vmCurrentAssertion: bare(first) });
      expect(await records()).toHaveLength(1);

      await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [own!]);
      await timerTurn(node.agent);
      await expectRecorded(node, first, second);
    });
  }

  describe('and the chain already has a third version from elsewhere', () => {
    const thirdRoot = new Uint8Array(32).fill(7);
    async function overtaken() {
      const node = await timedOutUpdate();
      chain.mine(node.second);
      chain.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(thirdRoot), rootCount: 3n,
        latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 9 });
      return node;
    }
    const holdThird = (ual: string, kaId: bigint) => holdFromElsewhere(ual, kaId, 3, thirdRoot);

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
      await timerTurn(node.agent);
      expect(await records()).toEqual([]);
    });

    it('is still waited for when it is signed again under its hash while the timer asks about the one of a week ago', async () => {
      const { second, ...node } = await overtaken();
      const [old] = await readRecords(store, second.kaUal);
      later(8 * 24 * 60 * MINUTE);
      const again = { ...old!, signedAtMs: Date.now() };
      const ask = chain.resolvePublishTransaction.bind(chain);
      vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce(async (hash) => {
        await keepTransaction(store, again);
        return ask(hash);
      });
      await timerTurn(node.agent);
      expect(await readRecords(store, second.kaUal)).toEqual([again]);
      expect(await hasOpenPublish(node.agent, second.kaUal), 'this node still waits for it').toBe(true);
      later(8 * 24 * 60 * MINUTE);
      await timerTurn((await startNode()).agent); // The first turn after a start also asks about old ones.
      expect(await records()).toEqual([]);
    });
  });

  it('is not forgotten as failed when it is mined meanwhile and its receipt cannot be read', async () => {
    const { second, ...node } = await timedOutUpdate();
    chain.answers.set(hashOf(1), { status: 'reverted' });
    let goOn = () => {};
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed')
      .mockReturnValueOnce(new Promise((resolve) => { goOn = () => resolve(true); }));
    await settleUnconfirmedPublishes(node.agent);
    await vi.waitFor(() => expect(look).toHaveBeenCalledOnce());
    chain.mine(second);
    vi.spyOn(chain, 'resolveCanonicalFinalizationReceipt').mockRejectedValueOnce(new Error('no answer'));
    await expect(node.agent.settleOpenPublish(second.kaUal)).rejects.toThrow('no answer');
    goOn();
    await node.agent['workLifetime'].drain();
    expect(await records()).toHaveLength(1);
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(second) });
    expect(await records()).toEqual([]);
  });

  it('is recorded beside a draft that was re-opened meanwhile, whose publish is then the third version', async () => {
    const { second, ...node } = await timedOutUpdate();
    await reopenShare(node);
    chain.mine(second);
    await timerTurn(node.agent);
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
    await timerTurn(node.agent);
    await expectRecorded(node, first, second);
  });

  it('is forgotten a week after it was sent when no endpoint can prove which version it wrote', async () => {
    const { second, ...node } = await timedOutUpdate();
    chain.mine(second);
    chain.receipts.clear();
    later(8 * 24 * 60 * MINUTE);
    await timerTurn(node.agent);
    expect(await records()).toEqual([]);
  });

  describe('that was sent with the direct call', () => {
    const secretOf = (label: string) => withPrivatePart ? `secret ${label}` : undefined;
    async function timedOutDirectUpdate(access: Parameters<typeof directUpdate>[4] = {}) {
      const node = await firstPublished();
      const second = await directUpdate(node, node.first.reservedKaId!, 'direct', secretOf('direct'), access);
      await expect(second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      return { ...node, second };
    }
    /** What this node shows as published. */
    const published = async ({ first }: { first: AssertionFinalizeResult }) => {
      const local = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual: first.kaUal });
      if (local.state !== 'confirmed') return local.state;
      const scope = createGraphKnowledgeAssetScope(first.kaUal, local.envelope.assertionVersion);
      const rows = await store.query(`SELECT ?o WHERE { GRAPH <${knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, scope)}> { ?s <urn:label> ?o } }`);
      const own = await new PrivateContentStore(store, new GraphManager(store)).getKnowledgeAssetPrivateTriples(contextGraphId, scope);
      return { version: local.envelope.assertionVersion, secrets: own.map(({ object }) => object),
        labels: rows.type === 'bindings' ? rows.bindings.map(row => row['o']) : [] };
    };
    const holds = (version: string, label: string) => ({ version, labels: [`"${label}"`], secrets: withPrivatePart ? [`"secret ${label}"`] : [] });

    it('is recorded by the timer after a restart, with its content', async () => {
      const node = await timedOutDirectUpdate();
      const restarted = await startNode();
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      await timerTurn(restarted.agent);
      expect(await published(node)).toMatchObject({ version: '1', labels: ['"first"'] });
      chain.mine(node.second);
      await timerTurn(restarted.agent);
      expect(await published(node)).toEqual(holds('2', 'direct'));
      expect(await records()).toEqual([]);
      expect(chain.sent).toHaveLength(1);
    });

    it('waits for a clear of the shares of its graph that has begun, and is recorded once it is mined', async () => {
      const node = await firstPublished();
      const second = await directUpdate(node, node.first.reservedKaId!, 'direct', secretOf('direct'));
      let clearIt = () => {};
      const mayClear = new Promise<void>((resolve) => { clearIt = resolve; });
      const clearRemainingSharedMemory = vi.fn(async (...args: Parameters<typeof node.publisher.clearRemainingSharedMemory>) => {
        await mayClear;
        await node.publisher.clearRemainingSharedMemory(...args);
      });
      const clearing = clearSharesOfGraph(node.agent, { clearRemainingSharedMemory }, { contextGraphId }, 'did:dkg:mock:31337/other/1', createOperationContext('publishFromSWM'));
      await vi.waitFor(() => expect(clearRemainingSharedMemory).toHaveBeenCalledOnce());

      const updating = expect(second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const sentBeside = chain.sent.length;
      clearIt();
      expect(await clearing).toEqual({});
      await updating;
      expect(sentBeside).toBe(0);

      chain.mine(second);
      await timerTurn(node.agent);
      expect(await published(node)).toEqual(holds('2', 'direct'));
      expect(await records()).toEqual([]);
    });

    it('keeps its shared copy when the shares of its graph are cleared right after a start 8 days later', async () => {
      const { first, second } = await timedOutDirectUpdate();
      later(8 * 24 * 60 * MINUTE);
      const node = await startNode();
      expect(await clearSharesOfGraph(node.agent, node.publisher, { contextGraphId }, 'did:dkg:mock:31337/other/1', createOperationContext('publishFromSWM')))
        .toEqual({ sharedMemoryClearError: expect.stringContaining('is still open') });
      chain.mine(second);
      await timerTurn(node.agent);
      expect(await published({ first })).toEqual(holds('2', 'direct'));
      expect(await records()).toEqual([]);
    });

    it.each([
      ['at once, when that came a quarter of an hour after it', 16, 'fails'],
      ['once it has failed, when that came a moment after it', 0, 'fails'],
      ['once it is no longer waited for, when that came a moment after it', 0, 'stays open'],
    ])('lets the version of another node be recorded %s, without another sync', async (_when, minutes, then) => {
      const { first: { kaUal, reservedKaId }, first, ...node } = await timedOutDirectUpdate();
      const { agent } = node;
      await agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
      await write(node, 'of the draft');
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      later(minutes * MINUTE);
      const merkleRoot = new Uint8Array(32).fill(7);
      chain.has({ merkleRoot }, 2n);
      await holdFromElsewhere(kaUal, reservedKaId!, 2, merkleRoot);
      agent.onVersionConfirmed({ contextGraphId, ual: kaUal, merkleRoot: ethers.hexlify(merkleRoot) });
      await agent['workLifetime'].drain();
      const elsewhere = ethers.hexlify(merkleRoot).slice(2);
      // For a quarter of an hour the update can still be mined, and new content waits for it. After that nothing does.
      const until = { state: 'created', vmCurrentAssertion: minutes === 0 ? bare(first) : elsewhere };
      expect(await node.history()).toMatchObject(until);
      await timerTurn(agent);
      expect(await node.history()).toMatchObject(until);
      expect(await records()).toHaveLength(1);

      if (then === 'fails') chain.answers.set(hashOf(1), { status: 'reverted' });
      else later(16 * MINUTE);
      await timerTurn(agent);
      expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM', vmCurrentAssertion: elsewhere });
      expect(JSON.stringify(await agent.assertion.query(contextGraphId, name))).toContain('of the draft');
      expect(await records()).toHaveLength(then === 'fails' ? 0 : 1);
    });

    it('is not sent again by a repeat: that waits, then gets its result, also once more after the timer recorded it', async () => {
      const { second, ...node } = await timedOutDirectUpdate();
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      await expect(second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1),
        message: expect.stringContaining('No second transaction was sent') });
      chain.mine(second);
      const confirmed = { status: 'confirmed', kaId: node.first.reservedKaId, ual: node.first.kaUal, onChainResult: { txHash: hashOf(1), blockNumber: 7 } };
      await expect(second.send()).resolves.toMatchObject(confirmed);
      expect(await published(node)).toEqual(holds('2', 'direct'));
      await expect(second.send()).resolves.toMatchObject(confirmed);
      expect(chain.sent).toHaveLength(1);

      later(25 * 60 * MINUTE);
      await expect(second.send()).rejects.toMatchObject({ txHash: hashOf(2) });
    });

    it('holds an update with other content back, which is the next version afterwards', async () => {
      const { second, ...node } = await timedOutDirectUpdate();
      const third = await directUpdate(node, second.reservedKaId, 'third', secretOf('third'));
      await expect(third.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      chain.mine(second);
      await expect(third.send()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('Send this update again') });
      expect(await published(node)).toEqual(holds('2', 'direct'));
      expect(chain.sent).toHaveLength(1);
      chain.inTime = true;
      await expect(third.send()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(2) } });
      expect(await published(node)).toEqual(holds('3', 'third'));
      expect(await records()).toEqual([]);
    });

    if (withPrivatePart) {
      it.each(['a turn of the timer', 'who replaces the content'])('does not keep %s waiting for its receipt when the node stops, and is recorded once that is here', async (who) => {
        const { first, second, ...node } = await timedOutDirectUpdate();
        const lifetime = node.agent['workLifetime'];
        // The version is here through a sync, but not the private part that this update published with it.
        chain.mine(second);
        await holdFromElsewhere(first.kaUal, first.reservedKaId!, 2, second.merkleRoot, 'direct');
        const scope = createGraphKnowledgeAssetScope(first.kaUal, 2);
        const secrets = new PrivateContentStore(store, new GraphManager(store));
        const [own] = await secrets.getKnowledgeAssetPrivateTriples(contextGraphId, scope);
        await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [{ ...own!, object: '"of another draft"' }]);
        later(16 * MINUTE);
        // At first no endpoint can prove what the update wrote, so new content no longer waits for it. Then none answers.
        const asked = vi.fn();
        const { promise: noAnswer, reject: end } = Promise.withResolvers<never>();
        const receipts = vi.spyOn(chain, 'resolveCanonicalFinalizationReceipt').mockResolvedValueOnce({ status: 'rejected' })
          .mockImplementationOnce((_hash, options) => {
            asked();
            options?.signal?.addEventListener('abort', () => end(options.signal!.reason));
            return noAnswer;
          });
        const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal); // It would end the wait too.
        let hasEnded = false;
        const settled = (who === 'a turn of the timer' ? timerTurn(node.agent) : node.agent.settleOpenPublish(first.kaUal))
          .finally(() => { hasEnded = true; });
        try {
          await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
          expect(hasEnded).toBe(false);
          lifetime.close(new Error('the node stops'));
          await vi.waitFor(() => expect(hasEnded).toBe(true));
          expect(await settled).toBe(who === 'a turn of the timer' ? undefined : false);
        } finally {
          end(new Error('the test is over'));
          limit.mockRestore();
          receipts.mockRestore();
        }
        expect(await records()).toHaveLength(1);
        expect(await node.history()).toMatchObject({ vmCurrentAssertion: bare(first) });

        lifetime.open();
        await secrets.replaceKnowledgeAssetPrivateTriples(contextGraphId, scope, [own!]);
        await timerTurn(node.agent);
        expect(await records()).toEqual([]);
        expect(await published({ first })).toEqual(holds('2', 'direct'));
        expect(chain.sent).toHaveLength(1);
      });
    }

    const withAccess = (node: Awaited<ReturnType<typeof timedOutDirectUpdate>>, access: Parameters<typeof directUpdate>[4]) =>
      updateDirectly(node, node.second.reservedKaId, 'direct', secretOf('direct'), access);
    const readers = (...allowedPeers: string[]) => ({ accessPolicy: 'allowList' as const, allowedPeers });
    /** What another node gets when it asks for the private part of the published version. */
    async function fetchedBy({ first: { kaUal } }: { first: AssertionFinalizeResult }, peerId: string) {
      // The published version is looked up only in a graph that the node knows.
      await store.insert([{ graph: META, subject: contextGraphUri, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${DKG}ContextGraph` }]);
      const { publicKey, secretKey } = await generateEd25519Keypair();
      const answer = decodeAccessResponse(await new AccessHandler(store, new TypedEventBus()).handler(encodeAccessRequest({
        kaUal, requesterPeerId: peerId, paymentProof: new Uint8Array(0), requesterPublicKey: publicKey,
        requesterSignature: await ed25519Sign(new TextEncoder().encode(kaUal), secretKey),
      }), peerId as never));
      if (!withPrivatePart) return 'nothing private';
      return answer.granted ? /"(.*)"/.exec(new TextDecoder().decode(answer.nquads))?.[1] : 'refused';
    }
    const first = { status: 'confirmed', onChainResult: { txHash: hashOf(1) } };
    const next = { status: 'confirmed', onChainResult: { txHash: hashOf(2) } };
    const allowedPeers = async ({ first: { kaUal } }: { first: AssertionFinalizeResult }) => {
      const rows = await store.query(`SELECT ?peer WHERE { GRAPH <${META}> { <${kaUal}> <http://dkg.io/ontology/allowedPeer> ?peer } } ORDER BY ?peer`);
      return rows.type === 'bindings' ? rows.bindings.map(row => row['peer']) : [];
    };

    it('is repeated by a call that names the same peers in another order, and not by one that names others', async () => {
      const node = await timedOutDirectUpdate({ accessPolicy: 'allowList', allowedPeers: ['peer-b', 'peer-a'] });
      chain.mine(node.second);
      await timerTurn(node.agent);
      expect(await allowedPeers(node)).toEqual(['"peer-a"', '"peer-b"']);
      await expect(withAccess(node, { accessPolicy: 'allowList', allowedPeers: ['peer-a', ' peer-b', 'peer-a'] })).resolves.toMatchObject(first);
      expect(chain.sent).toHaveLength(1);

      chain.inTime = true;
      await expect(withAccess(node, { accessPolicy: 'allowList', allowedPeers: ['peer-a'] })).resolves.toMatchObject(next);
      expect(await published(node)).toEqual(holds('3', 'direct'));
      expect(await allowedPeers(node)).toEqual(['"peer-a"']);
    });

    it('is repeated by a call that names no access settings either, and not by one that names some', async () => {
      const node = await timedOutDirectUpdate();
      chain.mine(node.second);
      await timerTurn(node.agent);
      await expect(withAccess(node, { accessPolicy: undefined, allowedPeers: [] })).resolves.toMatchObject(first);
      expect(chain.sent).toHaveLength(1);
      chain.inTime = true;
      await expect(withAccess(node, { accessPolicy: 'ownerOnly' })).resolves.toMatchObject(next);
    });

    it('holds the same content with other access settings back while it is open, which is the next version afterwards', async () => {
      const node = await timedOutDirectUpdate({ accessPolicy: 'allowList', allowedPeers: ['peer-a', 'peer-b'] });
      const narrower = () => withAccess(node, { accessPolicy: 'allowList', allowedPeers: ['peer-a'] });
      await expect(narrower()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      chain.mine(node.second);
      await expect(narrower()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('Send this update again') });
      expect(await allowedPeers(node)).toEqual(['"peer-a"', '"peer-b"']);
      expect(chain.sent).toHaveLength(1);
      chain.inTime = true;
      await expect(narrower()).resolves.toMatchObject(next);
      expect(await allowedPeers(node)).toEqual(['"peer-a"']);
    });

    it('can be sent again when its transaction failed', async () => {
      const { second } = await timedOutDirectUpdate();
      chain.answers.set(hashOf(1), { status: 'reverted' });
      await expect(second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(2) });
    });

    it.each(['has', 'does not have'])('is forgotten by the timer when its transaction failed, also when the node %s a record of the asset', async (has) => {
      const node = await timedOutDirectUpdate();
      if (has !== 'has') await store.deleteByPattern({ graph: META, predicate: RESERVED_UAL_PRED, object: `"${node.first.kaUal}"` });
      chain.answers.set(hashOf(1), { status: 'reverted' });
      await timerTurn(node.agent);
      expect(await records()).toEqual([]);
      expect(await published(node)).toMatchObject({ version: '1' });
    });

    it('is not recorded when the transaction carries other content, or the chain has a newer version', async () => {
      const node = await timedOutDirectUpdate();
      chain.mine(node.second, { merkleRoot: new Uint8Array(32).fill(9) });
      await timerTurn(node.agent);
      chain.mine(node.second);
      chain.has({ merkleRoot: new Uint8Array(32).fill(7) }, 3n);
      await timerTurn(node.agent);
      expect(await published(node)).toMatchObject({ version: '1' });
      await expect(node.second.send()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('send your content as the next one') });
      expect(chain.sent).toHaveLength(1);
    });

    it('leaves the name of a share with other content free, as an update that is confirmed in time', async () => {
      const node = await publishedOnce();
      const update = await directUpdate(node, node.second.reservedKaId!, 'direct', secretOf('direct'));
      await expect(update.send()).rejects.toMatchObject({ txHash: hashOf(1) });
      chain.mine(update);
      await timerTurn(node.agent);
      expect(await published(node)).toEqual(holds('2', 'direct'));

      await node.agent.assertion.create(contextGraphId, name);
      expect(await node.history()).toMatchObject({ state: 'created', vmCurrentAssertion: ethers.hexlify(update.merkleRoot).slice(2) });
      await write(node, 'third');
      expect((await sealAndShare(node)).assertionVersion).toBe('3');
    });

    it.each([2n, 3n])('leaves a share with other content alone that ends while it is recorded, when it is mined as version %i', async (version) => {
      const node = await timedOutDirectUpdate();
      const kaUal = node.first.kaUal;
      const handler = node.agent.getOrCreateFinalizationHandler();
      const write = handler.handleChainReconciledKC.bind(handler);
      vi.spyOn(handler, 'handleChainReconciledKC').mockImplementationOnce(async (...input) => {
        const outcome = await write(...input);
        // The share got its number before, as the update did.
        await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ contextGraphId, shareOperationId: 'other-share', kaUal, assertionVersion: '2',
          quads: [{ subject: 'urn:asset', predicate: 'urn:label', object: '"shared"', graph: '' }], privateTripleCount: 0,
          publisherPeerId: 'peer', agentAddress: wallet.address, timestamp: new Date() });
        return outcome;
      });
      chain.mine(node.second, { version });
      await timerTurn(node.agent);
      expect(await published(node)).toEqual(holds(`${version}`, 'direct'));
      expect(await records()).toEqual([]);
      const shared = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(kaUal, 2));
      const rows = await store.query(`SELECT ?o WHERE { GRAPH <${shared}> { ?s <urn:label> ?o } }`);
      expect(rows.type === 'bindings' && rows.bindings.map(row => row['o'])).toEqual(['"shared"']);
    });

    it('is recorded also when the store is busy as its shared copy is taken away', async () => {
      const node = await timedOutDirectUpdate();
      const settings = 'urn:dkg:local:trusted-ka-controls';
      chain.mine(node.second);
      const before = await store.countQuads(settings);
      const query = store.query.bind(store);
      let refused = 0;
      const read = vi.spyOn(store, 'query').mockImplementation(async (text, ...options) => {
        // The access settings are the last thing that is written before it.
        if (text.startsWith('CONSTRUCT') && text.includes('/_verifiable_memory/') && await store.countQuads(settings) > before) {
          refused += 1;
          throw new Error('store is busy');
        }
        return query(text, ...options);
      });
      await timerTurn(node.agent);
      read.mockRestore();
      expect(refused).toBe(1);
      expect(await published(node)).toEqual(holds('2', 'direct'));
      expect(await records()).toEqual([]);
    });

    if (!withPrivatePart) {
      it('is not sent again when a copy from another node brought it under a higher number before the timer', async () => {
        const node = await timedOutDirectUpdate();
        chain.answers.set(hashOf(1), { status: 'pending-mempool' });
        later(16 * MINUTE);
        const other = await directUpdate(node, node.second.reservedKaId, 'other');
        await expect(other.send()).rejects.toMatchObject({ txHash: hashOf(2) });
        chain.mine(node.second);
        chain.mine(other, { hash: hashOf(2), version: 3n });
        const ual = node.first.kaUal;
        const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 3));
        await store.dropGraph(assertionGraph);
        await store.deleteByPattern({ graph: META, subject: ual });
        await store.insert([{ graph: assertionGraph, subject: 'urn:asset', predicate: 'urn:label', object: '"other"' }, ...generateGraphKnowledgeAssetMetadata(
          { ual, contextGraphId, assertionVersion: '3', assertionGraph, merkleRoot: other.merkleRoot, publicTripleCount: 1, privateTripleCount: 0,
            publisherPeerId: 'peer', accessPolicy: 'public', timestamp: new Date(0) },
          { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
            provenance: { batchId: other.reservedKaId, materializedVersion: { blockNumber: 7, txIndex: 0 } } } })]);
        await expect(other.send()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(2) } });
        expect(chain.sent).toHaveLength(2);
        expect(await published(node)).toEqual(holds('3', 'other'));
      });

      it('is not sent again when the node has taken it over from the chain before', async () => {
        const { first, second, ...node } = await timedOutDirectUpdate();
        chain.mine(second);
        await expect(node.agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
          contextGraphId, onChainCgId: '5', ual: first.kaUal, merkleRoot: second.merkleRoot, publisherAddress: wallet.address,
          kaId: second.reservedKaId, batchId: second.reservedKaId, versionBlock: 7, authorAddress: wallet.address,
        }, createOperationContext('system'))).resolves.toBe('promoted');
        await node.agent['workLifetime'].drain();
        await expect(second.send()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
        expect(await records()).toEqual([]);
        expect(chain.sent).toHaveLength(1);
      });
    }

    it('gives its result to a repeat that came while it ran, and only to that one', async () => {
      const node = await firstPublished();
      const update = await directUpdate(node, node.first.reservedKaId!, 'direct', secretOf('direct'));
      chain.inTime = true;
      let repeat: Promise<unknown> | undefined;
      chain.onSigned = async () => {
        repeat ??= update.send();
        await new Promise(resolve => setTimeout(resolve, 20));
      };
      await expect(update.send()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
      await expect(repeat).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
      expect(chain.sent).toHaveLength(1);
      await expect(update.send()).resolves.toMatchObject({ onChainResult: { txHash: hashOf(2) } });
    });

    it('gives its result to a repeat that came while it ran, also beside an open update from before', async () => {
      const node = await timedOutDirectUpdate();
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      later(16 * MINUTE);
      const other = await directUpdate(node, node.second.reservedKaId, 'other', secretOf('other'));
      chain.inTime = true;
      let repeat: Promise<unknown> | undefined;
      chain.onSigned = async () => {
        repeat ??= other.send();
        await new Promise(resolve => setTimeout(resolve, 20));
        vi.setSystemTime(Date.now() + 1_000);
      };
      await expect(other.send()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(2) } });
      await expect(repeat).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(2) } });
      expect(chain.sent).toHaveLength(2);
      expect(await records()).toHaveLength(1);
    });

    it('is not sent when a publish by name was sending as it came', async () => {
      const { second, ...node } = await publishedOnce();
      const direct = await directUpdate(node, second.reservedKaId!, 'direct', secretOf('direct'));
      let waiting: Promise<unknown> | undefined;
      chain.onSigned = async () => {
        waiting = expect(direct.send()).rejects.toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' });
        await new Promise(resolve => setTimeout(resolve, 20));
      };
      await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      await waiting;
      await expect(direct.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      expect(chain.sent).toHaveLength(1);
    });

    it('is refused beside a publish of the asset that has not come to its send, and refuses others while it runs', async () => {
      const { second, ...node } = await publishedOnce();
      const direct = await directUpdate(node, second.reservedKaId!, 'direct', secretOf('direct'));
      const busy = { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' };
      await runQueuedPublish(node.agent, second.kaUal, () => expect(direct.send()).rejects.toMatchObject(busy));
      expect(chain.sent).toHaveLength(0);
      chain.onSigned = async () => { await expect(node.publish()).rejects.toMatchObject(busy); };
      await expect(direct.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      expect(chain.sent).toHaveLength(1);
    });

    it('is recorded under the number that the chain gave it when another update was mined first', async () => {
      const node = await timedOutDirectUpdate();
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      later(16 * MINUTE);
      const other = await directUpdate(node, node.second.reservedKaId, 'other', secretOf('other'), readers('peer-a'));
      await expect(other.send()).rejects.toMatchObject({ txHash: hashOf(2) });
      chain.mine(node.second);
      chain.mine(other, { hash: hashOf(2), version: 3n });
      await timerTurn(node.agent);
      expect(await published(node)).toEqual(holds('3', 'other'));
      expect(await fetchedBy(node, 'peer-a')).toEqual(withPrivatePart ? 'secret other' : 'nothing private');
      await timerTurn(node.agent);
      expect(await records()).toEqual([]);
      await expect(other.send()).resolves.toMatchObject({ onChainResult: { txHash: hashOf(2) } });

      chain.inTime = true;
      await expect(updateDirectly(node, node.second.reservedKaId, 'next', secretOf('next'))).resolves.toMatchObject({ onChainResult: { txHash: hashOf(3) } });
      expect(await published(node)).toEqual(holds('4', 'next'));
    });

    it('does not hold others back when the newest version is another update of this node', async () => {
      const node = await timedOutDirectUpdate();
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      later(16 * MINUTE);
      const other = await directUpdate(node, node.second.reservedKaId, 'other', secretOf('other'));
      await expect(other.send()).rejects.toMatchObject({ txHash: hashOf(2) });
      chain.mine(other, { hash: hashOf(2) });
      chain.mine(node.second, { version: 3n });
      const next = await directUpdate(node, node.second.reservedKaId, 'next', secretOf('next'));
      await expect(next.send()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining(hashOf(1)) });
      // The other one took the place of its staged content here; the same update brings that back, unsent.
      await expect(node.second.send()).resolves.toMatchObject({ onChainResult: { txHash: hashOf(1) } });
      expect(await published(node)).toEqual(holds('3', 'direct'));
      expect(chain.sent).toHaveLength(2);
      chain.inTime = true;
      await expect(next.send()).resolves.toMatchObject({ onChainResult: { txHash: hashOf(3) } });
      expect(await published(node)).toEqual(holds('4', 'next'));
    });

    it('gives its result to a repeat only while no other update of the asset is open', async () => {
      const node = await timedOutDirectUpdate();
      chain.mine(node.second);
      await timerTurn(node.agent);
      await expect(node.second.send()).resolves.toMatchObject({ onChainResult: { txHash: hashOf(1) } });
      const other = await directUpdate(node, node.second.reservedKaId, 'other', secretOf('other'));
      await expect(other.send()).rejects.toMatchObject({ txHash: hashOf(2) });
      chain.answers.set(hashOf(2), { status: 'pending-mempool' });
      await expect(node.second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(2) });
      later(16 * MINUTE);
      await expect(node.second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(3) });
    });

    describe('beside an update with other content that was sent as the same version', () => {
      /** The one with the content "direct" is mined, and recorded by its repeat; the other one is still open. */
      async function recordedBesideOther() {
        const node = await timedOutDirectUpdate();
        chain.answers.set(hashOf(1), { status: 'pending-mempool' });
        later(16 * MINUTE);
        const other = await directUpdate(node, node.second.reservedKaId, 'other', secretOf('other'));
        await expect(other.send()).rejects.toMatchObject({ txHash: hashOf(2) });
        chain.answers.set(hashOf(2), { status: 'pending-mempool' });
        chain.mine(node.second);
        await expect(node.second.send()).resolves.toMatchObject({ onChainResult: { txHash: hashOf(1) } });
        expect(await published(node)).toEqual(holds('2', 'direct'));
        expect(await records()).toHaveLength(1);
        return node;
      }

      it('is sent again by a repeat while that one can still replace it', async () => {
        const node = await recordedBesideOther();
        await expect(node.second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(3) });
      });

      it('is sent again by a repeat also when no node knows that one just now, as it can still be mined', async () => {
        const node = await recordedBesideOther();
        chain.answers.delete(hashOf(2));
        later(3 * MINUTE);
        await timerTurn(node.agent);
        expect(await records(), 'the chain is asked about it again').toEqual([{ tx: expect.stringContaining(hashOf(2)) }]);
        await expect(node.second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(3) });
      });

      it.each(['waits', 'could not be done'])('gives its result to a repeat once that one has failed, also when what is left to do for it %s', async (left) => {
        const node = await recordedBesideOther();
        chain.answers.set(hashOf(2), { status: 'reverted' });
        const record = node.agent.recordVersionConfirmed.bind(node.agent);
        const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
        const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockImplementationOnce(async (version) => {
          if (left !== 'waits') return false;
          await mayGoOn;
          return record(version);
        });
        await settleUnconfirmedPublishes(node.agent);
        expect(look).toHaveBeenCalledOnce();
        if (left !== 'waits') await node.agent['workLifetime'].drain();
        expect(await records()).toHaveLength(1);
        await expect(node.second.send()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(1) } });
        expect(chain.sent).toHaveLength(2);

        // Other content is sent, and what is forgotten then is not its record.
        const next = await directUpdate(node, node.second.reservedKaId, 'next', secretOf('next'));
        await expect(next.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(3) });
        goOn();
        await timerTurn(node.agent);
        expect(await records()).toEqual([{ tx: expect.stringContaining(hashOf(3)) }]);
        chain.mine(next, { hash: hashOf(3), version: 3n });
        await timerTurn(node.agent);
        expect(await published(node)).toEqual(holds('3', 'next'));
        expect(await records()).toEqual([]);
      });
    });

    it('keeps the access settings that the call named, as an update that is confirmed in time', async () => {
      const inTime = await firstPublished();
      chain.inTime = true;
      const settings = readers('peer-a', 'peer-b');
      await updateDirectly(inTime, inTime.first.reservedKaId!, 'direct', secretOf('direct'), settings);
      const own = { ...settings, publisherPeerId: 'peer' };
      expect(await ownSettings(inTime.first.kaUal)).toEqual(own);
      const seen = async (node: { first: AssertionFinalizeResult }) => [await fetchedBy(node, 'peer-a'), await fetchedBy(node, 'peer-c')];
      const answers = withPrivatePart ? ['secret direct', 'refused'] : ['nothing private', 'nothing private'];
      expect(await seen(inTime)).toEqual(answers);

      await store.close();
      store = new OxigraphStore();
      Object.assign(chain, { inTime: false, sent: [] });
      const late = await timedOutDirectUpdate(settings);
      chain.mine(late.second);
      await timerTurn(late.agent);
      expect(await published(late)).toEqual(holds('2', 'direct'));
      expect(await seen(late)).toEqual(answers);
      expect(await ownSettings(late.first.kaUal)).toEqual(own);
    });

    /** Change the kept update as the node reads it. */
    async function changeKept(change: (request: Record<string, unknown>) => void) {
      const found = await store.query(`SELECT ?tx ?r WHERE { GRAPH <${RECORDS}> { ?tx <${RECORDS}:direct-record> ?r } }`);
      const [row] = found.type === 'bindings' ? found.bindings : [];
      const kept = { graph: RECORDS, subject: row!['tx']!, predicate: `${RECORDS}:direct-record`, object: row!['r']! };
      const record = JSON.parse(Buffer.from(kept.object.split('"')[1]!, 'base64url').toString('utf8'));
      change(record.request);
      await store.delete([kept]);
      await store.insert([{ ...kept, object: `"${Buffer.from(JSON.stringify(record), 'utf8').toString('base64url')}"` }]);
    }

    it.each(['beside', 'instead of'] as const)('takes its access settings from the kept transaction, with others %s them in the metadata', async (place) => {
      const node = await timedOutDirectUpdate(readers('peer-a'));
      const ual = node.first.kaUal;
      chain.mine(node.second);
      await settleBesideOtherSettings(node, ual, place);
      expect(await ownSettings(ual)).toEqual({ ...readers('peer-a'), publisherPeerId: 'peer' });
      expect(await stored(META, ual, 'publisherPeerId')).toEqual(['"peer"']);
      if (withPrivatePart) expect([await fetchedBy(node, 'peer-a'), await fetchedBy(node, 'peer-x')]).toEqual(['secret direct', 'refused']);
    });

    it('replaces the access settings that a received share left for the same version and content', async () => {
      const node = await timedOutDirectUpdate(readers('peer-a'));
      const ual = node.first.kaUal;
      await replaceLocallyTrustedKnowledgeAssetControlEnvelope(store, ual, { assertionVersion: '2', merkleRoot: node.second.merkleRoot },
        { accessPolicy: 'public', allowedPeers: [], publisherPeerId: 'other' });
      chain.mine(node.second);
      await timerTurn(node.agent);
      expect(await ownSettings(ual)).toEqual({ ...readers('peer-a'), publisherPeerId: 'peer' });
      expect(await stored(META, ual, 'accessPolicy')).toEqual(['"allowList"']);
      expect(await allowedPeers(node)).toEqual(['"peer-a"']);
      if (withPrivatePart) expect([await fetchedBy(node, 'peer-a'), await fetchedBy(node, 'peer-b')]).toEqual(['secret direct', 'refused']);
    });

    it('is for its owner only when the kept transaction names no access settings', async () => {
      const node = await timedOutDirectUpdate(readers('peer-a'));
      await changeKept((request) => { delete request.accessPolicy; delete request.allowedPeers; });
      chain.mine(node.second);
      await timerTurn(node.agent);
      expect(await published(node)).toEqual(holds('2', 'direct'));
      expect(await ownSettings(node.first.kaUal)).toEqual({ accessPolicy: 'ownerOnly', publisherPeerId: 'peer', allowedPeers: [] });
    });

    it('keeps its own access settings when the same content was sent with others after it, and only it was mined', async () => {
      const node = await timedOutDirectUpdate(readers('peer-a'));
      chain.answers.set(hashOf(1), { status: 'pending-mempool' });
      later(16 * MINUTE);
      await expect(withAccess(node, readers('peer-b'))).rejects.toMatchObject({ txHash: hashOf(2) });
      chain.mine(node.second);
      await timerTurn(node.agent);
      if (withPrivatePart) expect([await fetchedBy(node, 'peer-a'), await fetchedBy(node, 'peer-b')]).toEqual(['secret direct', 'refused']);
      expect(await ownSettings(node.first.kaUal)).toEqual({ ...readers('peer-a'), publisherPeerId: 'peer' });
    });

    describe('and was signed by an address that is not the one in the UAL', () => {
      const newOwner = new ethers.Wallet(`0x${'43'.repeat(32)}`);
      const signer = newOwner.address;
      const authors = async (ual: string) => {
        const rows = await store.query(`SELECT ?who WHERE { GRAPH <${META}> { <${ual}> <http://www.w3.org/ns/prov#wasAttributedTo> ?who } }`);
        return rows.type === 'bindings' ? rows.bindings.map(row => row['who']) : [];
      };

      it.each([['names that address', signer], ['without one names the author in the UAL', undefined]])('is recorded after a restart, and %s', async (_, address) => {
        const node = await timedOutDirectUpdate();
        await changeKept((request) => {
          expect(request.signerAddress).toBe(wallet.address);
          request.signerAddress = address;
        });
        chain.mine(node.second);
        chain.receipts.set(hashOf(1), { ...chain.receipts.get(hashOf(1))!, authorAddress: address ?? wallet.address });
        await timerTurn((await startNode()).agent);
        expect(await published(node)).toEqual(holds('2', 'direct'));
        expect(await authors(node.first.kaUal)).toEqual([`did:dkg:agent:${(address ?? wallet.address).toLowerCase()}`]);
        expect(await records()).toEqual([]);
      });

      it('starts with the settings of the new owner, not with the list of peers of the former one', async () => {
        const node = await firstPublished();
        const kaId = node.first.reservedKaId!;
        chain.inTime = true;
        await updateDirectly(node, kaId, 'former', secretOf('former'), readers('peer-a'));
        expect(await ownSettings(node.first.kaUal)).toEqual({ ...readers('peer-a'), publisherPeerId: 'peer' });

        Object.assign(chain, { inTime: false, owner: signer });
        const update = await directUpdate(node, kaId, 'direct', secretOf('direct'), {}, newOwner);
        await expect(update.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(2) });
        chain.mine(update, { hash: hashOf(2), version: 3n, author: signer });
        await timerTurn((await startNode()).agent);
        expect(await published(node)).toEqual(holds('3', 'direct'));
        expect(await authors(node.first.kaUal)).toEqual([`did:dkg:agent:${signer.toLowerCase()}`]);
        expect(await ownSettings(node.first.kaUal)).toEqual({ accessPolicy: withPrivatePart ? 'ownerOnly' : 'public', publisherPeerId: 'peer', allowedPeers: [] });
        expect(await stored(META, node.first.kaUal, 'allowedPeer')).toEqual([]);
        expect(await fetchedBy(node, 'peer-a')).toBe(withPrivatePart ? 'refused' : 'nothing private');
      });

      it('is not repeated by the same content that another address signed', async () => {
        const node = await timedOutDirectUpdate();
        await changeKept((request) => { request.signerAddress = signer; });
        await expect(node.second.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
        chain.mine(node.second);
        await expect(node.second.send()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
        expect(chain.sent).toHaveLength(1);
      });
    });

    it('holds others back for a week at most when its content is gone', async () => {
      const node = await timedOutDirectUpdate();
      for (const graph of await store.listGraphs()) if (graph.includes('/_shared_memory')) await store.dropGraph(graph);
      chain.mine(node.second);
      const other = await directUpdate(node, node.second.reservedKaId, 'other', secretOf('other'));
      await expect(other.send()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('that records it without a new transaction') });
      await expect(node.agent.settleOpenPublish(node.first.kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      later(8 * 24 * 60 * MINUTE);
      await node.agent.settleOpenPublish(node.first.kaUal);
      await expect(other.send()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(2) });
    });

    it.each(['second', 'direct'])('is not taken for a publish by name of the share "second" with the content "%s", which can follow as the answer says', async (label) => {
      const { first, second, ...node } = await publishedOnce();
      const update = await directUpdate(node, second.reservedKaId!, label, secretOf(label));
      await expect(update.send()).rejects.toMatchObject({ txHash: hashOf(1) });
      await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      chain.mine(update);
      await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
        message: expect.stringContaining(`Create the asset under its name again, ${label === 'second'
          ? 'open the published content with wm/pull-from (layer "vm") and edit it' : 'write the content that it should have'}, then`) });
      expect(await published({ first })).toEqual(holds('2', label));
      expect(chain.sent).toHaveLength(1);

      await node.agent.assertion.create(contextGraphId, name);
      if (label === 'second') await node.agent.assertion.pullFrom(contextGraphId, name, 'vm');
      await write(node, 'third');
      expect((await sealAndShare(node)).assertionVersion).toBe('3');
      chain.inTime = true;
      await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash: hashOf(2) } });
      const now = await published({ first });
      expect(now).toMatchObject({ version: '3', labels: expect.arrayContaining(['"third"']) });
      expect(now).toMatchObject({ labels: expect.not.arrayContaining(['"direct"']) });
    });

    it('holds a publish by name back while it is open', async () => {
      const { second, ...node } = await publishedOnce();
      await expect(updateDirectly(node, second.reservedKaId!, 'direct', secretOf('direct'))).rejects.toMatchObject({ txHash: hashOf(1) });
      await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: hashOf(1) });
      await expect(node.agent.settleOpenPublish(second.kaUal)).rejects.toMatchObject({ txHash: hashOf(1) });
      expect(chain.sent).toHaveLength(1);
    });
  });
});
