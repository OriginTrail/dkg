import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TripleStoreAsyncLiftPublisher, hasOpenQueuedTransaction, readOpenQueuedTransactions, refuseBesideQueuedTransaction, type AsyncLiftPublisherConfig } from '../src/index.js';
import { KA_VM_AUTHOR_ADDRESS, kaVmPublishRequest, stageKnowledgeAssetShareSnapshot } from '../../../scripts/testing/ka-vm-publish.js';

const txHash = `0x${'ab'.repeat(32)}` as const;
const asset = { contextGraphId: 'music-social', name: 'albums', agentAddress: KA_VM_AUTHOR_ADDRESS };
type Handler = NonNullable<AsyncLiftPublisherConfig['knowledgeAssetVmPublishHandler']>;

let store: OxigraphStore;
let now: number;
beforeEach(async () => { store = new OxigraphStore(); now = 1_000_000; await stageKnowledgeAssetShareSnapshot({ store }); });
afterEach(() => store.close());

async function queueWith(handler: Partial<Handler>, config: Partial<AsyncLiftPublisherConfig> = {}) {
  const queue = new TripleStoreAsyncLiftPublisher(store, {
    now: () => now, rand: () => 0.5, ...config,
    knowledgeAssetVmPublishHandler: { execute: async () => { throw new Error('nothing may be sent'); }, ...handler } as Handler,
  } as AsyncLiftPublisherConfig);
  const jobId = await queue.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ agentAddress: KA_VM_AUTHOR_ADDRESS } as never));
  return { queue, jobId };
}

describe('a queued publish while another publish of the asset is open', () => {
  const besideOpenPublish = async () => {
    const other = { isOpen: true };
    const queued = await queueWith({ preflight: async () => {
      if (other.isOpen) throw Object.assign(new Error('open'), { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' });
      return { action: 'noop', reason: 'already-published' };
    } });
    return { ...queued, other };
  };
  const waiting = { status: 'failed', failure: {
    code: 'workspace_unavailable', failedFromState: 'claimed', retryable: true, resolution: 'reset_to_accepted',
    message: expect.stringContaining('Another publish of this asset is running, or its transaction is not settled yet.'),
  } };

  it('is tried again by itself, and ends once the asset is published', async () => {
    const { queue, jobId, other } = await besideOpenPublish();
    const job = await queue.processNext('wallet');
    expect(job).toMatchObject({ jobId, ...waiting });
    now = job!.timestamps.nextRetryAt! - 1;
    expect(await queue.processNext('wallet')).toBeNull();
    other.isOpen = false;
    now += 1;
    expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'finalized' });
  });

  it('is not sent when the last look before sending finds the asset published, and ends without a transaction', async () => {
    let looks = 0;
    let executions = 0;
    const { queue, jobId } = await queueWith({
      preflight: async () => (++looks === 1 ? { action: 'execute' } : { action: 'noop', reason: 'already-published' }),
      execute: async () => { executions += 1; throw new Error('nothing may be sent'); },
    });
    const job = await queue.processNext('wallet');
    expect(job).toMatchObject({ jobId, status: 'finalized', finalization: { mode: 'noop' } });
    expect(job!.broadcast).toBeUndefined();
    expect([looks, executions]).toEqual([2, 0]);
    expect(await queue.processNext('wallet')).toBeNull();
  });

  it('is not counted for half an hour, stays failed after ten more tries, and runs again once it is submitted again', async () => {
    const { queue, jobId, other } = await besideOpenPublish();
    const start = now;
    const pauses: number[] = [];
    const counts: number[] = [];
    for (let job = await queue.processNext('wallet'); job; job = await queue.processNext('wallet')) {
      expect(job).toMatchObject({ jobId, ...waiting });
      counts.push(job.retries.retryCount);
      const next = job.timestamps.nextRetryAt;
      if (next === undefined) break;
      pauses.push((next - now) / 1_000);
      now = next;
    }
    expect(pauses.slice(0, 8)).toEqual([5, 5, 10, 20, 40, 60, 60, 60]);
    expect(counts.filter(count => count === 0).length).toBe(counts.length - 10);
    expect(counts.at(-1)).toBe(10);
    expect((now - start) / 60_000).toBeGreaterThan(35);
    expect((now - start) / 60_000).toBeLessThan(40);
    now += 3_600_000;
    expect(await queue.processNext('wallet')).toBeNull();

    other.isOpen = false;
    await expect(queue.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ agentAddress: KA_VM_AUTHOR_ADDRESS } as never))).resolves.toBe(jobId);
    expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'finalized' });
  });
});

