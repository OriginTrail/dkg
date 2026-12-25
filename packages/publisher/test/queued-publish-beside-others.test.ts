import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TripleStoreAsyncLiftPublisher, refuseBesideQueuedTransaction, type AsyncLiftPublisherConfig } from '../src/index.js';
import { KA_VM_AUTHOR_ADDRESS, kaVmPublishRequest, stageKnowledgeAssetShareSnapshot } from '../../../scripts/testing/ka-vm-publish.js';

const txHash = `0x${'ab'.repeat(32)}` as const;
const asset = { contextGraphId: 'music-social', name: 'albums', agentAddress: KA_VM_AUTHOR_ADDRESS };
type Handler = NonNullable<AsyncLiftPublisherConfig['knowledgeAssetVmPublishHandler']>;

let store: OxigraphStore;
let now: number;
beforeEach(async () => { store = new OxigraphStore(); now = 1_000_000; await stageKnowledgeAssetShareSnapshot({ store }); });
afterEach(() => store.close());

async function queueWith(handler: Partial<Handler>) {
  const queue = new TripleStoreAsyncLiftPublisher(store, {
    now: () => now, rand: () => 0.5,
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

  it('stays failed after its last try, about seven minutes later, and runs again once it is submitted again', async () => {
    const { queue, jobId, other } = await besideOpenPublish();
    const start = now;
    let tries = 0;
    for (let job = await queue.processNext('wallet'); job; job = await queue.processNext('wallet')) {
      tries += 1;
      expect(job).toMatchObject({ jobId, ...waiting });
      now = job.timestamps.nextRetryAt ?? now;
    }
    expect(tries).toBe(11);
    expect((now - start) / 60_000).toBeCloseTo(7, 0);
    now += 3_600_000;
    expect(await queue.processNext('wallet')).toBeNull();

    other.isOpen = false;
    await expect(queue.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ agentAddress: KA_VM_AUTHOR_ADDRESS } as never))).resolves.toBe(jobId);
    expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'finalized' });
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
    expect(await queue.recordPublishFailure(jobId, { error: new Error('no answer'), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' }))
      .toMatchObject({ status: 'failed', failure: { code: 'rpc_unavailable' } });
    await expect(refuse('1')).rejects.toMatchObject({ ...refusal, retryable });
  });

  it('goes on beside a job that failed without a transaction', async () => {
    const { queue } = await queueWith({ preflight: async () => { throw Object.assign(new Error('stale'), { code: 'PUBLISH_INTENT_STALE' }); } });
    expect(await queue.processNext('wallet')).toMatchObject({ status: 'failed' });
    await expect(refuse('1')).resolves.toBeUndefined();
  });
});
