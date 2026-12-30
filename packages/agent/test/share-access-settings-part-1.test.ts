import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { MemoryLayer, TypedEventBus, buildUpdateAuthorAttestationTypedData, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, decodeAccessResponse, ed25519Sign, encodeAccessRequest, generateEd25519Keypair, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { AccessHandler, TripleStoreAsyncPromoteQueue, generateGraphKnowledgeAssetMetadata, generateSubGraphRegistration, type PromoteAttemptError, type UpdateOptions } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';

vi.setConfig({ testTimeout: 1_500_000, hookTimeout: 300_000 });
const contextGraphId = 'share-access-settings';
const name = 'asset';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const contract = `0x${'11'.repeat(20)}`;
const metaGraph = contextGraphMetaUri(contextGraphId);

type Named = Pick<UpdateOptions, 'accessPolicy' | 'allowedPeers'>;
/** What a caller names, and what `friend` and `somebody` then get when they ask for the private part. */
const settings = {
  none: undefined,
  ownerOnly: { accessPolicy: 'ownerOnly' },
  allowList: { accessPolicy: 'allowList', allowedPeers: ['friend'] },
  public: { accessPolicy: 'public' },
} as const satisfies Record<string, Named | undefined>;
type Setting = keyof typeof settings;
const everySetting = Object.keys(settings) as Setting[];
const readers = { ownerOnly: 'nobody', allowList: 'friend', public: 'friend, somebody' } as const;

class Chain extends MockChainAdapter {
  sent = 0;
  isRefusing = false;
  constructor() { super('mock:31337', wallet.address); }
  override async getEvmChainId() { return 31337n; }
  override async getKnowledgeAssetsLifecycleAddress() { return contract; }
  async getKnowledgeAssetOwner() { return wallet.address; }
  async getContextGraphAccessPolicy() { return 0; }
  async send(keep: (txHash: string) => Promise<unknown> | undefined): Promise<string> {
    if (this.isRefusing) throw new Error('not enough funds');
    const txHash = `0x${(++this.sent).toString(16).padStart(64, '0')}`;
    await keep(txHash);
    return txHash;
  }
  override async updateKnowledgeCollectionV10(params: Parameters<MockChainAdapter['updateKnowledgeCollectionV10']>[0]) {
    const hash = await this.send(async (txHash) => params.onBroadcast?.({ txHash } as never));
    return { success: true, hash, blockNumber: 7, txIndex: 0, publisherAddress: wallet.address };
  }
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

describe('who may read the private part of a shared version', () => {
  let store: OxigraphStore;
  let chain: Chain;
  const allocator = makeTestKaNumberAllocator();
  beforeEach(() => begin());
  afterEach(() => { vi.restoreAllMocks(); return store.close(); });
  function begin() { store = new OxigraphStore(); chain = new Chain(); }

  /** A node process over the same store. */
  async function startNode() {
    const { agent, publisher } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'owner', chain });
    delete agent.prepareAtomicAssertionShare;
    Object.assign(agent, {
      kaNumberAllocator: allocator, reconciledKaAuthors: new Set(), requiresRfc64ShareInventoryHandoffV1: () => false,
      localAgents: new Map([[wallet.address, { mode: 'custodial', privateKey: wallet.privateKey }]]),
      eventBus: new TypedEventBus(), namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(),
      resolveFinalizedAssertionPublishAuthor: async () => wallet.address, _resolveInlineEncryption: async () => ({}),
      createV10UpdateACKProvider: () => undefined, createV10ACKProvider: () => undefined, getContextGraphOnChainId: async () => '5',
      invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {}, retireLegacySwmAfterVerifiedVmTwin: async () => {},
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => applyPublishedNamedKaVmLifecycle(store, input),
      // A first publish without the network: the published copy and its record.
      publishFromSharedMemory: async (_graph: string, _selection: string, options: any) => {
        const { kaUal: ual, assertionVersion, reservedKaId, sharedMemoryScope, publicTripleCount, privateTripleCount, privateMerkleRoot } = options;
        const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, assertionVersion));
        const content: Quad[] = await agent._loadSelectedSWMQuads(contextGraphId, 'all', undefined, sharedMemoryScope);
        const txHash = await chain.send((hash) => options.onPhase?.(`chain:txsigned:tx-${hash}`, 'start'));
        await store.insert([...content.map(quad => ({ ...quad, graph: assertionGraph })), ...generateGraphKnowledgeAssetMetadata(
          { ual, contextGraphId, assertionVersion, assertionGraph, merkleRoot: options.precomputedAttestation.expectedMerkleRoot, publicTripleCount,
            privateTripleCount, privateMerkleRoot, publisherPeerId: 'owner', accessPolicy: 'ownerOnly', timestamp: new Date(0) },
          { status: 'confirmed', confirmation: { kind: 'finalized-materialization',
            provenance: { batchId: reservedKaId, materializedVersion: { blockNumber: 1, txIndex: 0 } } } })]);
        await publisher.clearPublishedKnowledgeAssetSwm(contextGraphId, sharedMemoryScope, undefined, createOperationContext('publishFromSWM'), ual, assertionVersion,
          { publicQuads: content, privateMerkleRoot });
        return { kaId: reservedKaId, ual, status: 'confirmed', kaManifest: [], onChainResult: { txHash, blockNumber: 7, batchId: reservedKaId, publisherAddress: wallet.address } };
      },
    });
    return agent as DKGAgent;
  }

  const identity = async (agent: DKGAgent, subGraphName?: string) => {
    const { reservedUal, kaNumber } = (await agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address, subGraphName }))!;
    return { ual: reservedUal!, kaId: BigInt(wallet.address) << 96n | BigInt(kaNumber!) };
  };
  const write = (agent: DKGAgent, label: string, withPrivatePart = true, subGraphName?: string) => agent.assertion.write(contextGraphId, name, {
    public: { '@id': 'urn:asset', 'urn:label': label }, ...(withPrivatePart ? { private: { '@id': 'urn:asset', 'urn:secret': `secret ${label}` } } : {}),
  } as never, { subGraphName });
  const finalize = (agent: DKGAgent) => agent.assertion.finalize(contextGraphId, name, { authorAgentAddress: wallet.address });
  const versionOf = async (agent: DKGAgent) => (await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).assertionVersion;
  const publish = (agent: DKGAgent) => expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).resolves.toMatchObject({ status: 'confirmed' });

  /** The ways to share a finalized draft. A queued share can't name settings. */
  const ways = {
    'swm/share': (agent: DKGAgent, access?: Named) => agent.assertion.promote(contextGraphId, name, { authorAgentAddress: wallet.address, ...access } as never),
    'a durable share': async (agent: DKGAgent, access?: Named) => {
      const { recoveryBinding } = await agent.assertion.prepareDurableShare(contextGraphId, name, { authorAgentAddress: wallet.address, ...access } as never);
      // The queue keeps the binding as JSON.
      return agent.assertion.promote(contextGraphId, name, { authorAgentAddress: wallet.address, recoveryBinding: JSON.parse(JSON.stringify(recoveryBinding)) });
    },
    'share-async': async (agent: DKGAgent) => {
      const queue = queueOf(agent);
      await queue.enqueue({ contextGraphId, assertionName: name, entities: 'all', agentAddress: wallet.address, authorAgentAddress: wallet.address });
      return runNext(agent, queue);
    },
  };
  type Way = keyof typeof ways;

  function queueOf(agent: DKGAgent) {
    const queue = new TripleStoreAsyncPromoteQueue(store);
    Object.defineProperty(agent, 'promoteQueue', { value: queue, configurable: true });
    return queue;
  }
  async function runNext(agent: DKGAgent, queue: TripleStoreAsyncPromoteQueue) {
    const claimed = (await queue.claimNext('worker'))!;
    const claimToken = claimed.lease!.claimToken;
    const authority = queue.createExecutionAuthority(claimed.jobId, claimToken, () => {});
    const { job } = await agent.assertion.prepareQueuedShare(claimed, authority);
    await queue.recordCommitMarker(job.jobId, claimToken, 'promoteStarted');
    try {
      const result = await agent.assertion.promote(contextGraphId, name, { agentAddress: wallet.address, authorAgentAddress: wallet.address,
        recoveryBinding: job.request.recoveryBinding!, executionAuthority: authority });
      await queue.recordCommitMarker(job.jobId, claimToken, 'swmInserted');
      await queue.succeed(job.jobId, claimToken, { promotedCount: result.promotedCount } as never);
      return result;
    } catch (error) {
      await queue.fail(job.jobId, claimToken, { message: String(error), retryable: false, classification: 'fatal', recordedAt: Date.now() });
      throw error;
    }
  }

  const stops = {
    'before its content is shared': (agent: DKGAgent) => {
      const publisher = agent.publisher as any;
      const replace = publisher.replaceExactKnowledgeAssetGraph.bind(publisher);
      return vi.spyOn(publisher, 'replaceExactKnowledgeAssetGraph').mockImplementation(async (...input: any[]) => {
        if (String(input[0]).includes('_shared_memory')) throw new Error('the store is gone');
        return replace(...input);
      });
    },
    'after its content is shared': (agent: DKGAgent) => vi.spyOn(agent.publisher as any, 'markSwmShareCompleteUnlocked').mockRejectedValue(new Error('the store is gone')),
    nowhere: undefined,
  };
  type Stop = keyof typeof stops;
  async function shareUntil(stop: Stop, agent: DKGAgent, way: Way, access?: Named) {
    const stopped = stops[stop]?.(agent);
    const shared = ways[way](agent, access);
    await (stopped ? expect(shared).rejects.toThrow(/the store is gone|post-commit step failed/) : expect(shared).resolves.toMatchObject({ publishReady: true }));
    stopped?.mockRestore();
  }

  /** `/api/update` with this content, signed by the asset's owner. */
  async function directUpdate(agent: DKGAgent, label: string, access?: Named, withPrivatePart = true) {
    const { kaId } = await identity(agent);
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
  async function refusedUpdate(agent: DKGAgent, access?: Named, withPrivatePart = true) {
    chain.isRefusing = true;
    await expect(directUpdate(agent, 'refused', access, withPrivatePart)).rejects.toThrow('not enough funds');
    chain.isRefusing = false;
  }
  const confirmedUpdate = (agent: DKGAgent, access?: Named, withPrivatePart = true) =>
    expect(directUpdate(agent, 'sent', access, withPrivatePart)).resolves.toMatchObject({ status: 'confirmed' });

  /** Another node of the same owner has published version 2, and this one has its metadata. */
  async function confirmedElsewhere(agent: DKGAgent) {
    const { ual, kaId } = await identity(agent);
    const root = ethers.getBytes(ethers.id('elsewhere'));
    await store.deleteByPattern({ graph: metaGraph, subject: ual });
    await store.insert(generateGraphKnowledgeAssetMetadata({ ual, contextGraphId, assertionVersion: '2',
      assertionGraph: knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, '2')),
      merkleRoot: root, publicTripleCount: 1, privateTripleCount: 1, privateMerkleRoot: ethers.getBytes(ethers.id('private elsewhere')),
      publisherPeerId: 'owner', accessPolicy: 'ownerOnly', timestamp: new Date(0) },
    { status: 'confirmed', confirmation: { kind: 'finalized-materialization', provenance: { batchId: kaId, materializedVersion: { blockNumber: 2, txIndex: 0 } } } }));
    chain.has(root, 2n);
  }

  async function edit(agent: DKGAgent, label: string, withPrivatePart = true, from: 'swm' | 'vm' = 'vm') {
    await agent.assertion.pullFrom(contextGraphId, name, from, { onConflict: 'replace' });
    await agent.assertion.discard(contextGraphId, name);
    await agent.assertion.create(contextGraphId, name);
    await write(agent, label, withPrivatePart);
  }
  /** Version 1 is published, for its owner only unless its share names others. */
  async function publishedFirst(access?: Named) {
    const agent = await startNode();
    await agent.assertion.create(contextGraphId, name);
    await write(agent, 'first');
    await ways['swm/share'](agent, access);
    chain.has(ethers.getBytes((await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).sealMerkleRoot), 1n);
    await publish(agent);
    return agent;
  }
  async function finalizedDraft() {
    const agent = await publishedFirst();
    await edit(agent, 'new');
    await finalize(agent);
    return agent;
  }

  /** Who of `friend` and `somebody` gets the private part that has this label. */
  async function readersOf(agent: DKGAgent, label = 'new', subGraphName?: string) {
    const { ual } = await identity(agent, subGraphName);
    await store.insert([{ graph: metaGraph, subject: `did:dkg:context-graph:${contextGraphId}`,
      predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/ContextGraph' }]);
    const { publicKey, secretKey } = await generateEd25519Keypair();
    const requesterSignature = await ed25519Sign(new TextEncoder().encode(ual), secretKey);
    const given: string[] = [];
    for (const peerId of ['friend', 'somebody', 'owner']) {
      const answer = decodeAccessResponse(await new AccessHandler(store, new TypedEventBus()).handler(encodeAccessRequest({
        kaUal: ual, requesterPeerId: peerId, paymentProof: new Uint8Array(0), requesterPublicKey: publicKey, requesterSignature }), peerId as never));
      if (!answer.granted) continue;
      expect(new TextDecoder().decode(answer.nquads)).toContain(`"secret ${label}"`);
      if (peerId !== 'owner') given.push(peerId);
    }
    return given.join(', ') || 'nobody';
  }
  async function publishedReaders(agent: DKGAgent, label?: string) {
    await publish(agent);
    return readersOf(agent, label);
  }

  /** What comes between a share and its repetition, and whose settings a version has whose shares name none. */
  const events: Record<string, { run: (agent: DKGAgent) => Promise<unknown>; stops: Stop[]; version: string; follows: Exclude<Setting, 'none'>; forgets?: true }> = {
    nothing: { run: async () => {}, stops: Object.keys(stops) as Stop[], version: '2', follows: 'ownerOnly' },
    'a refused update that names public': { run: (agent) => refusedUpdate(agent, settings.public), stops: ['before its content is shared'], version: '2', follows: 'ownerOnly', forgets: true },
    'a refused update that names ownerOnly': { run: (agent) => refusedUpdate(agent, settings.ownerOnly), stops: ['before its content is shared'], version: '2', follows: 'ownerOnly', forgets: true },
    'a refused update without a private part': { run: (agent) => refusedUpdate(agent, settings.public, false), stops: ['before its content is shared'], version: '2', follows: 'ownerOnly', forgets: true },
    'a confirmed update that names the friend': { run: (agent) => confirmedUpdate(agent, settings.allowList), stops: ['before its content is shared'], version: '3', follows: 'allowList', forgets: true },
    'a confirmed update that names none': { run: (agent) => confirmedUpdate(agent), stops: ['before its content is shared'], version: '3', follows: 'ownerOnly', forgets: true },
    'a version of another node and a refused update that names public': {
      run: async (agent) => { await confirmedElsewhere(agent); await refusedUpdate(agent, settings.public); },
      stops: ['before its content is shared'], version: '3', follows: 'ownerOnly', forgets: true },
  };

  describe.each(Object.keys(events))('after a share that stopped, and then %s', (event) => {
    const { run, stops: places, version, follows, forgets } = events[event]!;
    describe.each(places)('(the share stopped %s)', (stop) => {
      it.each([
        ['swm/share', 'swm/share', false], ['swm/share', 'swm/share', true], ['swm/share', 'a durable share', false], ['a durable share', 'a durable share', false], ['swm/share', 'share-async', false],
      ] as [Way, Way, boolean][])('is whom the last share names that names somebody (%s, repeated by %s, the node was started again: %s)', async (way, again, isRestarted) => {
        let combination = 0;
        for (const first of everySetting) for (const second of again === 'share-async' ? ['none'] as const : everySetting) {
          if (combination++ % 4 !== 0) continue;
          await store.close(); begin();
          let agent = await finalizedDraft();
          await shareUntil(stop, agent, way, settings[first]);
          await run(agent);
          if (isRestarted) agent = await startNode();
          await shareUntil('nowhere', agent, again, settings[second]);
          expect(await versionOf(agent)).toBe(version);
          // An operation that was announced as public does not say whether somebody named that. Without a record that
          // goes with the content, the version then has the settings of the one before it. The other node's version 2 is
          // for its owner only: what the refused update named here under that number was for other content.
          const last = second !== 'none' ? second : first !== 'none' && !(forgets && first === 'public') ? first : follows;
          expect(await publishedReaders(agent), `${first}, then ${second}`).toBe(readers[last]);
        }
      });
    });
  });

  describe.skip('the rest runs in another part', () => {
  it('is whom the last share names in a sub-graph as well', async () => {
    const subGraphName = 'notes';
    for (const first of everySetting) for (const second of everySetting) {
      await store.close(); begin();
      const agent = await startNode();
      await store.insert(generateSubGraphRegistration({ contextGraphId, subGraphName, createdBy: wallet.address, timestamp: new Date(0) }));
      await agent.assertion.create(contextGraphId, name, { subGraphName });
      await write(agent, 'new', true, subGraphName);
      const share = (access?: Named) => agent.assertion.promote(contextGraphId, name, { subGraphName, authorAgentAddress: wallet.address, ...access } as never);
      const stopped = stops['before its content is shared'](agent);
      await expect(share(settings[first])).rejects.toThrow('the store is gone');
      stopped.mockRestore();
      await expect(share(settings[second])).resolves.toMatchObject({ publishReady: true });
      expect(await readersOf(agent, 'new', subGraphName), `${first}, then ${second}`)
        .toBe(readers[second !== 'none' ? second : first !== 'none' ? first : 'ownerOnly']);
    }
  });

  it.each(Object.keys(stops) as Stop[])('is whom the last share names also for a first version, before and after it is published (the share stopped %s)', async (stop) => {
    for (const first of everySetting) for (const second of everySetting) {
      await store.close(); begin();
      const agent = await startNode();
      await agent.assertion.create(contextGraphId, name);
      await write(agent, 'new');
      await shareUntil(stop, agent, 'swm/share', settings[first]);
      await shareUntil('nowhere', agent, 'swm/share', settings[second]);
      const last = readers[second !== 'none' ? second : first !== 'none' ? first : 'ownerOnly'];
      expect(await readersOf(agent), `${first}, then ${second}`).toBe(last);
      expect(await publishedReaders(agent), `${first}, then ${second}`).toBe(last);
    }
  });

  describe('after shares that stopped, the first for the friend and the second for the owner only', () => {
    const between: Record<string, (agent: DKGAgent) => Promise<unknown>> = {
      nothing: async () => {},
      'a refused update': (agent) => refusedUpdate(agent, settings.public),
      'a confirmed update': (agent) => confirmedUpdate(agent, settings.public),
      'a version of another node': confirmedElsewhere,
    };
    it.each(Object.keys(between).flatMap((event) => (['swm/share', 'a durable share', 'share-async'] as const).map((way) => [event, way] as const)))(
      'is the owner when a third share names none (after %s, by %s)', async (event, way) => {
        const agent = await finalizedDraft();
        await shareUntil('before its content is shared', agent, 'swm/share', settings.allowList);
        await shareUntil('before its content is shared', agent, 'a durable share', settings.ownerOnly);
        await between[event]!(agent);
        await shareUntil('nowhere', agent, way);
        expect(await publishedReaders(agent)).toBe('nobody');
      });
    it('is whom the third share names', async () => {
      const agent = await finalizedDraft();
      await shareUntil('before its content is shared', agent, 'swm/share', settings.allowList);
      await shareUntil('before its content is shared', agent, 'swm/share', settings.ownerOnly);
      await confirmedUpdate(agent);
      await shareUntil('nowhere', agent, 'swm/share', settings.public);
      expect(await publishedReaders(agent)).toBe(readers.public);
    });
  });

  describe('after a public version, when a share for the owner only got no operation', () => {
    const refusals: Record<string, (agent: DKGAgent) => Promise<void>> = {
      'the store did not take it': async (agent) => {
        const insert = store.insert.bind(store);
        const refused = vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
          if (quads.some(({ predicate }) => predicate.endsWith('promoteOperationIntent'))) throw new Error('the store is gone');
          return insert(quads, ...rest);
        });
        await expect(ways['swm/share'](agent, settings.ownerOnly)).rejects.toThrow('the store is gone');
        refused.mockRestore();
      },
      'the curator refused it': async (agent) => {
        const curator = vi.spyOn(agent as any, 'buildCuratorAckConfirmer').mockResolvedValue(async () => ({ applied: false, rejected: true }));
        await expect(ways['swm/share'](agent, settings.ownerOnly)).rejects.toThrow();
        curator.mockRestore();
      },
    };
    it.each(Object.keys(refusals))('is the owner while the repeated shares name none, and else whom they name (%s)', async (refusal) => {
      for (const last of everySetting) {
        await store.close(); begin();
        const agent = await publishedFirst(settings.public);
        await edit(agent, 'new');
        await finalize(agent);
        await refusals[refusal]!(agent);
        await shareUntil('nowhere', agent, 'swm/share', settings[last]);
        expect(await publishedReaders(agent), last).toBe(readers[last === 'none' ? 'ownerOnly' : last]);
      }
    });
    it('is everybody when no share of the content names any, as in the version before', async () => {
      const agent = await publishedFirst(settings.public);
      await edit(agent, 'new');
      await shareUntil('nowhere', agent, 'swm/share');
      expect(await publishedReaders(agent)).toBe(readers.public);
    });
  });

  it.each(['a share', 'a refused update'])('is not whom %s named for a version that another node published with other content', async (by) => {
    for (const first of ['public', 'allowList'] as const) {
      await store.close(); begin();
      const agent = await publishedFirst();
      if (by === 'a share') {
        await edit(agent, 'new');
        await shareUntil('nowhere', agent, 'swm/share', settings[first]);
      } else await refusedUpdate(agent, settings[first]);
      await confirmedElsewhere(agent);
      await edit(agent, 'newer', true, by === 'a share' ? 'swm' : 'vm');
      await shareUntil('nowhere', agent, 'swm/share');
      expect(await versionOf(agent)).toBe('3');
      expect(await publishedReaders(agent, 'newer'), first).toBe('nobody');
    }
  });

  it('is whom the version before it names, once the shared content was changed', async () => {
    for (const first of everySetting) for (const second of everySetting) {
      await store.close(); begin();
      const agent = await finalizedDraft();
      await shareUntil('nowhere', agent, 'swm/share', settings[first]);
      await edit(agent, 'newer', true, 'swm');
      await shareUntil('nowhere', agent, 'swm/share', settings[second]);
      expect(await publishedReaders(agent, 'newer'), `${first}, then ${second}`).toBe(readers[second === 'none' ? 'ownerOnly' : second]);
    }
  });

  it('stays through the queue as the stopped share named it, also when the job is recovered', async () => {
    for (const first of everySetting) {
      await store.close(); begin();
      const agent = await finalizedDraft();
      await shareUntil('before its content is shared', agent, 'swm/share', settings[first]);
      const queue = queueOf(agent);
      const stopped = stops['before its content is shared'](agent);
      await expect(ways['share-async'](agent)).rejects.toThrow('the store is gone');
      stopped.mockRestore();
      const [job] = await queue.list({});
      expect(job).toMatchObject({ state: 'failed' });
      await queue.recover(job!.jobId);
      await expect(runNext(agent, queue)).resolves.toMatchObject({ publishReady: true });
      expect(await publishedReaders(agent), first).toBe(readers[first === 'none' ? 'ownerOnly' : first]);
    }
  });

  describe('a direct update while a share job of the draft is not finished', () => {
    const updates: Record<string, (agent: DKGAgent) => Promise<unknown>> = {
      'with a private part': (agent) => directUpdate(agent, 'sent', settings.public),
      'without a private part': (agent) => directUpdate(agent, 'sent', settings.public, false),
    };
    it.each(Object.keys(updates).flatMap((update) => [true, false].map((hasPrivatePart) => [update, hasPrivatePart] as const)))(
      'can be repeated later, and the job can be recovered (an update %s, a draft with one: %s)', async (update, hasPrivatePart) => {
        const agent = await publishedFirst();
        await edit(agent, 'new', hasPrivatePart);
        await finalize(agent);
        const queue = queueOf(agent);
        const stopped = stops['before its content is shared'](agent);
        await expect(ways['share-async'](agent)).rejects.toThrow('the store is gone');
        stopped.mockRestore();
        const [job] = await queue.list({});
        expect(job).toMatchObject({ state: 'failed' });
        await expect(updates[update]!(agent)).rejects.toMatchObject({
          code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS', retryable: true, message: expect.stringContaining(`dkg ka recover-share-job ${job!.jobId}`) });
        expect(chain.sent).toBe(1);
        await queue.recover(job!.jobId);
        await expect(runNext(agent, queue)).resolves.toMatchObject({ publishReady: true });
        expect(await versionOf(agent)).toBe('2');
        // The same update goes through now, and replaces the share that was not published.
        await expect(updates[update]!(agent)).resolves.toMatchObject({ status: 'confirmed' });
      });

    /** One attempt of the only job. Its failure is a final one unless `failure` says how the worker classifies it. */
    async function attempt(agent: DKGAgent, queue: TripleStoreAsyncPromoteQueue, failure?: Pick<PromoteAttemptError, 'classification' | 'retryable'>) {
      const claimed = (await queue.claimNext('worker'))!;
      const token = claimed.lease!.claimToken;
      const authority = queue.createExecutionAuthority(claimed.jobId, token, () => {});
      const { job } = await agent.assertion.prepareQueuedShare(claimed, authority);
      await queue.recordCommitMarker(job.jobId, token, 'promoteStarted');
      const error: unknown = await agent.assertion.promote(contextGraphId, name, { agentAddress: wallet.address, authorAgentAddress: wallet.address,
        recoveryBinding: job.request.recoveryBinding!, executionAuthority: authority }).then(() => undefined, (reason) => reason);
      if (error) await queue.fail(job.jobId, token, { message: String(error), classification: 'fatal', retryable: false, ...failure, recordedAt: Date.now() });
      else {
        await queue.recordCommitMarker(job.jobId, token, 'swmInserted');
        await queue.succeed(job.jobId, token, { promotedCount: 1 } as never);
      }
      return (await queue.getStatus(job.jobId))!;
    }
    const share = { contextGraphId, assertionName: name, entities: 'all', agentAddress: wallet.address, authorAgentAddress: wallet.address } as const;

    it.each([true, false])('waits only for the usual attempts of a job whose curator does not answer (a draft with a private part: %s)', async (hasPrivatePart) => {
      const agent = await publishedFirst();
      await edit(agent, 'new', hasPrivatePart);
      await finalize(agent);
      let now = Date.now();
      const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now });
      Object.defineProperty(agent, 'promoteQueue', { value: queue, configurable: true });
      const curator = vi.spyOn(agent as any, 'buildCuratorAckConfirmer').mockResolvedValue(async () => ({ applied: false }));
      const curatorAnswers = () => curator.mockResolvedValue(async () => ({ applied: true }));
      const waiting = { classification: 'transient', retryable: true } as const;
      const jobId = await queue.enqueue(share);
      const { maxRetries } = (await queue.getStatus(jobId))!.attempt;
      for (let count = 1; count <= maxRetries; count++, now += 3_600_000) {
        expect(await attempt(agent, queue, waiting)).toMatchObject({ state: 'failed_retrying', attempt: { count } });
        if (count < maxRetries) await expect(directUpdate(agent, 'sent')).rejects.toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS', retryable: true });
      }
      await expect(directUpdate(agent, 'sent')).resolves.toMatchObject({ status: 'confirmed' });
      if (hasPrivatePart) {
        // The private part under its number is the update's now.
        expect(await attempt(agent, queue)).toMatchObject({ state: 'failed', attempt: { lastError: { classification: 'fatal' } } });
        const retirable = await queue.retireFailedJob(jobId);
        if (retirable.outcome !== 'eligible') throw new Error(retirable.outcome);
        expect(await queue.retireFailedJob(jobId, { expectedJobSha256: retirable.jobSha256, acceptUnknownEffects: true })).toMatchObject({ outcome: 'retired' });
      } else {
        expect(await attempt(agent, queue, waiting)).toMatchObject({ state: 'failed_retrying' });
        now += 3_600_000;
        curatorAnswers();
        expect(await attempt(agent, queue)).toMatchObject({ state: 'succeeded' });
        // The draft is shared under the number that the update has.
        await expect(versionOf(agent)).rejects.toThrow('re-open the shared content with layer "swm"');
        await expect(agent.publishFromFinalizedAssertion(contextGraphId, name)).rejects.toThrow();
        await edit(agent, 'newer', false, 'swm');
      }
      curatorAnswers();
      await shareUntil('nowhere', agent, 'swm/share');
      expect(await versionOf(agent)).toBe('3');
      await publish(agent);
    });

    it('does not wait for a job whose share is too large', async () => {
      const agent = await finalizedDraft();
      const queue = queueOf(agent);
      const jobId = await queue.enqueue(share);
      const stopped = stops['before its content is shared'](agent);
      expect(await attempt(agent, queue, { classification: 'cap_exceeded', retryable: false })).toMatchObject({ state: 'failed' });
      stopped.mockRestore();
      expect(await queue.retireFailedJob(jobId)).toEqual({ outcome: 'ineligible' });
      await expect(directUpdate(agent, 'sent')).resolves.toMatchObject({ status: 'confirmed' });
      await queue.recover(jobId);
      expect(await attempt(agent, queue)).toMatchObject({ state: 'failed', attempt: { lastError: { classification: 'fatal' } } });
      expect(await queue.retireFailedJob(jobId)).toMatchObject({ outcome: 'eligible' });
    });
  });

  it('is passed on to the next version, and not as the operation was announced', async () => {
    const agent = await finalizedDraft();
    await shareUntil('before its content is shared', agent, 'swm/share', settings.public);
    await shareUntil('nowhere', agent, 'swm/share', settings.ownerOnly);
    await publish(agent);
    await edit(agent, 'newer');
    await confirmedUpdate(agent);
    expect(await readersOf(agent, 'sent')).toBe('nobody');
    await shareUntil('nowhere', agent, 'swm/share');
    expect(await publishedReaders(agent, 'newer')).toBe('nobody');
  });

  it('keeps the operation as it was announced when a repeated share names others', async () => {
    const agent = await finalizedDraft();
    const announced = async () => {
      const found = await store.query(`SELECT ?intent WHERE { GRAPH <${metaGraph}> { ?s <http://dkg.io/ontology/promoteOperationIntent> ?intent } }`);
      return found.type === 'bindings' ? found.bindings.map(({ intent }) => intent) : [];
    };
    await shareUntil('before its content is shared', agent, 'swm/share', settings.public);
    const before = await announced();
    expect(before).toHaveLength(1);
    await shareUntil('nowhere', agent, 'swm/share', settings.ownerOnly);
    expect(await announced()).toEqual(before);
  });

  it.each(['swm/share', 'a durable share'] as const)('is refused with settings that contradict each other, and stays as it was (%s)', async (way) => {
    const agent = await finalizedDraft();
    await shareUntil('nowhere', agent, way, settings.allowList);
    await expect(ways[way](agent, { accessPolicy: 'allowList' })).rejects.toThrow('allowList policy requires allowedPeers');
    await expect(ways[way](agent, { accessPolicy: 'public', allowedPeers: ['somebody'] })).rejects.toThrow('allowedPeers requires allowList policy');
    await shareUntil('nowhere', agent, way);
    expect(await publishedReaders(agent)).toBe('friend');
  });

  it.each(['a draft', 'an update'])('is nobody whom a refused update named, when the version before has no private part (%s)', async (by) => {
    const somebody = { accessPolicy: 'allowList', allowedPeers: ['somebody'] } as const;
    const agent = await publishedFirst();
    await edit(agent, by === 'a draft' ? 'plain' : 'new', by !== 'a draft');
    if (by === 'a draft') await finalize(agent);
    await refusedUpdate(agent, somebody);
    if (by === 'a draft') { await shareUntil('nowhere', agent, 'swm/share'); await publish(agent); } else await confirmedUpdate(agent, undefined, false);
    if (by === 'a draft') await edit(agent, 'new');
    await shareUntil('nowhere', agent, 'swm/share');
    expect(await versionOf(agent)).toBe('3');
    expect(await publishedReaders(agent)).toBe('nobody');
  });

  it('is still whom an update names that has a private part, for the versions after it', async () => {
    const agent = await publishedFirst();
    await edit(agent, 'new');
    await confirmedUpdate(agent, settings.allowList);
    await shareUntil('nowhere', agent, 'swm/share');
    expect(await publishedReaders(agent)).toBe('friend');
  });
  });
});
