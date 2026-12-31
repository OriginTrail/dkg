import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncLiftPublisher } from '../src/async-lift-publisher-impl.js';
import type { PublishResult } from '../src/publisher.js';
import { AsyncLiftJobConflictError } from '../src/index.js';
import type { AsyncKnowledgeAssetVmPublishCertifiedResult, AsyncKnowledgeAssetVmPublishExecutionResult,
  AsyncLiftPublisherConfig, KnowledgeAssetVmPublishRequest } from '../src/index.js';
import { CONTROL_STATUS, DEFAULT_CONTROL_GRAPH_URI, DEFAULT_WALLET_LOCK_GRAPH_URI,
  jobSubject, serializeJobRecord, walletLockSubject } from '../src/async-lift-control-plane.js';
import {
  KA_VM_AUTHOR_ADDRESS, KA_VM_EXECUTOR_TX_HASH, KA_VM_KA_UAL,
  kaVmPublishRequest, kaVmRecoveryEvidence, recoveredResolution, stageKnowledgeAssetShareSnapshot,
} from '../../../scripts/testing/ka-vm-publish.js';

function completeResult(): AsyncKnowledgeAssetVmPublishCertifiedResult {
  return {
    status: 'confirmed', localFinalizationComplete: true,
    kaId: 7n, ual: KA_VM_KA_UAL, merkleRoot: new Uint8Array(32).fill(0x12), kaManifest: [],
    onChainResult: { txHash: KA_VM_EXECUTOR_TX_HASH, blockNumber: 1, blockTimestamp: 1, batchId: 7n,
      startKAId: 7n, endKAId: 7n, publisherAddress: KA_VM_AUTHOR_ADDRESS },
  };
}

async function scenario(config: Partial<AsyncLiftPublisherConfig> = {}) {
  const store = new OxigraphStore();
  let finish!: (result: AsyncKnowledgeAssetVmPublishExecutionResult) => void;
  let reject!: (error: Error) => void;
  const execution = new Promise<AsyncKnowledgeAssetVmPublishExecutionResult>((resolve, fail) => { finish = resolve; reject = fail; });
  const repair = vi.fn(async () => {});
  let confirm!: () => void;
  let ids = 0;
  const publisher = new TripleStoreAsyncLiftPublisher(store, {
    idGenerator: () => `job-${++ids}`, detachReceiptReconciliation: true,
    chainProofResolver: async () => recoveredResolution(),
    knowledgeAssetVmPublishRecoveryResolver: async () => kaVmRecoveryEvidence(),
    knowledgeAssetVmPublishHandler: {
      execute: async ({ publishOptions }) => {
        await publishOptions.onBeforeBroadcast?.({ txHash: KA_VM_EXECUTOR_TX_HASH, operationKind: 'create' });
        await publishOptions.onBroadcastAccepted?.({ txHash: KA_VM_EXECUTOR_TX_HASH, operationKind: 'create' });
        confirm = () => publishOptions.onPublishConfirmed?.({ txHash: KA_VM_EXECUTOR_TX_HASH });
        return execution;
      }, finalizeRecovered: repair,
    },
    ...config,
  });
  await stageKnowledgeAssetShareSnapshot({ store });
  const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
  await publisher.processNext('wallet-1');
  return { store, publisher, jobId, finish, reject, confirm, repair };
}

