/**
 * #4552 — the node and its publish queue can send from the same wallet. When another transaction takes the
 * wallet's next nonce, the TRAC approval before a publish is refused, and nothing was published. The job then
 * tries again by itself. The same refusal of the publish transaction itself stays held for chain proof.
 */
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it } from 'vitest';
import { mapExecutionFailure } from '../src/async-lift-execution-failure.js';
import { hasBroadcastEvidence, isHeldForChainProof } from '../src/async-lift-retry-disposition.js';
import { TX_HASH, createAsyncLift2270Harness, expectFailed, scheduledDelay } from './_helpers/async-lift-2270-harness.js';
import { seedLegacyRawLiftTestJob } from './_helpers/legacy-raw-lift.js';
import { RETRY_LANE, createStoreRejectionFixtures, rawLiftRequest } from './_helpers/store-rejection-2940.js';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';

/** The errors as ethers makes them from an endpoint's answer to `eth_sendRawTransaction`. */
const refusal = (code: 'NONCE_EXPIRED' | 'REPLACEMENT_UNDERPRICED', short: string, answer: string) => () =>
  ethers.makeError(short, code, {
    transaction: '0x02f8', info: { error: { code: -32000, message: answer } },
  } as never);
const nonceExpired = refusal('NONCE_EXPIRED', 'nonce has already been used', 'nonce too low: next nonce 46, tx nonce 45');
const replacementUnderpriced = refusal('REPLACEMENT_UNDERPRICED', 'replacement fee too low', 'replacement transaction underpriced');
const REFUSALS = [
  ['NONCE_EXPIRED', nonceExpired, 'nonce_conflict'],
  ['REPLACEMENT_UNDERPRICED', replacementUnderpriced, 'rpc_unavailable'],
] as const;

const map = (error: unknown, overrides = {}) => mapExecutionFailure({
  jobId: 'taken-nonce', currentStatus: 'validated', requestedOrigin: 'broadcast',
  evidence: { neverDispatched: true }, error, now: () => 1, ...overrides,
});

