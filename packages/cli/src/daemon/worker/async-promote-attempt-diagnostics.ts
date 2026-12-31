import type {
  ContextGraphAuthorityFailureSite,
  RegisteredContextGraphAuthorityUnavailableReason,
} from '@origintrail-official/dkg-agent';
import { getPromoteSwmCommit, jobFailureText, storageShortageCode, type PromoteJob } from '@origintrail-official/dkg-publisher';
import { isStoreOperationTimeoutError, isStoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { diagnosticPromoteStage } from '../promote-stage-diagnostics.js';
import {
  safePromoteErrorIdentity,
  safePromoteRetryCauseCode,
  type ClassifiedPromoteError,
} from './async-promote-error-classification.js';
import type { PromoteWorkerSyncLogger } from './async-promote-worker.js';

const SAFE_PROMOTE_AUTHORITY_REASONS = Object.freeze({
  'finalized-name-absence-unaccepted': true,
  'chain-name-binding-unavailable': true,
  'authority-circuit-open': true,
  'local-chain-binding-unavailable': true,
  'local-existence-unavailable': true,
  'chain-access-policy-unavailable': true,
  'chain-access-policy-timeout': true,
  'chain-access-policy-unknown': true,
  'chain-participant-authority-unsupported': true,
  'chain-participant-authority-unavailable': true,
  'chain-participant-authority-invalid': true,
  'rfc64-private-read-roster-unavailable': true,
  'approved-member-metadata-pending': true,
} as const satisfies Record<RegisteredContextGraphAuthorityUnavailableReason
  | 'rfc64-private-read-roster-unavailable' | 'approved-member-metadata-pending', true>);

/**
 * Which check of the recipient stability loop raised an authority failure
 * (GH#3067): the same closed set the agent exports as a type. Free text such as
 * `detail` stays out of the log; it can carry RPC error text.
 */
const SAFE_PROMOTE_AUTHORITY_SITES = Object.freeze({
  'transport-unavailable': true,
  'transport-changed': true,
  'revision-moved': true,
  'recipient-set-changed': true,
} as const satisfies Record<ContextGraphAuthorityFailureSite, true>);

/** A string field of an authority error, only when it is a member of a closed set. */
function safePromoteAuthorityToken(
  cause: unknown,
  field: 'reason' | 'site',
  allowed: object,
): string | undefined {
  if ((typeof cause !== 'object' && typeof cause !== 'function') || cause === null) {
    return undefined;
  }
  try {
    if (Reflect.get(cause, 'code') !== 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE') return undefined;
    const value = Reflect.get(cause, field);
    return typeof value === 'string' && Object.hasOwn(allowed, value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type PromoteStoreFailure =
  | 'queue_wait'
  | 'queue_full'
  | 'store_timeout_not_started'
  | 'store_timeout_indeterminate';

/**
 * A raw store failure behind an attempt (a scheduler rejection or a store
 * deadline) from the storage package's own guards, so the log names it instead of
 * `unknown`. Closed tokens only; the error's message and operation never leave.
 */
function safePromoteStoreFailure(error: unknown): PromoteStoreFailure | undefined {
  try {
    if (isStoreSchedulerBusyError(error)) {
      return error.reason === 'queue_full' ? 'queue_full' : 'queue_wait';
    }
    if (isStoreOperationTimeoutError(error)) {
      return error.outcome === 'not_started' ? 'store_timeout_not_started' : 'store_timeout_indeterminate';
    }
  } catch {
    // A hostile getter never changes the queue bookkeeping.
  }
  return undefined;
}

function safePromoteAuthorityOrigin(cause: unknown): 'agent-gate-revision' | undefined {
  if ((typeof cause !== 'object' && typeof cause !== 'function') || cause === null) {
    return undefined;
  }
  try {
    if (Reflect.get(cause, 'code') !== 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE'
      || Reflect.get(cause, 'reason') !== 'local-existence-unavailable') return undefined;
    const detail = Reflect.get(cause, 'detail');
    return typeof detail === 'string'
      && detail.endsWith(' metadata authority changed while resolving its agent gate')
      ? 'agent-gate-revision'
      : undefined;
  } catch {
    return undefined;
  }
}

/** The two queue markers that wrap a cause under a fixed text; no other cause's identity is read. */
type PromoteWrapperCode = 'PROMOTE_RETRYABLE_FAILURE' | 'PROMOTE_POST_COMMIT_FAILURE';

/** The cause behind a failure whose diagnostic code is one of `codes`. */
function wrappedPromoteCause(
  err: unknown,
  classified: ClassifiedPromoteError,
  ...codes: readonly PromoteWrapperCode[]
): unknown {
  return codes.some((code) => classified.diagnostic?.code === code)
    && (typeof err === 'object' || typeof err === 'function')
    && err !== null
    ? Reflect.get(err, 'cause')
    : undefined;
}

/**
 * Whether this attempt committed to Shared Memory before it failed: `true` when the producer recorded
 * the commit, `null` when it is not known, `false` when nothing reported one. A store failure that
 * reaches the worker as it was thrown is `null`: it can come before, at or after the commit. `null` is
 * falsy like `false`, so a reader that only looks for a commit is unaffected.
 */
function swmCommitObserved(err: unknown, classified: ClassifiedPromoteError): boolean | null {
  const evidence = getPromoteSwmCommit(err);
  if (evidence === 'committed') return true;
  return evidence === 'unproven'
    || classified.diagnostic?.code === 'PROMOTE_POST_COMMIT_FAILURE'
    || safePromoteStoreFailure(err) !== undefined
    ? null : false;
}

/**
 * The closed-set authority reason of a retryable prerequisite failure, for the
 * attempt error the queue keeps, so the job view names what the attempt waited
 * for (for example `approved-member-metadata-pending`, #3421).
 */
export function promoteAttemptAuthorityReason(
  err: unknown,
  classified: ClassifiedPromoteError,
): { authorityReason?: string } {
  try {
    const authorityReason = safePromoteAuthorityToken(
      wrappedPromoteCause(err, classified, 'PROMOTE_RETRYABLE_FAILURE'),
      'reason',
      SAFE_PROMOTE_AUTHORITY_REASONS,
    );
    return authorityReason === undefined ? {} : { authorityReason };
  } catch {
    return {};
  }
}

/**
 * The short reason the queue keeps for a failed attempt (`jobFailureText`). When the reason had to
 * be cut, the full text, reduced the same way, goes to the local log first: no job view shows it.
 */
export function promoteFailureReason(job: PromoteJob, message: string, log: PromoteWorkerSyncLogger): string {
  const { reason, detail } = jobFailureText(message);
  if (reason !== detail) {
    log(`[async-promote-worker] ${JSON.stringify({ event: 'async_promote_failure_detail', schemaVersion: 1,
      jobId: job.jobId, attempt: job.attempt.count, detail })}`);
  }
  return reason;
}

/** A classified diagnostic that names its stage keeps it; otherwise the publisher's typed metadata decides. */
function promoteAttemptStage(classified: ClassifiedPromoteError, error: unknown) {
  const diagnostic = classified.diagnostic;
  return diagnostic !== undefined && 'stage' in diagnostic ? diagnostic.stage : diagnosticPromoteStage(error);
}

/**
 * Emit privacy-bounded evidence before queue.fail() makes a terminal row
 * externally clearable. Diagnostics are best-effort and can never change the
 * promote state transition: the logger is the normalized one, which contains
 * a sink that throws or rejects, and the catch below covers building the
 * diagnostic itself.
 */
export function logPromoteAttemptFailure(input: {
  job: PromoteJob;
  err: unknown;
  message: string;
  classified: ClassifiedPromoteError;
  promoteStarted: boolean;
  log: PromoteWorkerSyncLogger;
}): void {
  try {
    // The queue marker hides arbitrary cause text. A typed authority reason or
    // retry cause code is a closed, privacy-bounded value that identifies which
    // prerequisite kept the attempt from making progress, before or after the commit.
    const cause = wrappedPromoteCause(
      input.err, input.classified, 'PROMOTE_RETRYABLE_FAILURE', 'PROMOTE_POST_COMMIT_FAILURE',
    );
    const authorityReason = safePromoteAuthorityToken(cause, 'reason', SAFE_PROMOTE_AUTHORITY_REASONS);
    const authoritySite = safePromoteAuthorityToken(cause, 'site', SAFE_PROMOTE_AUTHORITY_SITES);
    const storeFailure = safePromoteStoreFailure(input.err) ?? safePromoteStoreFailure(cause);
    const authorityOrigin = safePromoteAuthorityOrigin(cause);
    // A lack of room is named wherever it sits in the chain: a commit tail can wrap another one.
    const causeCode = safePromoteRetryCauseCode(cause) ?? storageShortageCode(input.err);
    input.log(
      `[async-promote-worker] ${JSON.stringify({
        event: 'async_promote_attempt_failed',
        schemaVersion: 1,
        jobId: input.job.jobId,
        attempt: input.job.attempt.count,
        maxAttempts: input.job.attempt.maxRetries,
        promoteStartedMarkerPersisted: input.promoteStarted,
        swmCommitObserved: swmCommitObserved(input.err, input.classified),
        stage: promoteAttemptStage(input.classified, input.err),
        classification: input.classified.classification,
        retryable: input.classified.retryable,
        errorName: input.classified.diagnostic?.name
          ?? safePromoteErrorIdentity(input.err, 'name')
          ?? 'unknown',
        errorCode: input.classified.diagnostic?.code
          ?? safePromoteErrorIdentity(input.err, 'code')
          ?? 'unknown',
        ...(authorityReason === undefined ? {} : { authorityReason }),
        ...(authoritySite === undefined ? {} : { authoritySite }),
        ...(storeFailure === undefined ? {} : { storeFailure }),
        ...(authorityOrigin === undefined ? {} : { authorityOrigin }),
        ...(causeCode === undefined ? {} : { causeCode }),
      })}`,
    );
  } catch {
    // Diagnostics must never prevent fail-closed queue bookkeeping.
  }
}
