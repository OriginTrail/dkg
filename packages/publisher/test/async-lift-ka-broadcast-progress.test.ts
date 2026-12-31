import { beforeEach, describe, expect, it } from 'vitest';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  TripleStoreAsyncLiftPublisher,
  type AsyncLiftPublisherConfig,
} from '../src/index.js';
import {
  CONTROL_LOCKED_JOB,
  DEFAULT_WALLET_LOCK_GRAPH_URI,
  jobSubject,
  walletLockSubject,
} from '../src/async-lift-control-plane.js';
import {
  KA_VM_EXECUTOR_TX_HASH,
  KA_VM_KA_UAL,
  KA_VM_VALIDATION,
  kaVmPublishRequest,
  stageKnowledgeAssetShareSnapshot,
} from '../../../scripts/testing/ka-vm-publish.js';

describe('KA async VM publish broadcast progress', () => {
  let now = 1_000;
  let ids = 0;
  let store: OxigraphStore;
  let graphManager: GraphManager;

  beforeEach(() => {
    now = 1_000;
    ids = 0;
    store = new OxigraphStore();
    graphManager = new GraphManager(store);
  });

  function createPublisher(
    config: Omit<AsyncLiftPublisherConfig, 'now' | 'idGenerator'> = {},
  ): TripleStoreAsyncLiftPublisher {
    return new TripleStoreAsyncLiftPublisher(store, {
      now: () => ++now,
      idGenerator: () => `job-${++ids}`,
      ...config,
    });
  }

  async function stageShareSnapshot(): Promise<void> {
    await stageKnowledgeAssetShareSnapshot({ store, graphManager });
  }

  it('persists KA broadcast tx hash when executor write-ahead fires before completion', async () => {
    const txHash = KA_VM_EXECUTOR_TX_HASH;
    let jobId = '';
    let statusDuringExecutor: Awaited<ReturnType<TripleStoreAsyncLiftPublisher['getStatus']>> = null;
    const publisher = createPublisher({
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          await input.publishOptions.onBeforeBroadcast?.({ txHash });
          statusDuringExecutor = await publisher.getStatus(jobId);
          throw new Error('process crashed after tx submit');
        },
      },
    });
    await stageShareSnapshot();

    jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const processed = await publisher.processNext('wallet-1');
    const recovered = await publisher.recover();
    const afterRecover = await publisher.getStatus(jobId);

    expect(statusDuringExecutor?.status).toBe('broadcast');
    expect(statusDuringExecutor?.broadcast?.txHash).toBe(txHash);
    expect(statusDuringExecutor?.broadcast?.walletId).toBe('wallet-1');
    expect(statusDuringExecutor?.broadcast?.merkleRoot).toBe(`0x${'12'.repeat(32)}`);
    expect(processed?.status).toBe('broadcast');
    expect(processed?.broadcast?.txHash).toBe(txHash);
    expect(recovered).toBe(0);
    expect(afterRecover?.status).toBe('broadcast');
    expect(afterRecover?.broadcast?.txHash).toBe(txHash);
  });

  it('durably records RPC acceptance and keeps the wallet reserved while receipt fate is unknown', async () => {
    const txHash = KA_VM_EXECUTOR_TX_HASH;
    let finishReceiptWait!: () => void;
    const receiptWait = new Promise<void>((resolve) => {
      finishReceiptWait = resolve;
    });
    const publisher = createPublisher({
      detachReceiptReconciliation: true,
      chainProofResolver: async () => ({ status: 'pending-mempool' }),
      knowledgeAssetVmPublishRecoveryResolver: async () => null,
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          await input.publishOptions.onBeforeBroadcast?.({ txHash, nonce: 17 });
          await input.publishOptions.onBroadcastAccepted?.({ txHash, nonce: 17 });
          await receiptWait;
          throw new Error('receipt polling timed out after accepted broadcast');
        },
      },
    });
    await stageShareSnapshot();

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const processed = await publisher.processNext('wallet-1');

    expect(processed?.status).toBe('broadcast');
    expect(processed?.broadcast?.txHash).toBe(txHash);
    expect(processed?.broadcast?.nonce).toBe(17);
    expect(processed?.timestamps.rpcAcceptedAt).toBeDefined();

    const lock = await store.query(`SELECT ?job WHERE {
      GRAPH <${DEFAULT_WALLET_LOCK_GRAPH_URI}> {
        <${walletLockSubject('wallet-1')}> <${CONTROL_LOCKED_JOB}> ?job .
      }
    }`);
    expect(lock.type).toBe('bindings');
    if (lock.type === 'bindings') expect(lock.bindings).toEqual([{ job: jobSubject(jobId) }]);

    finishReceiptWait();
    await Promise.resolve();
    await Promise.resolve();
    const afterTimeout = await publisher.getStatus(jobId);
    expect(afterTimeout?.status).toBe('broadcast');
    expect(afterTimeout?.failure).toBeUndefined();
    await publisher.drainDetachedExecutions();
  });

  it('does not reset a validated job while processNext still owns it', async () => {
    let releaseExecution!: () => void;
    const executionWait = new Promise<void>((resolve) => { releaseExecution = resolve; });
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const publisher = createPublisher({
      knowledgeAssetVmPublishHandler: {
        execute: async () => {
          signalEntered();
          await executionWait;
          return {
            kaId: 11n,
            ual: 'did:dkg:mock:31337/0xdef/11',
            merkleRoot: new Uint8Array([0xde, 0xf0]),
            kaManifest: [],
            status: 'confirmed',
            onChainResult: {
              batchId: 11n,
              startKAId: 11n,
              endKAId: 11n,
              txHash: KA_VM_EXECUTOR_TX_HASH,
              blockNumber: 77,
              blockTimestamp: 1_700_000_077,
              publisherAddress: '0x2222222222222222222222222222222222222222',
            },
          };
        },
      },
    });
    await stageShareSnapshot();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const processing = publisher.processNext('wallet-1');
    await entered;

    expect((await publisher.getStatus(jobId))?.status).toBe('validated');
    expect(await publisher.reconcileTransactions()).toBe(0);
    expect((await publisher.getStatus(jobId))?.status).toBe('validated');

    releaseExecution();
    expect((await processing)?.status).toBe('finalized');
  });

  it('bounds live reconciliation when the chain proof resolver never settles', async () => {
    const publisher = createPublisher({
      chainProofDispatchTimeBudgetMs: 20,
      chainProofResolver: async () => await new Promise(() => {}),
      knowledgeAssetVmPublishRecoveryResolver: async () => null,
    });
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    await publisher.claimNext('wallet-1');
    await publisher.update(jobId, 'validated', { validation: KA_VM_VALIDATION });
    await publisher.update(jobId, 'broadcast', {
      broadcast: { txHash: KA_VM_EXECUTOR_TX_HASH, walletId: 'wallet-1' },
    });

    const startedAt = Date.now();
    expect(await publisher.reconcileTransactions()).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect((await publisher.getStatus(jobId))?.status).toBe('broadcast');
  });

  it.each([false, true, 'wallet-adapter-missing', 'publish-lookup-unsupported'] as const)(
    'detaches receipts only with capable recovery (%s)', async capability => {
    let releaseExecution!: () => void;
    const executionWait = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    let signalAccepted!: () => void;
    const accepted = new Promise<void>((resolve) => {
      signalAccepted = resolve;
    });
    const publisher = createPublisher({
      detachReceiptReconciliation: true,
      chainProofResolver: async () => ({ status: 'pending-mempool' }),
      knowledgeAssetVmPublishRecoveryResolver: async () => null,
      // For the typed unavailable rows a legacy predicate gives the opposite answer.
      chainProofCapableForWallet: () => capability !== false,
      ...(capability === false
        ? {}
        : { recoveryProbe: () => capability === true
          ? { available: true } : { available: false, lookupUnavailable: capability } }),
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          await input.publishOptions.onBeforeBroadcast?.({ txHash: KA_VM_EXECUTOR_TX_HASH });
          await input.publishOptions.onBroadcastAccepted?.({ txHash: KA_VM_EXECUTOR_TX_HASH });
          signalAccepted();
          await executionWait;
          return {
            kaId: 11n,
            ual: 'did:dkg:mock:31337/0xdef/11',
            merkleRoot: new Uint8Array([0xde, 0xf0]),
            kaManifest: [],
            status: 'confirmed',
            onChainResult: {
              batchId: 11n,
              startKAId: 11n,
              endKAId: 11n,
              txHash: KA_VM_EXECUTOR_TX_HASH,
              blockNumber: 77,
              blockTimestamp: 1_700_000_077,
              publisherAddress: '0x2222222222222222222222222222222222222222',
            },
          };
        },
      },
    });
    await stageShareSnapshot();
    await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());

    let processSettled = false;
    const processing = publisher.processNext('legacy-wallet').then((job) => {
      processSettled = true;
      return job;
    });
    try {
      await accepted;
      if (capability === true) {
        expect((await processing)?.status).toBe('broadcast');
      } else {
        await Promise.resolve();
        expect(processSettled).toBe(false);
      }
    } finally {
      releaseExecution();
    }
    if (capability !== true) expect((await processing)?.status).toBe('finalized');
  });

  it('keeps a tx-bearing wallet proof-bound after its ordinary lease and recovery timeout expire', async () => {
    const txHash = `0x${'ef'.repeat(32)}` as `0x${string}`;
    const publisher = createPublisher({ recoveryLookupTimeoutMs: 10 });

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    await publisher.claimNext('wallet-1');
    await publisher.update(jobId, 'validated', {
      validation: KA_VM_VALIDATION,
    });
    await publisher.update(jobId, 'broadcast', {
      broadcast: { txHash, walletId: 'wallet-1' },
    });
    now += 6 * 60 * 1_000;

    const recovered = await publisher.recover();
    const job = await publisher.getStatus(jobId);
    const lock = await store.query(`SELECT ?p ?o WHERE {
      GRAPH <${DEFAULT_WALLET_LOCK_GRAPH_URI}> {
        <${walletLockSubject('wallet-1')}> ?p ?o .
      }
    }`);

    expect(recovered).toBe(0);
    expect(job?.status).toBe('broadcast');
    expect(job?.broadcast?.txHash).toBe(txHash);
    expect(job?.failure).toBeUndefined();
    expect(lock.type).toBe('bindings');
    if (lock.type !== 'bindings') return;
    expect(lock.bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        p: CONTROL_LOCKED_JOB,
        o: jobSubject(jobId),
      }),
    ]));

    await publisher.enqueueKnowledgeAssetVmPublish({
      ...kaVmPublishRequest(),
      name: 'urn:test:ka:second',
      intentKey: 'second-intent',
    });
    expect(await publisher.claimNext('wallet-1')).toBeNull();
  });

  it('uses generic chain proof to release a proven-absent create without reusing an ambiguous nonce', async () => {
    const txHash = `0x${'cd'.repeat(32)}` as `0x${string}`;
    const publisher = createPublisher({
      chainProofResolver: async () => ({ status: 'not-found' }),
      knowledgeAssetVmPublishRecoveryResolver: async () => {
        throw new Error('canonical finalization must not run for proven absence');
      },
    });

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    await publisher.claimNext('wallet-1');
    await publisher.update(jobId, 'validated', { validation: KA_VM_VALIDATION });
    await publisher.update(jobId, 'broadcast', {
      broadcast: {
        txHash,
        walletId: 'wallet-1',
        nonce: 19,
        operationKind: 'create',
      },
    });

    expect(await publisher.reconcileTransactions()).toBe(1);
    const reset = await publisher.getStatus(jobId);
    expect(reset?.status).toBe('accepted');
    expect(reset?.recovery).toMatchObject({
      recoveredFromStatus: 'broadcast',
      txHashChecked: txHash,
      txHashAccounted: true,
      operationKind: 'create',
      walletIdChecked: 'wallet-1',
      nonceChecked: 19,
    });
    expect(await publisher.claimNext('wallet-1')).toMatchObject({ jobId });
  });

  it('keeps an update with its transaction while the chain does not show it, and never sends a second one', async () => {
    const txHash = KA_VM_EXECUTOR_TX_HASH;
    const sentBy: string[] = [];
    const lookedUp: string[] = [];
    const publisher = createPublisher({
      chainProofResolver: async (lookup) => {
        lookedUp.push(lookup.txHash);
        return { status: 'not-found' };
      },
      knowledgeAssetVmPublishRecoveryResolver: async () => null,
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          await input.publishOptions.onBeforeBroadcast?.({ txHash, nonce: 23, operationKind: 'update' });
          sentBy.push(input.walletId);
          throw new Error('receipt polling timed out after accepted broadcast');
        },
      },
    });
    await stageShareSnapshot();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    await publisher.processNext('wallet-1');

    for (const round of [1, 2]) {
      expect(await publisher.reconcileTransactions()).toBe(0);
      expect(await publisher.processNext('wallet-1')).toBeNull();
      expect(await publisher.processNext('wallet-2')).toBeNull();
      expect(await publisher.getStatus(jobId)).toMatchObject({
        status: 'broadcast',
        broadcast: { txHash, walletId: 'wallet-1', nonce: 23, operationKind: 'update' },
      });
      expect(lookedUp).toEqual(Array(round).fill(txHash));
    }
    expect(sentBy).toEqual(['wallet-1']);
  });

  it('finalizes confirmed KA broadcast and included jobs only after lifecycle-aware recovery succeeds', async () => {
    const txHash = `0x${'aa'.repeat(32)}` as `0x${string}`;
    const request = kaVmPublishRequest();
    const kaId = request.seal.reservedKaId!;
    // GH#1966: the production recovery resolver returns the graph-local queued UAL
    // (author + low-96 KA number) for named/graph-scoped KAs, not the contract/packed
    // receipt form. finalizeRecovered is stubbed here, so this proves the durable
    // recover() cycle finalizes exactly once and passes the resolver's graph-local
    // UAL through faithfully — validator acceptance of that form is covered by the
    // agent unit + e2e suites (named-ka-publish-recovery.test.ts, e2e-memory-layers).
    const ual = KA_VM_KA_UAL;
    const finalized: Array<{ jobId: string; status: string }> = [];
    const publisher = createPublisher({
      knowledgeAssetVmPublishRecoveryResolver: async () => ({
        inclusion: {
          txHash,
          blockNumber: 42,
          blockHash: `0x${'ab'.repeat(32)}`,
          blockTimestamp: 2_000,
        },
        finalization: {
          mode: 'published',
          txHash,
          ual,
          batchId: kaId,
          startKAId: kaId,
          endKAId: kaId,
          publisherAddress: '0x4444444444444444444444444444444444444444',
        },
        publishProof: {
          merkleRoot: request.sealMerkleRoot,
          authorAddress: request.seal.authorAddress,
          txIndex: 4,
        },
      }),
      knowledgeAssetVmPublishHandler: {
        execute: async () => { throw new Error('not used'); },
        finalizeRecovered: async (input) => {
          expect(input.job.broadcast.txHash).toBe(txHash);
          expect(input.request.intentKey).toBe(request.intentKey);
          expect(input.recovery.finalization.ual).toBe(ual);
          finalized.push({ jobId: input.job.jobId, status: input.job.status });
        },
      },
    });

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(request);
    await publisher.claimNext('wallet-1');
    await publisher.update(jobId, 'validated', {
      validation: KA_VM_VALIDATION,
    });
    await publisher.update(jobId, 'broadcast', {
      broadcast: { txHash, walletId: 'wallet-1', merkleRoot: request.sealMerkleRoot },
    });

    expect(await publisher.recover()).toBe(1);
    const job = await publisher.getStatus(jobId);
    expect(finalized).toEqual([{ jobId, status: 'broadcast' }]);
    expect(job?.status).toBe('finalized');
    expect(job?.finalization?.ual).toBe(ual);
    expect(job?.recovery).toEqual({
      action: 'finalized_from_chain',
      recoveredFromStatus: 'broadcast',
      txHashChecked: txHash,
    });

    const includedJobId = await publisher.enqueueKnowledgeAssetVmPublish(request);
    await publisher.claimNext('wallet-1');
    await publisher.update(includedJobId, 'validated', {
      validation: KA_VM_VALIDATION,
    });
    await publisher.update(includedJobId, 'broadcast', {
      broadcast: { txHash, walletId: 'wallet-1', merkleRoot: request.sealMerkleRoot },
    });
    await publisher.update(includedJobId, 'included', {
      inclusion: { txHash, blockNumber: 42 },
    });

    expect(await publisher.recover()).toBe(1);
    const includedJob = await publisher.getStatus(includedJobId);
    expect(finalized).toEqual([
      { jobId, status: 'broadcast' },
      { jobId: includedJobId, status: 'included' },
    ]);
    expect(includedJob?.status).toBe('finalized');
    expect(includedJob?.recovery?.recoveredFromStatus).toBe('included');

    // GH#1966: once finalized from the confirmed transaction, a further recovery
    // sweep must not re-process either job — no second on-chain submission.
    expect(await publisher.recover()).toBe(0);
    expect(finalized).toHaveLength(2);
  });

  it('keeps confirmed KA jobs tx-bearing but releases the wallet while local recovery is blocked', async () => {
    const txHash = `0x${'bb'.repeat(32)}` as `0x${string}`;
    const request = kaVmPublishRequest();
    const kaId = request.seal.reservedKaId!;
    let attempts = 0;
    const publisher = createPublisher({
      recoveryLookupTimeoutMs: 1,
      knowledgeAssetVmPublishRecoveryResolver: async () => ({
        inclusion: {
          txHash,
          blockNumber: 43,
          blockHash: `0x${'ab'.repeat(32)}`,
        },
        finalization: {
          mode: 'published',
          txHash,
          ual: KA_VM_KA_UAL,
          batchId: kaId,
          startKAId: kaId,
          endKAId: kaId,
          publisherAddress: '0x4444444444444444444444444444444444444444',
        },
        publishProof: {
          merkleRoot: request.sealMerkleRoot,
          authorAddress: request.seal.authorAddress,
          txIndex: 4,
        },
      }),
      knowledgeAssetVmPublishHandler: {
        execute: async () => { throw new Error('not used'); },
        finalizeRecovered: async () => {
          attempts += 1;
          throw new Error('SWM snapshot is still catching up');
        },
      },
    });

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(request);
    await publisher.claimNext('wallet-1');
    await publisher.update(jobId, 'validated', {
      validation: KA_VM_VALIDATION,
    });
    await publisher.update(jobId, 'broadcast', {
      broadcast: { txHash, walletId: 'wallet-1', merkleRoot: request.sealMerkleRoot },
    });
    now += 100;

    expect(await publisher.recover()).toBe(0);
    expect(await publisher.recover()).toBe(0);
    const job = await publisher.getStatus(jobId);
    expect(attempts).toBe(2);
    expect(job?.status).toBe('broadcast');
    expect(job?.broadcast?.txHash).toBe(txHash);
    expect(job?.failure).toBeUndefined();

    const lock = await store.query(`SELECT ?job WHERE {
      GRAPH <${DEFAULT_WALLET_LOCK_GRAPH_URI}> {
        <${walletLockSubject('wallet-1')}> <${CONTROL_LOCKED_JOB}> ?job .
      }
    }`);
    expect(lock.type).toBe('bindings');
    if (lock.type !== 'bindings') return;
    expect(lock.bindings).toHaveLength(0);
  });

  it('keeps the legacy named-KA executor and preflight config API working', async () => {
    await stageShareSnapshot();
    const preflightCalls: unknown[] = [];
    const executorCalls: unknown[] = [];
    const publisher = createPublisher({
      knowledgeAssetVmPublishPreflight: async (input) => {
        preflightCalls.push(input);
        return { action: 'execute' };
      },
      knowledgeAssetVmPublishExecutor: async (input) => {
        executorCalls.push(input);
        return {
          kaId: 11n,
          ual: 'did:dkg:mock:31337/0xdef/11',
          merkleRoot: new Uint8Array([0xde, 0xf0]),
          kaManifest: [],
          status: 'confirmed',
          onChainResult: {
            batchId: 11n,
            startKAId: 11n,
            endKAId: 11n,
            txHash: '0xdef',
            blockNumber: 77,
            blockTimestamp: 1_700_000_077,
            publisherAddress: '0x2222222222222222222222222222222222222222',
          },
        };
      },
    });

    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const processed = await publisher.processNext('wallet-1');

    expect(processed?.jobId).toBe(jobId);
    expect(processed?.status).toBe('finalized');
    expect(preflightCalls).toHaveLength(2);
    expect(executorCalls).toHaveLength(1);
  });
});
