import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SWM_AUTHOR_INVENTORY_ROWS_V1, SwmAuthorInventoryCodecErrorV1, snapshotLocalSwmInventoryRows } from '@origintrail-official/dkg-core';
import { createAsyncPromoteWorkerFixture, promoteFailureDiagnostics } from './_helpers/async-promote-worker-fixture.js';
import { runPromoteJob } from '../src/daemon/worker/async-promote-worker.js';
import { promoteJobToView } from '../src/daemon/routes/promote-job-view.js';
import { classifySynchronousShareFailure } from '../src/daemon/routes/durable-share-response.js';
import { DurableShareFailure } from '../src/daemon/routes/durable-share-failure.js';

/** The error the node's inventory writer throws past its row limit, not a hand-built copy. */
function inventoryLimitError(): SwmAuthorInventoryCodecErrorV1 {
  try {
    snapshotLocalSwmInventoryRows(Array.from({ length: MAX_SWM_AUTHOR_INVENTORY_ROWS_V1 + 1 }));
  } catch (error) {
    if (error instanceof SwmAuthorInventoryCodecErrorV1) return error;
    throw error;
  }
  throw new Error('the inventory writer accepted a row set past its limit');
}

describe('signed share inventory limit diagnostics', () => {
  let fixture: ReturnType<typeof createAsyncPromoteWorkerFixture>;
  beforeEach(() => { fixture = createAsyncPromoteWorkerFixture(); });
  afterEach(async () => { await fixture.store.close(); });

  it('records the fatal inventory stage while keeping the original bound obligation', async () => {
    const request = { contextGraphId: 'private-test', assertionName: 'asset', entities: 'all' as const,
      agentAddress: '0x' + '11'.repeat(20),
      recoveryBinding: { version: 1 as const, sealDigest: '0x' + '22'.repeat(32), inventoryRequired: true,
        intent: { version: 1 as const, operationId: 'original-op', timestampMs: 1, confirmationRequired: false,
          accessPolicy: 'ownerOnly' as const, allowedPeers: [] } } };
    const job = await fixture.enqueueAndClaim(request);
    const cause = inventoryLimitError();
    expect(cause.code).toBe('swm-inventory-too-large');
    const result = await runPromoteJob({ job, queue: fixture.queue, workerId: 'worker-test',
      runPromote: async () => { throw cause; }, now: fixture.clock.now,
      heartbeatIntervalMs: 0, log: line => fixture.logs.push(line) });
    expect(result.outcome).toBe('failed_terminal');
    const stored = await fixture.queue.getStatus(job.jobId);
    expect(stored?.request).toEqual(request);
    expect(stored?.result).toBeUndefined();
    const view = promoteJobToView(stored!);
    expect(view).toMatchObject({ state: 'failed',
      lastError: { code: 'fatal', retryable: false, diagnosticCode: 'SWM_INVENTORY_TOO_LARGE' } });
    // The job view keeps its existing keys; the step is named only in the attempt log.
    expect(Object.keys(view.lastError!).sort()).toEqual(['code', 'diagnosticCode', 'message', 'retryable']);
    expect(promoteFailureDiagnostics(fixture.logs)).toMatchObject([{ stage: 'swm-author-inventory',
      errorCode: 'SWM_INVENTORY_TOO_LARGE', classification: 'fatal', retryable: false }]);
    expect(await fixture.queue.clearTerminalJob(job.jobId)).toMatchObject({ outcome: 'rejected' });
    const response = classifySynchronousShareFailure(new DurableShareFailure(cause, { state: 'inspection-required', jobId: job.jobId }),
      { contextGraphId: request.contextGraphId, name: request.assertionName, phase: 'swm-share' });
    expect(response).toMatchObject({ status: 500, body: { retryable: false, code: 'SWM_INVENTORY_TOO_LARGE',
      recoveryJobId: job.jobId, recoveryState: 'inspection-required' } });
    expect(response.body).not.toHaveProperty('publishReady');
    expect(response.body).not.toHaveProperty('stage');
  });

  it('does not attribute a forged name, code or message to the native inventory writer', async () => {
    const job = await fixture.enqueueAndClaim();
    const cause = Object.assign(new Error('[swm-inventory-too-large] row set exceeds the canonical v1 byte limit'),
      { code: 'swm-inventory-too-large', name: 'SwmAuthorInventoryCodecErrorV1' });
    await runPromoteJob({ job, queue: fixture.queue, workerId: 'worker-test', runPromote: async () => { throw cause; },
      now: fixture.clock.now, heartbeatIntervalMs: 0, log: line => fixture.logs.push(line) });
    const stored = await fixture.queue.getStatus(job.jobId);
    expect(stored?.attempt.lastError?.diagnosticCode).toBeUndefined();
    expect(promoteJobToView(stored!).lastError).not.toHaveProperty('stage');
    expect(promoteFailureDiagnostics(fixture.logs)[0]).toMatchObject({ errorCode: 'unknown', stage: 'unknown' });
  });
});