describe('detached local completion', () => {
  it('persists a completed executor result without replaying lifecycle recovery', async () => {
    const s = await scenario();
    s.finish(completeResult());
    await s.publisher.drainDetachedExecutions();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    expect(await s.publisher.reconcileTransactions()).toBe(0);
    expect(s.repair).not.toHaveBeenCalled();
  });

  it('finishes after proof released the wallet without disturbing its next claim', async () => {
    const s = await scenario();
    s.confirm();
    await s.publisher.reconcileTransactions();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('included');
    const nextId = await s.publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
      name: 'next', shareOperationId: 'next', intentKey: `sha256:${'cd'.repeat(32)}`,
    }));
    const nextClaim = await s.publisher.claimNext('wallet-1');
    expect(nextClaim?.jobId).toBe(nextId);
    s.finish(completeResult());
    await s.publisher.drainDetachedExecutions();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    // A new claim must still be exclusively owned after the older completion.
    expect(await s.publisher.claimNext('wallet-1')).toBeNull();
    await expect(s.publisher.openClaimSession(nextClaim!).update('validated', {
      validation: { canonicalRoots: [], canonicalRootMap: {}, swmQuadCount: 2,
        authorityProofRef: 'knowledge-asset-lifecycle', transitionType: 'CREATE' },
    })).resolves.toBeUndefined();
    expect((await s.publisher.getStatus(nextId))?.status).toBe('validated');
    expect(s.repair).not.toHaveBeenCalled();
  });

  it('releases the wallet without the checks of the queued seal, which only a recovery needs', async () => {
    const proof = vi.fn(async () => recoveredResolution());
    const evidence = vi.fn(async () => kaVmRecoveryEvidence());
    const s = await scenario({ chainProofResolver: proof, knowledgeAssetVmPublishRecoveryResolver: evidence });
    s.confirm();
    await s.publisher.reconcileTransactions();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('included');
    const unbound = { sealChainId: undefined, sealKav10Address: undefined, txHash: KA_VM_EXECUTOR_TX_HASH, operationKind: 'create' };
    expect(proof.mock.calls.map(([lookup]: any) => lookup)).toEqual([expect.objectContaining(unbound)]);
    expect(evidence.mock.calls.map(([, lookup, , options]: any) => [lookup, options.sameProcess])).toEqual([[expect.objectContaining(unbound), true]]);
    s.reject(new Error('local work failed'));
    await s.publisher.drainDetachedExecutions();

    // The same job without the process that sent it: bound to the seal again.
    const other = await scenario({ chainProofResolver: proof, knowledgeAssetVmPublishRecoveryResolver: evidence });
    other.reject(new Error('local work failed'));
    await other.publisher.drainDetachedExecutions();
    await other.publisher.reconcileTransactions();
    expect((proof.mock.calls as any).at(-1)[0]).toMatchObject({ sealChainId: expect.any(String), sealKav10Address: expect.any(String) });
  });

  it('keeps why a job in flight could not be settled until recovery learns more', async () => {
    const answers = [{ status: 'unrecognized' }, { status: 'inconclusive', reason: 'absence-unproven' }, { status: 'pending-mempool' }] as const;
    let turn = 0;
    let clock = Date.now();
    const s = await scenario({ now: () => clock, chainProofResolver: async () => answers[turn++] ?? recoveredResolution() });
    clock += 16 * 60_000;
    const check = async () => s.publisher.lastChainProofCheck((await s.publisher.getStatus(s.jobId))!)?.outcome;
    s.reject(new Error('local work failed'));
    await s.publisher.drainDetachedExecutions();
    expect(await check()).toBeUndefined();
    for (const expected of ['unrecognized', 'absence-unproven', undefined]) {
      expect(await s.publisher.reconcileTransactions()).toBe(0);
      expect(await check()).toBe(expected);
      expect((await s.publisher.getStatus(s.jobId))?.status).toBe('broadcast');
    }
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    expect(await check()).toBeUndefined();
  });

  it.each(['broadcast', 'included'] as const)('says why a job in %s waits only once its transaction was sent 15 minutes ago', async (status) => {
    let clock = Date.now();
    const s = await scenario({ now: () => clock, chainProofResolver: async () => ({ status: 'inconclusive', reason: 'absence-unproven' }) });
    s.reject(new Error('local work failed'));
    await s.publisher.drainDetachedExecutions();
    const check = async () => s.publisher.lastChainProofCheck((await s.publisher.getStatus(s.jobId))!);
    clock += 14 * 60_000;
    // The time of the inclusion does not count, only that of the transaction.
    if (status === 'included') await s.publisher.update(s.jobId, 'included', { inclusion: { txHash: KA_VM_EXECUTOR_TX_HASH, blockNumber: 1 } });
    const at = clock;
    expect(await s.publisher.reconcileTransactions()).toBe(0);
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe(status);
    expect(await check()).toBeUndefined();
    clock += 2 * 60_000;
    expect(await check()).toEqual({ outcome: 'absence-unproven', at });
  });

  it.each(['cleared', 'cleared elsewhere', 'settled'])('forgets why a job in flight waited once it is %s by hand', async (how) => {
    const s = await scenario({ chainProofResolver: async () => ({ status: 'unrecognized' }) });
    const kept = () => (s.publisher as unknown as { interruptedChecks: Map<string, unknown> }).interruptedChecks.size;
    s.reject(new Error('local work failed'));
    await s.publisher.drainDetachedExecutions();
    await s.publisher.reconcileTransactions();
    expect(kept()).toBe(1);
    if (how === 'settled') {
      await s.publisher.recordPublishFailure(s.jobId, { error: new Error('RPC endpoint temporarily unavailable'),
        failedFromState: 'broadcast', errorPayloadRef: 'urn:dkg:test:error' });
    } else {
      const by = how === 'cleared' ? s.publisher : new TripleStoreAsyncLiftPublisher(s.store);
      expect(await by.clearTerminalJob(s.jobId, { pendingTransactionOverride: { kind: 'nodeOperator' } })).toEqual({ outcome: 'cleared' });
      if (how === 'cleared elsewhere') await s.publisher.reconcileTransactions();
    }
    expect(kept()).toBe(0);
  });

  it.each(['unmarked', 'tentative', 'failed', 'local', 'confirmed-no-chain', 'wrong-hash', 'malformed'])(
    'retains recovery for %s results', async (kind) => {
      const s = await scenario();
      const result: PublishResult & { localFinalizationComplete?: true } = { ...completeResult() };
      if (kind === 'unmarked') delete result.localFinalizationComplete;
      if (kind === 'tentative' || kind === 'failed') result.status = kind;
      if (kind === 'local') { result.status = 'tentative'; delete result.onChainResult; }
      if (kind === 'confirmed-no-chain') delete result.onChainResult;
      if (kind === 'wrong-hash') result.onChainResult!.txHash = `0x${'ef'.repeat(32)}`;
      if (kind === 'malformed') (result as unknown as { merkleRoot: unknown }).merkleRoot = null;
      // Untyped external executors can violate the TypeScript contract; retain runtime defenses.
      s.finish(result as unknown as AsyncKnowledgeAssetVmPublishExecutionResult);
      await s.publisher.drainDetachedExecutions();
      expect((await s.publisher.getStatus(s.jobId))?.status).toBe('broadcast');
      expect(await s.publisher.reconcileTransactions()).toBe(1);
      expect(s.repair).toHaveBeenCalledOnce();
    },
  );

  it.each(['token', 'wallet'])('rejects a late result after its claim %s changes', async (field) => {
    const s = await scenario();
    const job = await s.publisher.getStatus(s.jobId);
    if (!job || job.status !== 'broadcast') throw new Error('expected broadcast');
    const replacement = { ...job, claim: { ...job.claim,
      ...(field === 'token' ? { claimToken: 'replacement' } : { walletId: 'wallet-2' }),
    } };
    const rows = serializeJobRecord(replacement, DEFAULT_CONTROL_GRAPH_URI);
    await s.store.replaceSubject(DEFAULT_CONTROL_GRAPH_URI, jobSubject(s.jobId), rows.jobQuads);
    s.finish(completeResult());
    await s.publisher.drainDetachedExecutions();
    expect(await s.publisher.getStatus(s.jobId)).toEqual(replacement);
  });

  it('leaves a failed job untouched by a late successful executor', async () => {
    const s = await scenario();
    await s.publisher.recordPublishFailure(s.jobId, {
      error: new Error('ambiguous execution'), failedFromState: 'broadcast', errorPayloadRef: 'urn:test:failure',
    });
    const failed = await s.publisher.getStatus(s.jobId);
    s.finish(completeResult());
    await s.publisher.drainDetachedExecutions();
    expect(await s.publisher.getStatus(s.jobId)).toEqual(failed);
  });

  it('does not rewrite a job finalized before its late executor result', async () => {
    const s = await scenario();
    await s.publisher.recordPublishResult(s.jobId, completeResult());
    const finalized = await s.publisher.getStatus(s.jobId);
    expect(finalized?.status).toBe('finalized');
    const write = vi.spyOn(s.store, 'replaceSubjectAndInsert');
    s.finish(completeResult());
    await s.publisher.drainDetachedExecutions();
    expect(await s.publisher.getStatus(s.jobId)).toEqual(finalized);
    expect(write).not.toHaveBeenCalled();
    expect(s.repair).not.toHaveBeenCalled();
  });

  it('uses recovery when the detached executor rejects', async () => {
    const s = await scenario();
    s.reject(new Error('receipt polling failed'));
    await s.publisher.drainDetachedExecutions();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('broadcast');
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect(s.repair).toHaveBeenCalledOnce();
  });

  it('keeps ownership and drain pending while terminal persistence is in flight', async () => {
    const s = await scenario();
    let entered!: () => void;
    const atWrite = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const writeGate = new Promise<void>((resolve) => { release = resolve; });
    const replace = s.store.replaceSubjectAndInsert.bind(s.store);
    s.store.replaceSubjectAndInsert = async (...args) => {
      if (args[2].some((q) => q.predicate === CONTROL_STATUS && q.object === '"finalized"')) {
        entered();
        await writeGate;
      }
      return replace(...args);
    };
    s.finish(completeResult());
    let drained = false;
    const draining = s.publisher.drainDetachedExecutions().then(() => { drained = true; });
    try {
      await atWrite;
      expect(drained).toBe(false);
      // Recovery filters the still-owned execution before trying its transition lock.
      expect(await s.publisher.reconcileTransactions()).toBe(0);
      expect(s.repair).not.toHaveBeenCalled();
    } finally {
      release();
      await draining;
    }
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
  });

  it('preserves chain recovery when the terminal store write fails', async () => {
    const s = await scenario();
    const replace = s.store.replaceSubjectAndInsert.bind(s.store);
    let fail = true;
    s.store.replaceSubjectAndInsert = async (...args) => {
      if (fail && args[2].some((q) => q.predicate === CONTROL_STATUS && q.object === '"finalized"')) {
        fail = false;
        throw new Error('terminal store unavailable');
      }
      return replace(...args);
    };
    s.finish(completeResult());
    await s.publisher.drainDetachedExecutions();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('included');
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect(s.repair).toHaveBeenCalledOnce();
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
  });

  it('serializes a new claim with deletion after the old matching wallet-lock read', async () => {
    const s = await scenario();
    const nextId = await s.publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
      name: 'next', shareOperationId: 'next', intentKey: `sha256:${'cd'.repeat(32)}`,
    }));
    let entered!: () => void;
    const atDelete = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const remove = s.store.deleteByPatternWithoutCount.bind(s.store);
    s.store.deleteByPatternWithoutCount = async (...args) => {
      if (args[0].graph === DEFAULT_WALLET_LOCK_GRAPH_URI
        && args[0].subject === walletLockSubject('wallet-1')) {
        entered();
        await gate;
      }
      return remove(...args);
    };
    s.finish(completeResult());
    await atDelete;
    let claimed = false;
    const next = s.publisher.claimNext('wallet-1').then((job) => { claimed = true; return job; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(claimed).toBe(false);
    } finally {
      release();
      await s.publisher.drainDetachedExecutions();
    }
    expect((await next)?.jobId).toBe(nextId);
    expect(await s.publisher.claimNext('wallet-1')).toBeNull();
  });
});