describe('#4552 a queued publish whose wallet number was taken by another transaction', () => {
  const h = createAsyncLift2270Harness();
  const { stage, failsOnceThenPublishes, firesBroadcastThenThrows } = createStoreRejectionFixtures(h);

  beforeEach(() => h.reset());

  it.each(REFUSALS)('tries the same job again after %s before the write-ahead, and finalizes it', async (code, make) => {
    expect(make()).toMatchObject({ code });
    const attempts = { n: 0 };
    const publisher = h.createPublisher({
      ...RETRY_LANE, knowledgeAssetVmPublishHandler: failsOnceThenPublishes(make, attempts),
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());

    const failed = expectFailed(await publisher.processNext('wallet-1'));

    expect(failed.failure).toMatchObject({
      failedFromState: 'validated', code: 'workspace_unavailable', retryable: true, resolution: 'reset_to_accepted',
      message: 'Another transaction of the same wallet took the number (nonce) that a transaction for this job was about to use. '
        + 'Nothing was published for this job. The node tries it again by itself until its tries are spent.',
    });
    expect(hasBroadcastEvidence(failed)).toBe(false);
    expect(scheduledDelay(failed)).toBe(100);
    expect(publisher.describeConfiguredRetryState(failed)).toMatchObject({ autoRetryEligible: true, waitingReason: 'backoff' });
    // Not before its time.
    expect(await publisher.claimNext('wallet-1')).toBeNull();

    h.advance(100);
    expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized', retries: { retryCount: 1 } });
    expect(attempts.n).toBe(2);
  });

  it('stops after the usual number of tries', async () => {
    let attempts = 0;
    const publisher = h.createPublisher({
      ...RETRY_LANE, maxRetries: 2,
      knowledgeAssetVmPublishHandler: { execute: async () => { attempts += 1; throw nonceExpired(); } },
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    for (let i = 0; i < 5; i += 1) {
      await publisher.processNext('wallet-1');
      h.advance(10_000);
    }
    expect(attempts).toBe(3);
    expect(expectFailed(await publisher.getStatus(jobId)).timestamps.nextRetryAt).toBeUndefined();
  });

  it.each(REFUSALS)('keeps a publish refused with %s after the write-ahead for chain proof', async (_code, make) => {
    const attempts = { n: 0 };
    const publisher = h.createPublisher({
      ...RETRY_LANE, knowledgeAssetVmPublishHandler: firesBroadcastThenThrows(make(), attempts),
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());

    const held = await publisher.processNext('wallet-1');

    expect(held).toMatchObject({ jobId, status: 'broadcast', broadcast: { txHash: TX_HASH } });
    expect(held?.timestamps.nextRetryAt).toBeUndefined();
    h.advance(10_000);
    expect(await publisher.processNext('wallet-2')).toBeNull();
    expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'broadcast', broadcast: { txHash: TX_HASH } });
    expect(attempts.n).toBe(1);
  });

  it.each(REFUSALS)('holds an older kind of job refused with %s after the write-ahead', async (_code, make, today) => {
    let attempts = 0;
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      publishExecutor: async (input) => {
        attempts += 1;
        await input.publishOptions.onBeforeBroadcast?.({ txHash: TX_HASH, nonce: 7 });
        throw make();
      },
    });
    await stage();
    await seedLegacyRawLiftTestJob(h.store, rawLiftRequest(), { now: () => 1_000, idGenerator: () => 'raw-job-1' });

    const failed = expectFailed(await publisher.processNext('wallet-1'));

    expect(failed).toMatchObject({ failure: { failedFromState: 'broadcast', code: today }, broadcast: { txHash: TX_HASH } });
    expect(isHeldForChainProof(failed)).toBe(true);
    expect(failed.timestamps.nextRetryAt).toBeUndefined();
    h.advance(10_000);
    expect(await publisher.processNext('wallet-2')).toBeNull();
    expect(attempts).toBe(1);
  });

  it('leaves an error that only says "nonce too low" to a retry by hand', async () => {
    const attempts = { n: 0 };
    const publisher = h.createPublisher({
      ...RETRY_LANE, knowledgeAssetVmPublishHandler: failsOnceThenPublishes(() => new Error('nonce too low'), attempts),
    });
    await stage();
    await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());

    const failed = expectFailed(await publisher.processNext('wallet-1'));

    expect(failed.failure).toMatchObject({ failedFromState: 'broadcast', code: 'nonce_conflict', message: 'nonce too low' });
    expect(failed.timestamps.nextRetryAt).toBeUndefined();
    h.advance(10_000);
    expect(await publisher.processNext('wallet-1')).toBeNull();
    expect(attempts.n).toBe(1);
  });

  it.each([
    ['no proof', { evidence: undefined }],
    ['a transaction that may have been sent', { evidence: { neverDispatched: false } }],
    ['a job recorded as broadcast', { currentStatus: 'broadcast' }],
  ])('keeps the class of both codes with %s', (_name, overrides) => {
    for (const [, make, today] of REFUSALS) {
      expect(map(make(), overrides)).toMatchObject({ failedFromState: 'broadcast', code: today });
    }
  });

  it.each(['txHash', 'transactionHash', 'receipt'])('does not try again by itself when the error carries a %s', (key) => {
    for (const [, make, today] of REFUSALS) {
      expect(map(Object.assign(make(), { [key]: TX_HASH }))).toMatchObject({ failedFromState: 'broadcast', code: today });
    }
  });

  it('does not read a code from a cause or from an accessor that throws', () => {
    expect(map(new Error('wrapped', { cause: nonceExpired() })).code).toBe('rpc_unavailable');
    const hostile = Object.defineProperty(new Error('nonce too low'), 'code', { get() { throw new Error('hostile'); } });
    expect(map(hostile).code).toBe('nonce_conflict');
  });

  it('keeps the message of a registration whose result is not known yet', () => {
    const error = Object.assign(nonceExpired(), { registrationOutcomeOpen: true });
    expect(map(error, { requestedOrigin: 'validated' })).toMatchObject({
      code: 'workspace_unavailable', message: expect.stringContaining('The context graph is being registered on chain'),
    });
  });
});
