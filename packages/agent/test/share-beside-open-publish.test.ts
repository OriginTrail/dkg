// SPDX-License-Identifier: Apache-2.0

/**
 * B came with a sync, and this node publishes it. The author's next share C of the same version arrives before the
 * result of that is known. Only B can be recorded as published once the transaction is mined, so C waits for the result.
 */
import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, assertionLifecycleUri, contextGraphMetaUri, createGraphKnowledgeAssetScope,
  createOperationContext, encodeWorkspacePublishRequest, knowledgeAssetLayerGraphUri, type buildAuthorAttestationTypedData,
} from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher, receivedShareAuthorRows, type AssertionFinalizeResult } from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { signedWorkspaceShare } from '../../publisher/test/_helpers/rootless-workspace.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';
import { timerTurn } from './_helpers/timer-turn.js';

const contextGraphId = 'share-beside-open-publish';
const name = 'asset';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const txHash = `0x${'ab'.repeat(32)}`;
const META = contextGraphMetaUri(contextGraphId);
const SHARED_META = `did:dkg:context-graph:${contextGraphId}/_shared_memory_meta`;
const RECORDS = 'urn:dkg:local:unconfirmed-publishes';
const MINUTE = 60_000;
const TAKEN = { applied: true };
const WAITS = { applied: false, retryable: true, reason: expect.stringContaining('KA_PUBLISH_OPEN') };

class Chain extends MockChainAdapter {
  answer: PublishTransactionResolution = { status: 'pending-mempool' };
  constructor() { super('mock:31337', wallet.address); }
  override async getKnowledgeAssetsLifecycleAddress() { return `0x${'11'.repeat(20)}`; }
  override async resolvePublishTransaction() { return this.answer; }
  /** The transaction with B is mined. */
  mine({ merkleRoot, reservedKaId: kaId }: AssertionFinalizeResult) {
    const receipt: CanonicalFinalizationReceipt = { txHash, blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot,
      publisherAddress: wallet.address, authorAddress: wallet.address, batchId: kaId, kaId, startKAId: kaId, endKAId: kaId };
    Object.assign(this, {
      readKnowledgeAssetVersionSnapshot: async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: 1n, latestAuthor: wallet.address,
        latestPublisher: wallet.address, blockNumber: 7 }),
      getMerkleRootCount: async () => 1n, getLatestMerkleRoot: async () => merkleRoot, getLatestMerkleRootAuthor: async () => wallet.address,
      getKAContextGraphId: async () => 5n, isContextGraphActiveOnChain: async () => true, getContextGraphAccessPolicy: async () => 0,
    });
    this.answer = { status: 'confirmed', publish: { ...receipt, blockTimestamp: 0 }, canonicalReceipt: receipt };
  }
}

