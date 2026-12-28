import { describe, expect, it } from 'vitest';
import {
  CATCHUP_JOB_STATES,
  LEGACY_CATCHUP_JOB_STATES,
  toLegacyCatchupJobState,
} from '../src/catchup-status.js';
import {
  toCatchupStatusResponse,
  type CatchupJob,
} from '../src/daemon/types.js';

describe('catch-up status compatibility', () => {
  it('maps every precise state into the closed legacy wire vocabulary', () => {
    expect(CATCHUP_JOB_STATES.map(toLegacyCatchupJobState)).toEqual([
      'queued',
      'running',
      'done',
      'failed',
      'denied',
      'deferred',
      'unreachable',
      'unreachable',
    ]);
    expect(LEGACY_CATCHUP_JOB_STATES).not.toContain('partial');
  });

  it('projects internal jobs field-by-field without leaking future daemon state', () => {
    const job = {
      jobId: 'partial-job',
      contextGraphId: 'cg-selected',
      includeWorkspace: true,
      status: 'partial',
      queuedAt: 1,
      internalRetryLease: 'must-not-cross-wire-boundary',
    } satisfies CatchupJob & { internalRetryLease: string };

    expect(toCatchupStatusResponse(job)).toEqual({
      jobId: 'partial-job',
      contextGraphId: 'cg-selected',
      includeWorkspace: true,
      includeSharedMemory: true,
      status: 'unreachable',
      jobStatus: 'partial',
      queuedAt: 1,
    });
  });

  it('exposes VM non-applicability without changing the legacy terminal vocabulary', () => {
    const job: CatchupJob = {
      jobId: 'unregistered-swm-job', contextGraphId: 'bare-private-graph',
      includeWorkspace: true, status: 'done', queuedAt: 1,
      durablePlane: 'not-applicable',
    };
    expect(toCatchupStatusResponse(job)).toMatchObject({
      status: 'done', jobStatus: 'done', durablePlane: 'not-applicable',
    });
  });

  it('carries a VM plane left to the catalog in the result, with no new job state', () => {
    // A registered public graph whose VM its RFC-64 catalog owns: the job is
    // done, the VM still applies, and the run says why no peer was asked.
    const job: CatchupJob = {
      jobId: 'catalog-owned-vm-job', contextGraphId: 'registered-public-graph',
      includeWorkspace: true, status: 'done', queuedAt: 1,
      durablePlane: 'required',
      result: {
        connectedPeers: 2, syncCapablePeers: 2, peersTried: 2, peersResponded: 2, peersSucceeded: 2,
        deferredBackpressure: 0, dataSynced: 0, sharedMemorySynced: 0, denied: false, deniedPeers: 0,
        planesNotAttempted: { durable: 'catalog-owned' },
      },
    };
    const wire = toCatchupStatusResponse(job);
    expect(wire).toMatchObject({ status: 'done', jobStatus: 'done', durablePlane: 'required' });
    expect(wire.result?.planesNotAttempted).toEqual({ durable: 'catalog-owned' });
    expect(wire.error).toBeUndefined();
  });
});