/** Confirmed on chain, but a required local finalization write failed: the executor withholds its certificate. */
function uncertifiedResult(): AsyncKnowledgeAssetVmPublishExecutionResult {
  return { ...completeResult(), localFinalizationComplete: undefined };
}

/**
 * A runtime with chain recovery whose RPC-acceptance checkpoint is refused by the store. As the chain
 * adapter does, the executor swallows that error and carries on, so the publish completes inline.
 */
async function inlineScenario(options: {
  result?: AsyncKnowledgeAssetVmPublishExecutionResult;
  config?: Partial<AsyncLiftPublisherConfig>;
  request?: KnowledgeAssetVmPublishRequest;
  operationKind?: 'create' | 'update';
  withoutLifecycleRepair?: boolean;
  withoutWriteAhead?: boolean;
} = {}) {
  const store = new OxigraphStore();
  const replace = store.replaceSubjectAndInsert.bind(store);
  let refusedCheckpoints = 0;
  store.replaceSubjectAndInsert = async (...args) => {
    if (refusedCheckpoints === 0 && args[2].some((q) => q.object.includes('rpcAcceptedAt'))) {
      refusedCheckpoints += 1;
      throw new Error('Store scheduler queue wait timeout');
    }
    return replace(...args);
  };
  const clock = { now: 1_000 };
  const signed = { txHash: KA_VM_EXECUTOR_TX_HASH, nonce: 17, operationKind: options.operationKind ?? 'create' };
  let ids = 0;
  let executed = false;
  const repair = vi.fn(async () => {});
  const execute = vi.fn<NonNullable<AsyncLiftPublisherConfig['knowledgeAssetVmPublishHandler']>['execute']>(
    async ({ publishOptions }) => {
      if (!options.withoutWriteAhead) {
        await publishOptions.onBeforeBroadcast?.(signed);
        try {
          await publishOptions.onBroadcastAccepted?.(signed);
        } catch { /* the transaction is already on the wire */ }
      }
      publishOptions.onPublishConfirmed?.({ txHash: KA_VM_EXECUTOR_TX_HASH });
      executed = true;
      return options.result ?? uncertifiedResult();
    },
  );
  const start = (): TripleStoreAsyncLiftPublisher => new TripleStoreAsyncLiftPublisher(store, {
    now: () => clock.now, idGenerator: () => `job-${++ids}`, detachReceiptReconciliation: true,
    chainProofResolver: async () => recoveredResolution(),
    knowledgeAssetVmPublishRecoveryResolver: async () => kaVmRecoveryEvidence(),
    knowledgeAssetVmPublishHandler: {
      execute, ...(options.withoutLifecycleRepair ? {} : { finalizeRecovered: repair }),
    },
    ...options.config,
  });
  const publisher = start();
  await stageKnowledgeAssetShareSnapshot({ store });
  const jobId = await publisher.enqueueKnowledgeAssetVmPublish(options.request ?? kaVmPublishRequest());
  return { store, publisher, start, clock, jobId, execute, repair,
    executed: () => executed, refusedCheckpoints: () => refusedCheckpoints };
}

