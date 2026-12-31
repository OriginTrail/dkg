/** A queued publish whose record times out in the store before the transaction is sent goes out by itself, once. */
import { beforeEach, expect, it } from 'vitest';
import { StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import type { LiftJobHex, PublishOptions } from '../src/index.js';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { confirmedPublishResult, createAsyncLift2270Harness } from './_helpers/async-lift-2270-harness.js';
import { interceptJobWrites } from './_helpers/lift-job-writes.js';
import { RETRY_LANE, adapterRewrap, createStoreRejectionFixtures } from './_helpers/store-rejection-2940.js';

const h = createAsyncLift2270Harness();
const { stage } = createStoreRejectionFixtures(h);
beforeEach(() => h.reset());

it.each(['create', 'update'] as const)('a queued %s goes out by itself, once, after its record has timed out before the send', async (kind) => {
  await stage();
  let timedOut = false;
  interceptJobWrites(h.store, async (status, write) => {
    if (status !== 'broadcast' || timedOut) return write();
    timedOut = true;
    throw new StoreOperationTimeoutError({ backend: 'test-store', operation: 'replaceSubjectAndInsert', timeoutMs: 1_000, outcome: 'indeterminate' });
  });
  let attempts = 0, sent = 0;
  // An adapter that signs, waits for the record, and only then sends.
  const execute = async ({ publishOptions }: { publishOptions: Pick<PublishOptions, 'onBeforeBroadcast'> }) => {
    const txHash = `0x${(attempts += 1).toString(16).padStart(64, '0')}` as LiftJobHex;
    try {
      await publishOptions.onBeforeBroadcast?.({ txHash, nonce: 7, operationKind: kind });
    } catch (error) {
      throw adapterRewrap(error);
    }
    sent += 1;
    const result = confirmedPublishResult();
    return { ...result, onChainResult: { ...result.onChainResult!, txHash } };
  };
  const publisher = h.createPublisher({
    ...RETRY_LANE, publishExecutor: execute, knowledgeAssetVmPublishHandler: { execute, finalizeRecovered: async () => undefined },
  });
  const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest(kind === 'update' ? { vmCurrentAssertion: 'aa'.repeat(32) } : {}));
  await publisher.processNext('wallet-1');
  expect([timedOut, attempts, sent]).toEqual([true, 1, 0]);

  // Ten rounds of the worker in the next hours, and nobody does anything.
  for (let round = 0; round < 10; round += 1) {
    h.advance(600_000);
    await publisher.recover();
    await publisher.processNext('wallet-1');
  }
  const job = (await publisher.getStatus(jobId))!;
  expect({ status: job.status, waitingFor: publisher.describeConfiguredRetryState(job)?.waitingReason, sent }).toEqual({ status: 'finalized', waitingFor: undefined, sent: 1 });
});