describe('a share of a version that this node publishes', () => {
  let store: TripleStore;
  let closeStore: () => Promise<unknown>;
  let chain: Chain;
  beforeEach(async () => { ({ store, close: closeStore } = await openLaneStore()); chain = new Chain(); });
  afterEach(async () => { vi.restoreAllMocks(); await closeStore(); });

  /** The node holds B, its author's share, as a sync brings it: with the author as a claim. */
  async function nodeWithB() {
    const { agent } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain });
    /** The publish stops here before it signs its transaction, and gets no receipt in time. */
    let mayBeSent = Promise.resolve();
    Object.assign(agent, {
      kaNumberAllocator: makeTestKaNumberAllocator(), reconciledKaAuthors: new Set(), eventBus: new TypedEventBus(),
      namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(), resolveFinalizedAssertionPublishAuthor: async () => wallet.address,
      getContextGraphOnChainId: async () => '5', invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {},
      publishFromSharedMemory: vi.fn(async (...[, , options]: Parameters<DKGAgent['publishFromSharedMemory']>): Promise<never> => {
        await mayBeSent;
        await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
        throw createRpcTimeoutError('timed out waiting for a receipt', { txHash });
      }),
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => applyPublishedNamedKaVmLifecycle(store, input),
      // An open graph, which nothing but its shares is known of.
      contextGraphMetaProjection: { readContextGraphAuthorityFactsRevision: () => 0 }, getCgMeta: async () => undefined,
      resolveApprovedPrivateReplicaSwmAllowedPeersOverride: async () => undefined, isContextGraphSwmPublic: async () => true,
      rfc64LegacySwmApplyAllowedForScope: () => true, isCuratorOf: async () => false,
      resolveOnChainParticipantAgents: async () => null, resolveBeaconPinnedCuratorEoa: async () => null,
    });
    const node = agent as DKGAgent;
    await node.assertion.create(contextGraphId, name);
    await node.assertion.write(contextGraphId, name, { public: { '@id': 'urn:asset', 'urn:label': 'B' } } as never);
    const sealed: AssertionFinalizeResult = await node.assertion.finalize(contextGraphId, name, {
      authorAgentAddress: wallet.address,
      authorSignTypedData: async (typed: ReturnType<typeof buildAuthorAttestationTypedData>) => {
        const signature = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
        return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) };
      },
    } as never);
    await node.assertion.promote(contextGraphId, name);
    const rows = await quadsOf(SHARED_META);
    await store.dropGraph(SHARED_META);
    await store.insert(receivedShareAuthorRows(rows));
    return { agent: node, sealed, publish: () => node.publishFromFinalizedAssertion(contextGraphId, name),
      holdBack: () => { let go = () => {}; mayBeSent = new Promise<void>((resolve) => { go = resolve; }); return go; } };
  }
  type Node = Awaited<ReturnType<typeof nodeWithB>>;

  async function quadsOf(graph: string, subject?: string): Promise<Quad[]> {
    const from = subject ? `<${subject}>` : '?s';
    const result = await store.query(`CONSTRUCT { ${from} ?p ?o } WHERE { GRAPH <${graph}> { ${from} ?p ?o } }`);
    return result.type === 'quads' ? result.quads.map((quad) => ({ ...quad, graph })) : [];
  }
  const labelIn = async (layer: MemoryLayer, { sealed }: Node) =>
    (await quadsOf(knowledgeAssetLayerGraphUri(contextGraphId, layer, createGraphKnowledgeAssetScope(sealed.kaUal, 1)))).map(({ object }) => object).join();
  const shared = (node: Node) => labelIn(MemoryLayer.SharedWorkingMemory, node);
  const published = (node: Node) => labelIn(MemoryLayer.VerifiableMemory, node);

  /** C, the author's next share, made on another node, reaches this one. */
  async function cArrives({ agent, sealed }: Node, { version = '1', from = 'peer-two' } = {}) {
    const message = await signedWorkspaceShare(encodeWorkspacePublishRequest({
      contextGraphId, nquads: new TextEncoder().encode(`<urn:asset> <urn:label> "C" <did:dkg:context-graph:${contextGraphId}> .`), manifest: [],
      publisherPeerId: from, shareOperationId: 'op-C', timestampMs: Date.now() + 1_000, agentAddress: wallet.address.toLowerCase(),
      kaNumber: sealed.kaUal.split('/').at(-1)!, contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: sealed.kaUal, assertionVersion: version,
      publicTripleCount: 1, privateTripleCount: 0,
    }), wallet);
    return agent.getOrCreateSharedMemoryHandler().handle(message, from);
  }
  async function expectCWaits(node: Node) {
    expect(await cArrives(node)).toMatchObject(WAITS);
    expect(await shared(node)).toBe('"B"');
  }
  async function expectCTaken(node: Node) {
    expect(await cArrives(node)).toMatchObject(TAKEN);
    expect(await shared(node)).toBe('"C"');
  }
  async function expectBRecorded(node: Node) {
    expect(await published(node)).toBe('"B"');
    expect(await node.agent.assertion.history(contextGraphId, name, { agentAddress: wallet.address })).toMatchObject({
      state: 'published', vmCurrentAssertion: ethers.hexlify(node.sealed.merkleRoot).slice(2) });
  }
  const timesOut = (publish: Promise<unknown>) => expect(publish).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });

  /** The same node after a restart: nothing but the store is left. */
  const restarted = (node: Node): Node => ({ ...node, agent: Object.assign(Object.create(Object.getPrototypeOf(node.agent)), node.agent, {
    sharedMemoryHandler: undefined, writeLocks: new Map() }) as DKGAgent });

  it('takes its place when nothing is open, which one read of the store says', async () => {
    const node = await nodeWithB();
    const asking = vi.spyOn(node.agent, 'isAnyPublishOpen');
    await expectCTaken(node);
    expect(await cArrives(node, { version: '2' })).toMatchObject(TAKEN);
    expect(asking).toHaveBeenCalledTimes(2);

    const query = vi.spyOn(store, 'query');
    expect(await node.agent.isAnyPublishOpen(contextGraphId, node.sealed.kaUal)).toBe(false);
    expect(query).toHaveBeenCalledOnce();
  });

  it('waits while the publish runs, and before its transaction is sent', async () => {
    const node = await nodeWithB();
    const send = node.holdBack();
    const publishing = timesOut(node.publish());
    await vi.waitFor(() => expect(node.agent.publishFromSharedMemory).toHaveBeenCalledOnce());
    expect(await quadsOf(RECORDS)).toEqual([]);

    await expectCWaits(node);

    send();
    await publishing;
    chain.mine(node.sealed);
    await timerTurn(node.agent);
    await expectBRecorded(node);
  });

  it('waits while the transaction is open after the publish has stopped waiting for it, for however long', async () => {
    const node = await nodeWithB();
    await timesOut(node.publish());

    await expectCWaits(node);
    const later = Date.now() + 60 * MINUTE;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    await expectCWaits(node);
    vi.mocked(Date.now).mockRestore();

    chain.mine(node.sealed);
    await timerTurn(node.agent);
    await expectBRecorded(node);
  });

  // `peer` is where B comes from.
  it.each(['another', 'the same'])('waits also as the next version of %s publisher, also when the transaction is mined and not recorded yet', async (which) => {
    const node = await nodeWithB();
    const next = { version: '2', from: which === 'another' ? 'peer-two' : 'peer' };
    await timesOut(node.publish());
    expect(await cArrives(node, next)).toMatchObject(WAITS);

    chain.mine(node.sealed);
    expect(await cArrives(node, next)).toMatchObject(WAITS);
    expect(await shared(node)).toBe('"B"');

    await timerTurn(node.agent);
    await expectBRecorded(node);
    expect(await cArrives(node, next)).toMatchObject(TAKEN);
    expect(await shared(node)).toBe('"C"');
  });

  it('takes its place at the next try once the chain has refused the transaction', async () => {
    const node = await nodeWithB();
    await timesOut(node.publish());
    await expectCWaits(node);

    chain.answer = { status: 'reverted' };
    await timerTurn(node.agent);

    await expectCTaken(node);
  });

  it.each([
    ['fails', async (): Promise<never> => { throw new Error('no answer'); }],
    ['gives no list', async () => ({ type: 'boolean', value: false }) as const],
  ])('waits when the read of what is open %s', async (_what, answer) => {
    const node = await nodeWithB();
    const query = store.query.bind(store);
    const failing = vi.spyOn(store, 'query').mockImplementation(async (text, options) => text.includes(RECORDS) ? answer() : query(text, options));
    const warn = vi.spyOn(node.agent.log, 'warn');
    await expectCWaits(node);
    expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(`Cannot read whether a publish of ${node.sealed.kaUal} is open`));
    failing.mockRestore();
    await expectCTaken(node);
  });

  describe('through the queue', () => {
    /** The job has sent the transaction with B, and does not know what became of it. */
    async function sentJob() {
      const node = await nodeWithB();
      const request = await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name);
      const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
        preflight: ({ request: job }) => node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(job),
        execute: async ({ publishOptions }) => {
          await publishOptions.onBeforeBroadcast!({ txHash, nonce: 1, operationKind: 'create' } as never);
          throw createRpcTimeoutError('timed out', { txHash });
        },
      } });
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(request);
      await queue.processNext('wallet');
      expect(await queue.getStatus(jobId)).toMatchObject({ status: 'broadcast', broadcast: { txHash } });
      return { node, request, queue, jobId };
    }

    it('waits for the transaction of the job, also when the job is held for its proof', async () => {
      const { node, request, queue, jobId } = await sentJob();
      await expectCWaits(node);
      expect(await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' }))
        .toMatchObject({ status: 'failed' });
      await expectCWaits(node);

      chain.mine(node.sealed);
      const id = `${node.sealed.reservedKaId}`;
      await node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({
        walletId: 'wallet', request, job: { jobId, status: 'broadcast' }, lookup: { operationKind: 'create', txHash },
        recovery: {
          inclusion: { txHash, blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}` },
          finalization: { mode: 'published', txHash, ual: request.kaUal, batchId: id, startKAId: id, endKAId: id, publisherAddress: wallet.address },
          publishProof: { merkleRoot: request.sealMerkleRoot, authorAddress: wallet.address, txIndex: 0, operationKind: 'create' },
        },
      } as never);
      await expectBRecorded(node);
    });

    it('waits right after a start for the transaction of a job from before that', async () => {
      const { node } = await sentJob();
      await expectCWaits(restarted(node));
    });

    it('waits when the read of the jobs fails', async () => {
      const { node } = await sentJob();
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (text, options) => {
        if (options?.source === 'publisher.newContent.queuedJobs') throw new Error('no answer');
        return query(text, options);
      });
      await expectCWaits(node);
    });

    it('takes its place while the job has sent nothing', async () => {
      const node = await nodeWithB();
      const queue = new TripleStoreAsyncLiftPublisher(store);
      await queue.enqueueKnowledgeAssetVmPublish(await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name));
      await expectCTaken(node);
    });

    it('holds back that asset only', async () => {
      const { node } = await sentJob();
      const ual = node.sealed.kaUal;
      expect(await node.agent.isAnyPublishOpen(contextGraphId, ual)).toBe(true);
      expect(await node.agent.isAnyPublishOpen(contextGraphId, ual.replace(/\d+$/, '99'))).toBe(false);
    });

    it('waits for the transaction when only the seal says which asset the job is for', async () => {
      const { node } = await sentJob();
      const lifecycle = await quadsOf(META, assertionLifecycleUri(contextGraphId, wallet.address, name));
      await store.delete(lifecycle.filter(({ predicate }) => predicate.endsWith('/reservedUal')));
      await expectCWaits(node);
    });

    it.each(['1', '2'])('sends nothing for B when C, as version %s, has taken its place after the content was read', async (version) => {
      const node = await nodeWithB();
      const request = await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name);
      const quads = await quadsOf(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(node.sealed.kaUal, 1)));
      expect(await cArrives(node, { version })).toMatchObject(TAKEN);

      await expect(node.agent.publishQueuedKnowledgeAssetVmPublish(request, { contextGraphId, quads } as never))
        .rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE', message: expect.stringContaining('later share') });
      expect(node.agent.publishFromSharedMemory).not.toHaveBeenCalled();
    });

    it('waits for at most 15 minutes, since a dropped transaction can stay open there for good', async () => {
      const { node } = await sentJob();
      const start = Date.now();
      const now = vi.spyOn(Date, 'now').mockImplementation(() => start + 14 * MINUTE);
      await expectCWaits(node);
      now.mockImplementation(() => start + 16 * MINUTE);
      await expectCTaken(node);
    });
  });

  it('is written first when it was checked before the publish started, and then B is not published', async () => {
    const node = await nodeWithB();
    let isChecked = () => {};
    const checked = new Promise<void>((resolve) => { isChecked = resolve; });
    let write = () => {};
    const mayBeWritten = new Promise<void>((resolve) => { write = resolve; });
    vi.spyOn(node.agent, 'isAnyPublishOpen').mockImplementationOnce(async () => { isChecked(); await mayBeWritten; return false; });
    const arriving = cArrives(node);
    await checked;

    const publishing = expect(node.publish()).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    write();

    expect(await arriving).toMatchObject(TAKEN);
    await publishing;
    expect(node.agent.publishFromSharedMemory).not.toHaveBeenCalled();
    expect(await shared(node)).toBe('"C"');
  });

  it('takes its place once no endpoint has known the transaction for 15 minutes', async () => {
    const node = await nodeWithB();
    await timesOut(node.publish());
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => start + 14 * MINUTE);
    chain.answer = { status: 'not-found' };
    await timerTurn(node.agent);
    await expectCWaits(node);

    now.mockImplementation(() => start + 16 * MINUTE);
    await expectCWaits(node);
    // One that the chain still knows is awaited, whatever the last answer was.
    await timerTurn(node.agent);
    chain.answer = { status: 'pending-mempool' };
    await timerTurn(node.agent);
    await expectCWaits(node);
    chain.answer = { status: 'not-found' };
    await timerTurn(node.agent);

    await expectCTaken(node);
  });

  it('takes its place once the chain has refused the transaction, also while the version of another node is still looked for', async () => {
    const node = await nodeWithB();
    await timesOut(node.publish());
    chain.answer = { status: 'reverted' };
    let end = () => {};
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockImplementation(() => new Promise<boolean>((resolve) => { end = () => resolve(true); }));
    await settleUnconfirmedPublishes(node.agent);
    await vi.waitFor(() => expect(look).toHaveBeenCalledOnce());
    expect(await quadsOf(RECORDS)).not.toEqual([]);

    await expectCTaken(node);

    end();
    await node.agent['workLifetime'].drain();
    expect(await quadsOf(RECORDS)).toEqual([]);
  });

  it('gets an answer that says what it waits for', async () => {
    const node = await nodeWithB();
    await timesOut(node.publish());
    expect(await cArrives(node)).toMatchObject({ reason: expect.stringMatching(/may apply once that is settled/) });
  });

  describe('at a curator that publishes the asset of a member', () => {
    /** Of a member's share a curator keeps only these rows of its record. */
    async function curatorWithB() {
      const node = await nodeWithB();
      const lifecycle = await quadsOf(META, assertionLifecycleUri(contextGraphId, wallet.address, name));
      await store.delete(lifecycle.filter(({ predicate }) => !/\/(swmShareComplete|kaId|assertionName)$/.test(predicate)));
      return node;
    }
    it('waits after the publish has ended without a result, also over a restart, until B is recorded from the chain', async () => {
      const node = await curatorWithB();
      await timesOut(node.publish());
      await expectCWaits(node);
      const again = restarted(node);
      await expectCWaits(again);

      chain.mine(node.sealed);
      await timerTurn(again.agent);

      await expectBRecorded(again);
      expect(await quadsOf(RECORDS)).toEqual([]);
      expect(await cArrives(again, { version: '2' })).toMatchObject(TAKEN);
    });

    it('takes its place after a restart once the chain has refused the transaction', async () => {
      const node = await curatorWithB();
      await timesOut(node.publish());
      const again = restarted(node);
      await expectCWaits(again);

      chain.answer = { status: 'reverted' };
      await timerTurn(again.agent);

      await expectCTaken(again);
    });

    it('sends no second transaction when the publish is asked for again', async () => {
      const node = await curatorWithB();
      await timesOut(node.publish());
      await timesOut(node.publish());
      expect(node.agent.publishFromSharedMemory).toHaveBeenCalledOnce();

      chain.mine(node.sealed);
      expect(await node.publish()).toMatchObject({ status: 'confirmed', onChainResult: { txHash } });

      expect(node.agent.publishFromSharedMemory).toHaveBeenCalledOnce();
      await expectBRecorded(node);
    });

    it('waits when the store did not take the record of the transaction', async () => {
      const node = await curatorWithB();
      const insert = store.insert.bind(store);
      vi.spyOn(store, 'insert').mockImplementation(async (quads, options) => {
        if (quads.some(({ graph }) => graph === RECORDS)) throw new Error('not written');
        return insert(quads, options);
      });
      vi.spyOn(node.agent['log'], 'warn');
      await timesOut(node.publish());
      await expectCWaits(node);
      // It is tried once more after a second, and that fails as well.
      await vi.waitFor(() => expect(node.agent['log'].warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('kept in memory only')), { timeout: 5_000 });
      await expectCWaits(node);
      expect(await quadsOf(RECORDS)).toEqual([]);

      chain.mine(node.sealed);
      await timerTurn(node.agent);
      await expectBRecorded(node);
      expect(await cArrives(node, { version: '2' })).toMatchObject(TAKEN);
    });
  });

  it('waits at a curator that publishes the asset of a member, which then records B from the chain', async () => {
    const node = await nodeWithB();
    // Of a member's share a curator keeps only these rows of its record.
    const lifecycle = await quadsOf(META, assertionLifecycleUri(contextGraphId, wallet.address, name));
    await store.delete(lifecycle.filter(({ predicate }) => !/\/(swmShareComplete|kaId|assertionName)$/.test(predicate)));
    const send = node.holdBack();
    const publishing = timesOut(node.publish());
    await vi.waitFor(() => expect(node.agent.publishFromSharedMemory).toHaveBeenCalledOnce());

    await expectCWaits(node);

    send();
    await publishing;
    const { kaUal: ual, merkleRoot, reservedKaId: kaId } = node.sealed;
    chain.mine(node.sealed);
    await node.agent.getOrCreateFinalizationHandler().handleChainReconciledKC({
      contextGraphId, onChainCgId: '5', ual, merkleRoot, publisherAddress: wallet.address, kaId, batchId: kaId, versionBlock: 7, authorAddress: wallet.address,
    }, createOperationContext('system'));
    expect(await published(node)).toBe('"B"');
  });
});