const updatesOnly = (_walletId: string, kind: 'create' | 'update' | undefined) => kind !== 'create';

/** A seal stored before the asset id was part of it. */
function requestWithoutPinnedId(): KnowledgeAssetVmPublishRequest {
  const request = kaVmPublishRequest();
  const { reservedKaId: _unpinned, ...seal } = request.seal;
  return { ...request, seal };
}

describe('inline local completion', () => {
  it('leaves a confirmed publish with incomplete local finalization to recovery', async () => {
    const s = await inlineScenario();
    let demandsAfterExecution = 0;
    s.publisher.reconciliationScheduling.attachScheduler({
      onReconciliationDemand: () => { if (s.executed()) demandsAfterExecution += 1; }, onWalletRelease: () => {},
    });
    const processed = await s.publisher.processNext('wallet-1');

    expect(s.refusedCheckpoints()).toBe(1);
    expect(processed?.status).toBe('broadcast');
    expect(processed?.timestamps.rpcAcceptedAt).toBeUndefined();
    expect(processed?.broadcast).toMatchObject({ txHash: KA_VM_EXECUTOR_TX_HASH, nonce: 17, operationKind: 'create' });
    expect(s.repair).not.toHaveBeenCalled();
    // Releasing the job asks for the pass that repairs it; it does not wait for the next sweep.
    expect(demandsAfterExecution).toBe(1);
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    expect(s.repair).toHaveBeenCalledOnce();
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it('retries a failed repair without executing the publish again', async () => {
    const s = await inlineScenario();
    s.repair.mockRejectedValueOnce(new Error('Store scheduler queue wait timeout'));
    await s.publisher.processNext('wallet-1');
    expect(await s.publisher.reconcileTransactions()).toBe(0);
    const waiting = await s.publisher.getStatus(s.jobId);
    expect(waiting?.status).toBe('broadcast');
    // What the job itself says about the wait: the chain part is done, the local part is not.
    expect(waiting?.timestamps.finalityObservedAt).toBe(s.clock.now);
    // The proof frees the wallet, but the job itself is never offered to a worker again.
    expect(await s.publisher.processNext('wallet-1')).toBeNull();
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    expect(s.repair).toHaveBeenCalledTimes(2);
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it('finalizes the held job after a restart without executing it again', async () => {
    const s = await inlineScenario();
    await s.publisher.processNext('wallet-1');
    const restarted = s.start();
    expect(await restarted.recover()).toBe(1);
    expect((await restarted.getStatus(s.jobId))?.status).toBe('finalized');
    expect(s.repair).toHaveBeenCalledOnce();
    expect(await restarted.processNext('wallet-1')).toBeNull();
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['still pending', { status: 'pending-awaiting-confirmation' }],
    // What the runtime answers for a missing transaction whose asset is already minted.
    ['unproven', { status: 'inconclusive', reason: 'absence-unproven' }],
  ] as const)('never offers the job for a second send while its proof is %s', async (_label, resolution) => {
    const s = await inlineScenario({ config: { chainProofResolver: async () => resolution } });
    await s.publisher.processNext('wallet-1');
    s.clock.now += 24 * 60 * 60 * 1_000;
    for (const publisher of [s.publisher, s.start()]) {
      expect(await publisher.recover()).toBe(0);
      expect((await publisher.getStatus(s.jobId))?.status).toBe('broadcast');
      expect(await publisher.processNext('wallet-1')).toBeNull();
      expect(await publisher.processNext('wallet-2')).toBeNull();
      // Asking for the same publish again joins the held job.
      expect(await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest())).toBe(s.jobId);
    }
    expect(await s.publisher.list()).toHaveLength(1);
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it('finalizes a certified result without recovery', async () => {
    const s = await inlineScenario({ result: completeResult() });
    expect((await s.publisher.processNext('wallet-1'))?.status).toBe('finalized');
    expect(s.refusedCheckpoints()).toBe(1);
    expect(await s.publisher.reconcileTransactions()).toBe(0);
    expect(s.repair).not.toHaveBeenCalled();
    expect(await s.publisher.claimNext('wallet-1')).toBeNull();
  });

  it.each([
    ['detachment is not enabled', { config: { detachReceiptReconciliation: false } }],
    ['there is no chain-proof resolver', { config: { chainProofResolver: undefined } }],
    ['there is no canonical recovery resolver', { config: { knowledgeAssetVmPublishRecoveryResolver: undefined } }],
    ['the wallet cannot prove its transactions', { config: { chainProofCapableForWallet: () => false } }],
    // Before the send the queue can only ask about an update; the record then says it was a create.
    ['the wallet can settle updates but not the create it sent', { config: { chainProofCapableForWallet: updatesOnly } }],
    ['the seal pins no asset id', { request: requestWithoutPinnedId() }],
    ['nothing can repair the lifecycle', { withoutLifecycleRepair: true }],
  ])('still finalizes an uncertified result when %s', async (_label, options) => {
    const s = await inlineScenario(options);
    expect((await s.publisher.processNext('wallet-1'))?.status).toBe('finalized');
    expect(s.execute).toHaveBeenCalledOnce();
    // Nothing would ever free the wallet of a job that recovery cannot settle.
    const nextId = await s.publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
      name: 'next', shareOperationId: 'next', intentKey: `sha256:${'cd'.repeat(32)}`,
    }));
    expect((await s.publisher.claimNext('wallet-1'))?.jobId).toBe(nextId);
  });

  it('leaves an update to recovery on a wallet that can settle only updates', async () => {
    const s = await inlineScenario({ operationKind: 'update', config: { chainProofCapableForWallet: updatesOnly } });
    expect((await s.publisher.processNext('wallet-1'))?.status).toBe('broadcast');
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    expect(s.repair).toHaveBeenCalledOnce();
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it('refuses another version of the asset while the job waits, until it is cleared with the override', async () => {
    const s = await inlineScenario();
    s.repair.mockRejectedValue(new Error('VM materialization is not ready'));
    await s.publisher.processNext('wallet-1');
    expect(await s.publisher.reconcileTransactions()).toBe(0);
    const nextVersion = kaVmPublishRequest({ shareOperationId: 'share-op-2', intentKey: `sha256:${'cd'.repeat(32)}` });
    await expect(s.publisher.enqueueKnowledgeAssetVmPublish(nextVersion)).rejects.toThrow(AsyncLiftJobConflictError);
    expect(await s.publisher.clearTerminalJob(s.jobId)).toEqual({ outcome: 'rejected', reason: 'nonterminal' });
    expect(await s.publisher.clearTerminalJob(s.jobId, { pendingTransactionOverride: { kind: 'nodeOperator' } }))
      .toEqual({ outcome: 'cleared' });
    expect(await s.publisher.enqueueKnowledgeAssetVmPublish(nextVersion)).not.toBe(s.jobId);
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it('still fails a result that names another transaction, and lets the chain settle the recorded one', async () => {
    const result = uncertifiedResult();
    result.onChainResult!.txHash = `0x${'ef'.repeat(32)}`;
    const s = await inlineScenario({ result });
    expect((await s.publisher.processNext('wallet-1'))?.status).toBe('failed');
    expect(await s.publisher.reconcileTransactions()).toBe(1);
    expect((await s.publisher.getStatus(s.jobId))?.status).toBe('finalized');
    expect(s.repair).toHaveBeenCalledOnce();
    expect(s.execute).toHaveBeenCalledOnce();
  });

  it('does not hold a job that has no transaction on record', async () => {
    // Recovery would hand a job left in `validated` back to a worker, which would publish again.
    const s = await inlineScenario({ withoutWriteAhead: true });
    expect((await s.publisher.processNext('wallet-1'))?.status).toBe('finalized');
    s.clock.now += 24 * 60 * 60 * 1_000;
    expect(await s.publisher.recover()).toBe(0);
    expect(await s.publisher.processNext('wallet-1')).toBeNull();
    expect(s.execute).toHaveBeenCalledOnce();
  });
});
