import { PromoteJobLeaseError, type PromoteJob } from './async-promote-queue-types.js';
import type { PromoteExecutionAuthority } from './assertion-promote-types.js';
import { withKeyedLocks } from './keyed-lock.js';

// The daemon is the sole queue executor. Reconstructed queue instances share this
// fence; a replacement may claim/heartbeat while old domain work finishes, but
// cannot execute concurrently. Process exit drops both work and this fence.
// This is not a distributed lock for multiple daemons sharing a queue namespace.
const activeSections = new Map<string, Promise<void>>();

/** The queue supplies its lease policy; the execution fence never holds its mutation mutex. */
export function createPromoteExecutionAuthority(
  jobId: string, assertCurrent: () => Promise<void>,
): PromoteExecutionAuthority {
  return { assertCurrent, run: mutation => withKeyedLocks(activeSections, [jobId], async () => {
    await assertCurrent();
    return mutation();
  }) };
}

/** Heartbeats, queue mutations and execution must all validate against the queue clock. */
export function assertPromoteLeaseHeld(job: PromoteJob, claimToken: string, now: () => number): void {
  if (job.state !== 'running') {
    throw new PromoteJobLeaseError(job.jobId, `job is in state '${job.state}', not 'running'`);
  }
  if (!job.lease) {
    throw new PromoteJobLeaseError(job.jobId, 'no lease present');
  }
  if (job.lease.claimToken !== claimToken) {
    throw new PromoteJobLeaseError(job.jobId, 'claim token does not match active lease');
  }
  if (job.lease.expiresAt <= now()) {
    throw new PromoteJobLeaseError(job.jobId, 'lease expired');
  }
}