describe('a newer share of an asset whose job waits', () => {
  it.each([
    ['another publish', { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' }], ['the registration of the graph', { registrationOutcomeOpen: true }],
  ])('is queued once the job has spent its tries, not before (waiting for %s)', async (_, reason) => {
    const { queue, jobId } = await queueWith({ preflight: async ({ request }) => {
      if (request.shareOperationId !== 'newer') throw Object.assign(new Error('open'), reason);
      return { action: 'noop', reason: 'already-published' };
    } });
    const request = kaVmPublishRequest({ agentAddress: KA_VM_AUTHOR_ADDRESS } as never);
    const newer = { ...request, shareOperationId: 'newer', intentKey: `${request.intentKey}x` };
    let job = await queue.processNext('wallet');
    await expect(queue.enqueueKnowledgeAssetVmPublish(newer)).rejects.toMatchObject({ code: 'ASYNC_LIFT_JOB_CONFLICT', existingJobId: jobId });
    for (; job; job = await queue.processNext('wallet')) now = job.timestamps.nextRetryAt ?? now;

    now += 1;
    const next = await queue.enqueueKnowledgeAssetVmPublish(newer);
    expect(next).not.toBe(jobId);
    await expect(queue.enqueueKnowledgeAssetVmPublish(newer)).resolves.toBe(next);
    expect(await queue.processNext('wallet')).toMatchObject({ jobId: next, status: 'finalized' });
    expect(await queue.getStatus(jobId)).toMatchObject({ status: 'failed' });
  });

  it('is refused while the transaction of a job without tries left is open', async () => {
    const { queue, jobId } = await queueWith({ execute: async ({ publishOptions }) => {
      await publishOptions.onBeforeBroadcast!({ txHash, nonce: 1, operationKind: 'create' } as never);
      throw new Error('timed out');
    } }, { maxRetries: 0 });
    await queue.processNext('wallet');
    await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' });
    const request = kaVmPublishRequest({ agentAddress: KA_VM_AUTHOR_ADDRESS } as never);
    await expect(queue.enqueueKnowledgeAssetVmPublish({ ...request, shareOperationId: 'newer', intentKey: `${request.intentKey}x` }))
      .rejects.toMatchObject({ code: 'ASYNC_LIFT_JOB_CONFLICT', existingJobId: jobId });
  });
});

describe('a direct publish beside a queued one', () => {
  const refuse = (version: string) => refuseBesideQueuedTransaction(store, asset, version);
  /** The queue signed a transaction, and its publish ended without an answer. */
  const send = (nonce?: number): Partial<Handler> => ({ execute: async ({ publishOptions }) => {
    await publishOptions.onBeforeBroadcast!({ txHash, nonce, operationKind: 'create' } as never);
    throw new Error('timed out');
  } });

  it('goes on without a job, beside one that has sent nothing, and for another version', async () => {
    await expect(refuse('1')).resolves.toBeUndefined();
    const { queue, jobId } = await queueWith(send(1));
    await expect(refuse('1')).resolves.toBeUndefined();
    expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'broadcast' });
    await expect(refuse('2')).resolves.toBeUndefined();
  });

  // Without a nonce the queue can't prove that the transaction was dropped, so nothing it does by itself ends the wait.
  it.each([[1, true], [undefined, false]])('is refused while the transaction of the job is open, also once the job failed (nonce %s)', async (nonce, retryable) => {
    const { queue, jobId } = await queueWith(send(nonce));
    await queue.processNext('wallet');
    const refusal = { code: 'LIFT_JOB_PENDING_CHAIN_PROOF', existingJobId: jobId, message: expect.stringContaining('No second transaction was sent') };
    await expect(refuse('1')).rejects.toMatchObject({ ...refusal, retryable: true });
    await expect(refuse('1')).rejects.not.toThrow('clear-job');
    expect(await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' }))
      .toMatchObject({ status: 'failed', failure: { code: 'rpc_unavailable' } });
    await expect(refuse('1')).rejects.toMatchObject({ ...refusal, retryable });
    // The transaction of an update that was dropped is never settled, so the answer names the way out.
    await expect(refuse('1')).rejects.toThrow(`dkg publisher clear-job ${jobId} --allow-pending-transaction`);
  });

  it('goes on beside a job that failed without a transaction', async () => {
    const { queue } = await queueWith({ preflight: async () => { throw Object.assign(new Error('stale'), { code: 'PUBLISH_INTENT_STALE' }); } });
    expect(await queue.processNext('wallet')).toMatchObject({ status: 'failed' });
    await expect(refuse('1')).resolves.toBeUndefined();
  });
});

it('names the open transactions of the asset, with their content and the time they were sent', async () => {
  const read = () => readOpenQueuedTransactions(store, asset);
  const { queue, jobId } = await queueWith({ execute: async ({ publishOptions }) => {
    await publishOptions.onBeforeBroadcast!({ txHash, operationKind: 'create' } as never);
    throw new Error('timed out');
  } });
  await expect(read()).resolves.toEqual([]);
  await queue.processNext('wallet');
  const sent = [{ jobId, merkleRoot: kaVmPublishRequest({} as never).sealMerkleRoot, sentAtMs: now }];
  await expect(read()).resolves.toEqual(sent);
  await expect(readOpenQueuedTransactions(store, { ...asset, name: 'other' })).resolves.toEqual([]);
  // The queue keeps such a job for as long as it can't prove what became of the transaction.
  now += 3_600_000;
  await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' });
  await expect(read()).resolves.toEqual(sent);
});

it('finds the open transaction of a version by the UAL of its asset', async () => {
  const { kaUal, sealMerkleRoot } = kaVmPublishRequest({} as never) as { kaUal: string; sealMerkleRoot: string };
  const isOpen = (change = {}) => hasOpenQueuedTransaction(store, { contextGraphId: asset.contextGraphId, kaUal, merkleRoot: sealMerkleRoot, ...change });
  const { queue, jobId } = await queueWith({ execute: async ({ publishOptions }) => {
    await publishOptions.onBeforeBroadcast!({ txHash, operationKind: 'create' } as never);
    throw new Error('timed out');
  } });
  expect(await isOpen()).toBe(false);
  await queue.processNext('wallet');
  expect(await isOpen()).toBe(true);
  expect([await isOpen({ kaUal: `${kaUal}0` }), await isOpen({ merkleRoot: `0x${'99'.repeat(32)}` }), await isOpen({ contextGraphId: 'other' })])
    .toEqual([false, false, false]);
  await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' });
  expect(await isOpen()).toBe(true);
});
