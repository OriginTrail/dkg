// SPDX-License-Identifier: Apache-2.0
/**
 * A private share without a member's encryption key: it is repeated only while
 * the look for the key goes on, at most as often as its job allows, and every
 * answer names the member, as text and with a code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import type { OxigraphStore } from '@origintrail-official/dkg-storage';
import { WorkspaceAgentEncryptionKeyMissingError, type PromoteJob } from '@origintrail-official/dkg-publisher';
import { missingRecipient, recipient } from './_helpers/missing-share-recipient.js';
import { withDurableShareOwner } from './_helpers/durable-share-owner.js';
import { durableSynchronousShare } from '../src/daemon/routes/durable-synchronous-share.js';
import { synchronousShareFailureDecision } from '../src/daemon/routes/durable-share-response.js';
import { promoteJobToView } from '../src/daemon/routes/promote-job-view.js';
import { runPromoteJob } from '../src/daemon/worker/async-promote-worker.js';

const CODE = 'WORKSPACE_RECIPIENT_KEY_MISSING';
const context = { contextGraphId: 'cg-1', name: 'asset', phase: 'swm-share' };
const missing = (searchUnfinished: boolean) =>
  new WorkspaceAgentEncryptionKeyMissingError([recipient], missingRecipient, searchUnfinished);

describe('a share without a member\'s encryption key', () => {
  const stores: OxigraphStore[] = [];
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 }); });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });

  /** One share over HTTP; `unfinished[i]` is what attempt i finds, and a missing entry means that the key is there. */
  async function share(unfinished: boolean[]) {
    const promote = vi.fn(async () => {
      const attempt = promote.mock.calls.length - 1;
      if (attempt < unfinished.length) throw missing(unfinished[attempt]!);
      return { promotedCount: 1 };
    });
    const agent = withDurableShareOwner({ assertion: { promote } } as any, stores);
    const queue = agent.promoteQueue;
    const error = await durableSynchronousShare(agent, 'cg-1', 'asset').then(() => null, (thrown: unknown) => thrown);
    const [job] = await queue.list({ contextGraphId: 'cg-1' }) as PromoteJob[];
    const startedAt = Date.now();
    /** The job's later attempts, each as soon as it is due. */
    const finish = async () => {
      for (;;) {
        const current = await queue.getStatus(job!.jobId) as PromoteJob;
        if (current.state !== 'failed_retrying') return { job: current, elapsedMs: Date.now() - startedAt };
        vi.setSystemTime(current.attempt.nextRetryAt!);
        const claimed = await queue.claimNext('worker');
        await runPromoteJob({ job: claimed, queue, workerId: 'worker', runPromote: promote, now: Date.now,
          heartbeatIntervalMs: 0, log: () => {} });
      }
    };
    return { promote, answer: synchronousShareFailureDecision(error, context).response, finish };
  }

  it('ends at once when there is nothing left to look for', async () => {
    const { promote, answer, finish } = await share([false]);
    expect(answer).toMatchObject({ status: 500, body: {
      error: missingRecipient, code: CODE, agentAddresses: [recipient], recoveryState: 'inspection-required', retryable: false,
    } });
    const { job, elapsedMs } = await finish();
    expect(elapsedMs).toBe(0);
    expect(promote).toHaveBeenCalledTimes(1);
    expect(promoteJobToView(job)).toMatchObject({ state: 'failed', attempts: 1,
      lastError: { code: 'fatal', diagnosticCode: CODE, retryable: false, message: missingRecipient } });
  });

  it('succeeds about a minute later when the next look finds the key', async () => {
    const { promote, answer, finish } = await share([true]);
    expect(answer).toMatchObject({ status: 503, body: {
      error: missingRecipient, code: CODE, agentAddresses: [recipient], recoveryState: 'pending', retryable: true,
    } });
    const { job, elapsedMs } = await finish();
    expect(job.state).toBe('succeeded');
    expect(promote).toHaveBeenCalledTimes(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(48_000);
    expect(elapsedMs).toBeLessThanOrEqual(72_000);
  });

  it('ends about a minute later when the next look finds none', async () => {
    const { promote, finish } = await share([true, false]);
    const { job, elapsedMs } = await finish();
    expect(job.state).toBe('failed');
    expect(promote).toHaveBeenCalledTimes(2);
    expect(elapsedMs).toBeLessThanOrEqual(72_000);
  });

  it('is never repeated more often than its job allows', async () => {
    const { promote, finish } = await share(Array.from({ length: 20 }, () => true));
    const { job } = await finish();
    expect(promote).toHaveBeenCalledTimes(job.attempt.maxRetries);
    expect(promoteJobToView(job)).toMatchObject({ state: 'failed', attempts: 5, maxAttempts: 5,
      lastError: { code: 'fatal', diagnosticCode: CODE, retryable: false, message: missingRecipient } });
  });
});
