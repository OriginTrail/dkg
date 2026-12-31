// SPDX-License-Identifier: Apache-2.0

/**
 * The publish of B asks that all shares of the graph are cleared after it (`clearAfter`). A, another asset of the graph,
 * is shared there too. While a publish of A is open its shared copy is needed to record it, so every share stays, and
 * the publish of B is complete all the same. A direct publish says why, a job leaves that to the log.
 */
import { MockChainAdapter, createRpcTimeoutError, type CanonicalFinalizationReceipt, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, type buildAuthorAttestationTypedData,
} from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher, swmKaWriteLockKey, withKeyedLocks, type AssertionFinalizeResult, type LiftJobFinalized, type PublishResult } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '../src/dkg-agent.js';
import { runQueuedPublish, runningPublishes, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { NamedKaRecoveryPendingLog } from '../src/named-ka-recovery-pending-log.js';
import { applyPublishedNamedKaVmLifecycle } from '../src/named-ka-vm-lifecycle.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { createPromotionAgentForTest } from './_helpers/promotion-agent.js';
import { timerTurn } from './_helpers/timer-turn.js';

const contextGraphId = 'clear-beside-open-publish';
const wallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const txOf = { A: `0x${'aa'.repeat(32)}`, B: `0x${'bb'.repeat(32)}` } as const;
type Name = 'A' | 'B' | 'C';
const MINUTE = 60_000;
/** A has the first number. */
const OPEN = expect.stringMatching(new RegExp(`No share was cleared: the publish of did:dkg:mock:31337/${wallet.address}/0 is still open .*"clearAfter"`, 'i'));
const UNREADABLE = expect.stringMatching(/No share was cleared: this node could not read .*"clearAfter".* Cause: /);

class Chain extends MockChainAdapter {
  answer: PublishTransactionResolution = { status: 'pending-mempool' };
  constructor() { super('mock:31337', wallet.address); }
  override async getKnowledgeAssetsLifecycleAddress() { return `0x${'11'.repeat(20)}`; }
  override async resolvePublishTransaction() { return this.answer; }
  /** The transaction with A is mined. */
  mine({ merkleRoot, reservedKaId: kaId }: AssertionFinalizeResult) {
    const receipt: CanonicalFinalizationReceipt = { txHash: txOf.A, blockNumber: 7, blockHash: `0x${'cd'.repeat(32)}`, txIndex: 0, merkleRoot,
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

describe('a clear of the shares of a graph', () => {
  let store: TripleStore;
  let closeStore: () => Promise<unknown>;
  let chain: Chain;
  let agent: DKGAgent;
  let a: AssertionFinalizeResult;
  let b: AssertionFinalizeResult;
  /** The publish of A stops here before it signs its transaction. */
  let mayBeSent: Promise<void>;

  /** A gets no receipt in time, B is confirmed at once. */
  const outcome = (kaUal: string | undefined): PublishResult => {
    if (kaUal === a.kaUal) throw createRpcTimeoutError('timed out waiting for a receipt', { txHash: txOf.A });
    const { merkleRoot, reservedKaId: kaId } = b;
    return { kaId, ual: b.kaUal, merkleRoot, kaManifest: [], status: 'confirmed', onChainResult: {
      txHash: txOf.B, blockNumber: 6, blockTimestamp: 0, txIndex: 0, batchId: kaId, startKAId: kaId, endKAId: kaId, publisherAddress: wallet.address } };
  };

  beforeEach(async () => {
    ({ store, close: closeStore } = await openLaneStore());
    chain = new Chain();
    mayBeSent = Promise.resolve();
    ({ agent } = await createPromotionAgentForTest(store, { agentAddress: wallet.address, peerId: 'peer', chain }) as unknown as { agent: DKGAgent });
    Object.assign(agent, {
      kaNumberAllocator: makeTestKaNumberAllocator(), reconciledKaAuthors: new Set(), eventBus: new TypedEventBus(),
      namedKaRecoveryPendingLog: new NamedKaRecoveryPendingLog(), resolveFinalizedAssertionPublishAuthor: async () => wallet.address,
      getContextGraphOnChainId: async () => '5', contextGraphBindingState: { isWithheld: () => false }, createV10ACKProvider: () => undefined,
      _resolveInlineEncryption: async () => ({}), invalidateListContextGraphsCache: () => {}, observeRfc64ConfirmedVmV1: async () => {},
      publishFromSharedMemory: vi.fn(async (...[, , options]: Parameters<DKGAgent['publishFromSharedMemory']>) => {
        if (options!.kaUal === a.kaUal) await mayBeSent;
        await options!.onPhase?.(`chain:txsigned:tx-${options!.kaUal === a.kaUal ? txOf.A : txOf.B}`, 'start');
        return outcome(options!.kaUal);
      }),
      publishedNamedKaVmLifecycleWriter: (input: Parameters<typeof applyPublishedNamedKaVmLifecycle>[1]) => applyPublishedNamedKaVmLifecycle(store, input),
    });
    Object.defineProperty(agent, 'gossip', { value: { publish: async () => {} } });
    a = await share('A');
    b = await share('B');
  });
  afterEach(async () => { vi.restoreAllMocks(); await closeStore(); });

  async function share(name: Name): Promise<AssertionFinalizeResult> {
    await agent.assertion.create(contextGraphId, name);
    await agent.assertion.write(contextGraphId, name, { public: { '@id': `urn:${name}`, 'urn:label': name } } as never);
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
  const count = async (layer: MemoryLayer, { kaUal }: AssertionFinalizeResult) =>
    store.countQuads(knowledgeAssetLayerGraphUri(contextGraphId, layer, createGraphKnowledgeAssetScope(kaUal, 1)));
  const isShared = async (sealed: AssertionFinalizeResult) => await count(MemoryLayer.SharedWorkingMemory, sealed) > 0;
  const publish = (name: Name, clearSharedMemoryAfter = false) => agent.publishFromFinalizedAssertion(contextGraphId, name, { clearSharedMemoryAfter });
  const timesOut = (publishing: Promise<unknown>) => expect(publishing).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: txOf.A });

  async function expectARecordedOnceMined() {
    chain.mine(a);
    await timerTurn(agent);
    expect(await count(MemoryLayer.VerifiableMemory, a)).toBe(1);
    expect(await agent.assertion.history(contextGraphId, 'A', { agentAddress: wallet.address })).toMatchObject({
      state: 'published', vmCurrentAssertion: ethers.hexlify(a.merkleRoot).slice(2) });
  }

  /** The store gives no list when it is asked what is open in the graph. */
  function openIsUnreadable(answer: () => Promise<never>) {
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation((text, options) => options?.source === 'agent.openPublish.ofGraph' ? answer() : query(text, options));
  }
  const UNREADABLE_ANSWERS = [
    ['fails', async (): Promise<never> => { throw new Error('no answer'); }],
    ['gives no list', async () => ({ type: 'boolean', value: false }) as never],
  ] as const;

  describe('after a direct publish', () => {
    it('takes every share when nothing else is open, which one read of the store says', async () => {
      const query = vi.spyOn(store, 'query');
      const result = await publish('B', true);

      expect(result.status).toBe('confirmed');
      expect(result).not.toHaveProperty('sharedMemoryClearError');
      expect(await isShared(a)).toBe(false);
      expect(query.mock.calls.filter(([, options]) => options?.source === 'agent.openPublish.ofGraph')).toHaveLength(1);
    });

    it('takes none while a transaction with another asset has no result, and that is recorded once it is mined', async () => {
      await timesOut(publish('A'));
      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
      expect(await isShared(a)).toBe(true);
      await expectARecordedOnceMined();
    });

    it('takes none while the publish of another asset runs and has sent nothing yet', async () => {
      let send = () => {};
      mayBeSent = new Promise<void>((resolve) => { send = resolve; });
      const publishing = timesOut(publish('A'));
      await vi.waitFor(() => expect(agent.publishFromSharedMemory).toHaveBeenCalledOnce());

      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
      expect(await isShared(a)).toBe(true);

      send();
      await publishing;
      await expectARecordedOnceMined();
    });

    it('is finished before a publish that starts meanwhile reads its share, and then that sends nothing', async () => {
      const clear = agent.publisher.clearRemainingSharedMemory.bind(agent.publisher);
      let clearIt = () => {};
      const mayClear = new Promise<void>((resolve) => { clearIt = resolve; });
      const clearing = vi.spyOn(agent.publisher, 'clearRemainingSharedMemory').mockImplementation(async (...args) => { await mayClear; await clear(...args); });
      const publishingB = publish('B', true);
      await vi.waitFor(() => expect(clearing).toHaveBeenCalledOnce());

      const refused = expect(publish('A')).rejects.not.toMatchObject({ code: 'RPC_TIMEOUT' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      clearIt();
      await refused;
      expect(await publishingB).not.toHaveProperty('sharedMemoryClearError');
      expect(agent.publishFromSharedMemory).toHaveBeenCalledOnce();
    });

    it('and any other publish of the graph go on while a publish waits for a share of its own asset', async () => {
      let written = () => {};
      const writing = withKeyedLocks(agent['writeLocks'], [swmKaWriteLockKey(contextGraphId, undefined, a.kaUal)],
        () => new Promise<void>((resolve) => { written = resolve; }));
      const publishing = timesOut(publish('A'));
      await vi.waitFor(() => expect(runningPublishes(agent).has(a.kaUal)).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 50));

      const other = publish('B', true);
      const first = await Promise.race([other, new Promise((resolve) => setTimeout(resolve, 5_000, 'held up'))]);
      written();
      await Promise.all([writing, publishing, other]);
      expect(first).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
    });

    it.each(UNREADABLE_ANSWERS)('takes none when the read of what is open %s', async (_what, answer) => {
      openIsUnreadable(answer);
      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: UNREADABLE });
      expect(await isShared(a)).toBe(true);
    });

    it('waits at most 7 days for a publish that is mined when this node no longer has its content', async () => {
      await timesOut(publish('A'));
      await store.dropGraph(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(a.kaUal, 1)));
      const c = await share('C');
      const start = Date.now();
      const now = vi.spyOn(Date, 'now');
      const after = async (days: number) => {
        now.mockImplementation(() => start + days * 24 * 60 * MINUTE);
        // An old one is not looked at in every turn.
        for (let turn = 0; turn < 12; turn++) await timerTurn(agent);
      };
      chain.mine(a);
      await after(6);
      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
      expect(await isShared(c)).toBe(true);

      await after(8);
      b = c;
      expect(await publish('C', true)).not.toHaveProperty('sharedMemoryClearError');
      expect(await isShared(c)).toBe(false);
    });

    it('waits also after 7 days for a publish whose shared copy is still here, when it could only not be recorded for a moment', async () => {
      await timesOut(publish('A'));
      const later = Date.now() + 8 * 24 * 60 * MINUTE;
      vi.spyOn(Date, 'now').mockImplementation(() => later);
      chain.mine(a);
      const noAnswer = vi.spyOn(chain, 'getKAContextGraphId').mockRejectedValue(new Error('no answer'));
      await timerTurn(agent);
      expect(noAnswer).toHaveBeenCalled();
      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
      expect(await isShared(a)).toBe(true);
      chain.mine(a);
      // An old one is not looked at in every turn.
      for (let turn = 0; turn < 12; turn++) await timerTurn(agent);
      await expectARecordedOnceMined();
    });

    it('waits for however long while the transaction is only not mined yet', async () => {
      await timesOut(publish('A'));
      const later = Date.now() + 8 * 24 * 60 * MINUTE;
      vi.spyOn(Date, 'now').mockImplementation(() => later);
      for (let turn = 0; turn < 12; turn++) await timerTurn(agent);
      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
      expect(await isShared(a)).toBe(true);
    });

    it('can be asked for again once nothing is open', async () => {
      await timesOut(publish('A'));
      await publish('B', true);
      const c = await share('C');
      await expectARecordedOnceMined();
      b = c;
      expect(await publish('C', true)).not.toHaveProperty('sharedMemoryClearError');
      expect(await isShared(c)).toBe(false);
    });

    it('does not wait for a transaction that the chain has refused, also while the version of another node is still looked for', async () => {
      await timesOut(publish('A'));
      let end = () => {};
      const look = vi.spyOn(agent, 'recordVersionConfirmed').mockImplementation(() => new Promise<boolean>((resolve) => { end = () => resolve(true); }));
      chain.answer = { status: 'reverted' };
      await settleUnconfirmedPublishes(agent);
      await vi.waitFor(() => expect(look).toHaveBeenCalledOnce());
      expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBeGreaterThan(0);

      expect(await publish('B', true)).not.toHaveProperty('sharedMemoryClearError');
      expect(await isShared(a)).toBe(false);

      end();
      await agent['workLifetime'].drain();
      expect(await store.countQuads('urn:dkg:local:unconfirmed-publishes')).toBe(0);
    });

    it('tells only the request that asked for it, when two get the result of one publish', async () => {
      await timesOut(publish('A'));
      const results = await Promise.all([publish('B', true), publish('B')]);
      expect(results.map(({ status, sharedMemoryClearError }) => [status, sharedMemoryClearError])).toEqual([['confirmed', OPEN], ['confirmed', undefined]]);
    });

    it.each([
      ['of another context graph', { contextGraphId: 'other' }],
      ['of a sub-graph', { contextGraphId, subGraphName: 'part' }],
    ])('is not held back by a publish %s', async (_what, graph) => {
      await runQueuedPublish(agent, a.kaUal, async () => {
        expect(await publish('B', true)).not.toHaveProperty('sharedMemoryClearError');
      }, { graph });
      expect(await isShared(a)).toBe(false);
    });
  });

  describe('through the queue', () => {
    /** What happens between the last check of a job and its start. */
    let beforeStart: () => Promise<void>;
    beforeEach(() => { beforeStart = async () => {}; });
    /** The jobs publish as on a node; the transaction of A gets no receipt. */
    async function enqueue(...jobs: ReadonlyArray<readonly [Name, { clearSharedMemoryAfter?: boolean }?]>) {
      vi.spyOn(agent.publisher, 'publish').mockImplementation(async (options) => {
        const txHash = options.kaUal === a.kaUal ? txOf.A : txOf.B;
        await options.onBeforeBroadcast?.({ txHash, nonce: 1, operationKind: 'create' } as never);
        return outcome(options.kaUal);
      });
      const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
        preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
        execute: async ({ request, publishOptions }) => { await beforeStart(); return agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions); },
      } });
      const ids: string[] = [];
      for (const [name, options] of jobs) {
        const request = await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name, options);
        ids.push(await queue.enqueueKnowledgeAssetVmPublish(request));
        await queue.processNext(`wallet-${name}`);
      }
      return { queue, jobs: await Promise.all(ids.map((id) => queue.getStatus(id))) as LiftJobFinalized[] };
    }
    const CLEAR = { clearSharedMemoryAfter: true };
    /** The job is complete, and as releases before this rule know it: they can't read one with a field more. The log says why the shares are there. */
    async function expectComplete(job: LiftJobFinalized | undefined, why?: unknown) {
      expect(job).toMatchObject({ status: 'finalized', finalization: { mode: 'published', txHash: txOf.B } });
      const stored = await store.query(`SELECT ?payload WHERE { GRAPH ?g { ?job <urn:dkg:publisher:payload> ?payload } FILTER(CONTAINS(?payload, ${JSON.stringify(job!.jobId)})) }`);
      const payload = stored.type === 'bindings' ? JSON.parse(JSON.parse(stored.bindings[0]!['payload']!)) : undefined;
      expect(Object.keys(payload.finalization).sort()).toEqual(['batchId', 'endKAId', 'mode', 'publisherAddress', 'startKAId', 'txHash', 'ual']);
      const logged = vi.mocked(agent['log'].info).mock.calls.map(([, text]) => text).filter((text) => text.includes('No share was cleared'));
      expect(logged).toEqual(why ? [why] : []);
    }

    it('takes every share when nothing else is open', async () => {
      const { jobs: [job] } = await enqueue(['B', CLEAR]);
      await expectComplete(job);
      expect(await isShared(a)).toBe(false);
    });

    it('takes none while a transaction without a job has no result, and the job is complete', async () => {
      await timesOut(publish('A'));
      const { queue, jobs: [job] } = await enqueue(['B', CLEAR]);
      await expectComplete(job, OPEN);
      expect((await queue.list({ contextGraphId }))[0]).toEqual(job);
      await expectARecordedOnceMined();
    });

    it('takes none while the transaction of another job has no result, for at most 15 minutes', async () => {
      const { jobs: [other, job] } = await enqueue(['A'], ['B', CLEAR]);
      expect(other).toMatchObject({ status: 'broadcast', broadcast: { txHash: txOf.A } });
      await expectComplete(job, OPEN);
      expect(await isShared(a)).toBe(true);

      b = await share('C');
      const later = Date.now() + 16 * MINUTE;
      vi.spyOn(Date, 'now').mockImplementation(() => later);
      expect(await publish('C', true)).not.toHaveProperty('sharedMemoryClearError');
      expect(await isShared(a)).toBe(false);
    });

    it('takes none after a direct publish while the transaction of a job has no result', async () => {
      await enqueue(['A']);
      expect(await publish('B', true)).toMatchObject({ status: 'confirmed', sharedMemoryClearError: OPEN });
      expect(await isShared(a)).toBe(true);
    });

    it.each([
      ['that changed 6 days ago', 6, true],
      ['that changed 8 days ago', 8, false],
      ['without a readable time', undefined, false],
    ])('waits at most 7 days for a failed job that cannot be read: one %s', async (_what, days, isAwaited) => {
      const { queue } = await enqueue();
      const id = await queue.enqueueKnowledgeAssetVmPublish(await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, 'A'));
      const PUBLISHER = 'urn:dkg:publisher';
      const found = await store.query(`SELECT ?g ?job WHERE { GRAPH ?g { ?job <${PUBLISHER}:payload> ?payload } FILTER(CONTAINS(?payload, ${JSON.stringify(id)})) }`);
      const { g: graph, job } = found.type === 'bindings' ? found.bindings[0]! : {};
      const changedAt = days === undefined ? '"soon"' : `"${Date.now() - days * 24 * 60 * MINUTE}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
      for (const [field, object] of [['payload', '"{}"'], ['status', '"failed"'], ['updatedAt', changedAt]] as const) {
        const predicate = `${PUBLISHER}:${field}`;
        await store.deleteByPattern({ graph: graph!, subject: job!, predicate });
        await store.insert([{ graph: graph!, subject: job!, predicate, object }]);
      }

      const result = await publish('B', true);
      expect(result.status).toBe('confirmed');
      expect(result.sharedMemoryClearError).toEqual(isAwaited ? expect.stringContaining(`the publish job ${job}, which this node can't read,`) : undefined);
      expect(await isShared(a)).toBe(isAwaited);
      const logged = vi.mocked(agent['log'].warn).mock.calls.map(([, text]) => text).filter((text) => text.includes(job!));
      expect(logged).toHaveLength(isAwaited ? 0 : 1);
    });

    it('takes the share of a job that has not started, which then sends nothing', async () => {
      const { queue } = await enqueue();
      const id = await queue.enqueueKnowledgeAssetVmPublish(await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, 'A'));
      expect(await publish('B', true)).not.toHaveProperty('sharedMemoryClearError');
      expect(await isShared(a)).toBe(false);

      await queue.processNext('wallet');
      expect(await queue.getStatus(id)).toMatchObject({ status: 'failed', failure: { code: 'publish_intent_stale' } });
      expect(agent.publisher.publish).not.toHaveBeenCalled();
    });

    it('also takes the share of a job between the last look at it and the start, and then nothing is sent', async () => {
      beforeStart = async () => { expect(await publish('B', true)).not.toHaveProperty('sharedMemoryClearError'); };
      const { jobs: [job] } = await enqueue(['A']);
      expect(await isShared(a)).toBe(false);
      expect(agent.publisher.publish).not.toHaveBeenCalled();
      expect(job).toMatchObject({ status: 'failed', failure: { code: 'publish_intent_stale', retryable: false, resolution: 'fail_job',
        message: expect.stringContaining('was cleared, or a later share has taken its place. Nothing was sent.') } });
    });

    it.each(UNREADABLE_ANSWERS)('takes none when the read of what is open %s, and the job is complete', async (_what, answer) => {
      openIsUnreadable(answer);
      const { jobs: [job] } = await enqueue(['B', CLEAR]);
      await expectComplete(job, UNREADABLE);
      expect(await isShared(a)).toBe(true);
    });
  });

  it('is refused before anything is sent for a publish that names its share itself', async () => {
    const { publishFromSharedMemory } = Object.getPrototypeOf(agent) as DKGAgent;
    const send = vi.spyOn(agent.publisher, 'publish');
    await timesOut(publish('A'));
    for (const sharedMemoryScope of [{ kind: 'complete-family' }, { kind: 'named-lifecycle', identity: { agentAddress: wallet.address, kaNumber: BigInt(b.kaUal.split('/').at(-1)!) } }] as const) {
      await expect(publishFromSharedMemory.call(agent, contextGraphId, 'all', {
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: b.kaUal, assertionVersion: 1, publicTripleCount: 1, privateTripleCount: 0,
        precomputedAttestation: {} as never, sharedMemoryScope, clearSharedMemoryAfter: true,
      })).rejects.toThrow(/named-lifecycle/);
    }
    await expect(publishFromSharedMemory.call(agent, contextGraphId, 'all', { clearSharedMemoryAfter: true })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(await isShared(a)).toBe(true);
  });
});
