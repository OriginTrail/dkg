import { hasPromoteCommitMarkerFormat, usesLegacyPromoteStorageLane } from './async-promote-format.js';
import { recordUnstartedPromoteAttempt, canRetireBoundRejection, PROMOTE_NO_EFFECT_REJECTION_CODE } from './promote-no-effect-rejection.js';
import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import { isBoundPromoteJob } from './bound-promote-job.js';
import {
  type PromoteAttemptError,
  type PromoteAttemptState,
  type PromoteJob,
  type PromoteFailureTransition,
  type PromoteRecoverySummary,
} from './async-promote-queue-types.js';
import { isPromotePostCommitAttemptError } from './async-promote-queue-utils.js';
import { PROMOTE_RETRYABLE_FAILURE_CODE } from './promote-replay-safety.js';
import { jobFailureReason } from './job-failure-reason.js';
import { WORKSPACE_RECIPIENT_KEY_MISSING_CODE } from './workspace-recipient-key-errors.js';

/**
 * Counts one expired-lease transition as soon as its write has committed, so a
 * later job's failing read or write in the same sweep cannot drop it.
 */
export function countLeaseRecovery(summary: PromoteRecoverySummary, outcome: 'reclaimed' | 'abandoned'): void {
  summary[outcome] += 1;
  asyncAdmissionUsage.recordShareLeaseRecovery({ reclaimed: 0, abandoned: 0, [outcome]: 1 });
}

/**
 * How long after it was enqueued a job keeps retrying a typed prerequisite
 * failure (`PROMOTE_RETRYABLE_FAILURE`) once its attempt budget is spent.
 */
export const PROMOTE_PREREQUISITE_RETRY_WINDOW_MS = 60 * 60_000;

/**
 * The attempt state of the retry a retryable failure earns, or undefined when
 * the job has none left.
 *
 * Attempts are counted against the job's budget. One kind of failure also has
 * a time budget: a typed prerequisite failure is raised before the promote
 * writes anything and names a condition that ends on its own (a retirement's
 * fence, an authority read that was not answered). A job that met one on each
 * of its attempts would otherwise end `failed` and wait for an explicit
 * `recover`, which a consumer that clears failed jobs never issues (GH#3052).
 * Inside the window such a job is granted one more attempt at a time, on the
 * same backoff curve. The row's budget is left as it was, so an attempt count
 * above it shows that the job is being kept by the window, and an operator
 * `recover` starts from the original budget.
 *
 * A bound share is otherwise retried without a limit. A member's missing key is
 * the exception: it may exist nowhere, so its attempts count for every job.
 */
export function promoteRetryAttempt(
  job: PromoteJob,
  error: PromoteAttemptError,
  attemptCount: number,
  now: number,
  backoff: (attemptCount: number) => number,
): (PromoteAttemptState & { nextRetryAt: number }) | undefined {
  const withinWindow = error.diagnosticCode === PROMOTE_RETRYABLE_FAILURE_CODE
    && now - job.enqueuedAt < PROMOTE_PREREQUISITE_RETRY_WINDOW_MS;
  const unlimited = isBoundPromoteJob(job) && error.diagnosticCode !== WORKSPACE_RECIPIENT_KEY_MISSING_CODE;
  if (attemptCount >= job.attempt.maxRetries && !withinWindow && !unlimited) return undefined;
  return {
    count: attemptCount,
    maxRetries: job.attempt.maxRetries,
    nextRetryAt: now + backoff(attemptCount),
    lastError: error,
  };
}

export function isAutomaticallyRecoverablePostCommitFailure(job: PromoteJob): boolean {
  return job.state === 'failed'
    && job.reason === undefined
    && job.commitMarker?.swmInserted !== true
    && hasPromoteCommitMarkerFormat(job.formatVersion)
    && !missingStorageLaneForAuthorOnlyJob(job)
    && !requiresManualInspection(job)
    && isPromotePostCommitAttemptError(job.attempt.lastError);
}

export function missingStorageLaneForAuthorOnlyJob(job: PromoteJob): boolean {
  return usesLegacyPromoteStorageLane(job.formatVersion)
    && job.request.agentAddress === undefined
    && job.request.authorAgentAddress !== undefined;
}

export function requiresManualInspection(job: PromoteJob): boolean {
  const reason = (job.reason ?? '').toLowerCase();
  const lastError = (job.attempt.lastError?.message ?? '').toLowerCase();
  return reason.includes('partial promote ambiguity')
    || lastError.includes('partial promote ambiguity')
    || reason.includes('legacy promote job')
    || lastError.includes('legacy promote job')
    || reason.includes('missing storage lane')
    || lastError.includes('cannot prove the wm storage lane');
}

/** Build the failure once under the queue lock; acknowledge only after persistence. */
export function promoteFailureTransition(
  job: PromoteJob,
  error: PromoteAttemptError,
  now: number,
  backoff: (attemptCount: number) => number,
): { job: PromoteJob; transition: PromoteFailureTransition } {
  job = recordUnstartedPromoteAttempt(job);
  // The stored attempt error and the job view carry a short reason; the worker logs the full text.
  error = { ...error, message: jobFailureReason(error.message) };
  const attemptCount = Math.max(1, job.attempt.count);
  const swmInserted = job.commitMarker?.swmInserted === true;
  const bound = isBoundPromoteJob(job);
  const retiredNoEffect = error.diagnosticCode === PROMOTE_NO_EFFECT_REJECTION_CODE
    && error.classification === 'cap_exceeded' && !error.retryable && canRetireBoundRejection(job, error.noEffectProof);
  if (error.noEffectProof && !retiredNoEffect) {
    error = {classification: error.classification, retryable: error.retryable,
      message: error.message, recordedAt: error.recordedAt};
  }
  if (bound && isPromotePostCommitAttemptError(error)) error = { ...error, retryable: true };
  const retryAttempt = error.retryable && (!swmInserted || bound)
    ? promoteRetryAttempt(job, error, attemptCount, now, backoff)
    : undefined;
  if (retryAttempt) {
    return {
      job: { ...job, state: 'failed_retrying', updatedAt: now, lease: undefined, attempt: retryAttempt },
      transition: { state: 'failed_retrying', jobId: job.jobId, attemptCount, nextRetryAt: retryAttempt.nextRetryAt },
    };
  }
  // The last attempt without the key is final, as one is that has nothing left to look for.
  if (error.retryable && error.diagnosticCode === WORKSPACE_RECIPIENT_KEY_MISSING_CODE) {
    error = { ...error, classification: 'fatal', retryable: false };
  }
  return {
    job: {
      ...job, state: 'failed', updatedAt: now, lease: undefined,
      attempt: { count: attemptCount, maxRetries: job.attempt.maxRetries, lastError: error },
      reason: swmInserted
        ? 'partial promote ambiguity: failed after SWM insert; needs operator inspection'
        : job.reason,
    },
    transition: { state: 'failed', jobId: job.jobId, attemptCount, ...(retiredNoEffect ? {retiredNoEffect: true} : {}) },
  };
}
