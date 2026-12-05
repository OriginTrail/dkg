import { Logger, createOperationContext } from '@origintrail-official/dkg-core';
import { createLiftJobFailureMetadata, type LiftJobFailureMetadata } from './lift-job-failures.js';
import type { LiftJob } from './lift-job.js';
import { jobFailureText } from './job-failure-reason.js';

/** Reduced diagnostic text travels beside persistable metadata; it never enters a job view. */
export interface LiftJobFailureDecision {
  readonly metadata: LiftJobFailureMetadata;
  readonly detail?: string;
}

export function prepareLiftJobFailure(
  params: Parameters<typeof createLiftJobFailureMetadata>[0],
): LiftJobFailureDecision {
  const { reason, detail } = jobFailureText(params.message);
  return {
    metadata: createLiftJobFailureMetadata({ ...params, message: reason }),
    ...(reason === detail ? {} : { detail }),
  };
}

const log = new Logger('AsyncLiftPublisher');

/** Call only after a successful failure commit. Diagnostics cannot fail a committed operation. */
export function logCommittedLiftJobFailure(job: LiftJob, detail?: string): void {
  if (job.status !== 'failed' || detail === undefined) return;
  try {
    log.warn(createOperationContext('publish'), `LiftJob ${job.jobId} failed (${job.failure.code}): ${detail}`);
  } catch { /* The failure is durable; a diagnostic sink cannot change its outcome. */ }
}
