import type { PromoteExecutionAuthority } from './assertion-promote-types.js';
import { PROMOTE_COMMIT_MARKER_FORMAT, PROMOTE_IMMUTABLE_RECOVERY_FORMAT } from './async-promote-format.js';
import type { ShareReconciliationInput, ShareReconciliationResult } from './share-reconciliation.js';
import type { ShareCompletionEvidence } from './share-completion-evidence.js';
import type { PromoteNoEffectProof } from './promote-no-effect-rejection.js';
import type { PromoteRecoveryBinding } from './promote-recovery-binding.js';
import { storageShortageCode, withStorageShortage, type StorageShortageCode } from './storage-shortage.js';
/**
 * Async Promote Queue — public types.
 *
 * Companion to the merged RFC at
 * `docs/specs/SPEC_ASYNC_PROMOTE_QUEUE.md` and the implementation plan at
 * `docs/specs/SPEC_ASYNC_PROMOTE_QUEUE_IMPLEMENTATION_PLAN.md`. This file
 * contains only the public interface + types so callers can depend on it
 * without pulling in the impl (and SPARQL surface area) of the
 * `TripleStoreAsyncPromoteQueue`.
 *
 * The queue mirrors `AsyncLiftPublisher`'s claim/lease/retry model but
 * replaces its on-chain pipeline with a single in-process worker that
 * runs `agent.publisher.assertionPromote`. See the plan §1–2 for the
 * differences from `AsyncLiftPublisher`.
 */

import type { TerminalJobClearOutcome } from './terminal-job-clear.js';

export const PROMOTE_JOB_STATES = [
  'queued',
  'running',
  'failed_retrying',
  'succeeded',
  'failed',
] as const;
export type PromoteJobState = (typeof PROMOTE_JOB_STATES)[number];

/**
 * Version stamp written on every job persisted by this implementation
 * — used by startup recovery to refuse legacy rows. Version 2 is the
 * first format that guarantees a `commitMarker.promoteStarted` flag is
 * written **before** the worker enters `assertionPromote()`, so a
 * `running` row with `promoteStarted === false` can be safely
 * reclaimed.
 *
 * Version 3 adds the persisted `agentAddress` storage lane. Without it,
 * an agent-token enqueue can sign as the token agent while the worker
 * replays promote against the daemon-default WM namespace.
 *
 * Anything missing `formatVersion` (or carrying `formatVersion < 2`)
 * predates the marker contract and MUST be routed to the manual /
 * abandoned recovery path — see Codex PR #665 review id=3302135756
 * for the failure mode (upgraded daemon re-running a partially-promoted
 * legacy job). Bump this constant any time the on-disk job shape or
 * the recovery invariants change.
 */
export const ASYNC_PROMOTE_QUEUE_FORMAT_VERSION = 4;

/**
 * Oldest persisted job format safe for automatic startup reclaim when the
 * worker crashed before `promoteStarted=true`. Version 2 introduced the
 * marker contract; version 3 only adds the optional storage-lane field.
 */
export const ASYNC_PROMOTE_QUEUE_MIN_AUTO_RECOVERABLE_FORMAT_VERSION = PROMOTE_COMMIT_MARKER_FORMAT;

/**
 * Classification of a promote failure, used by the queue's retry policy.
 * Set by the worker when calling `fail()` — the queue itself never inspects
 * the error message.
 *
 * - `transient`  — network blip, daemon overload, retry with backoff.
 * - `cap_exceeded` — 256 KB body cap or 4 MiB gossip cap. The worker may
 *                   shrink the entity batch and retry, OR mark the whole
 *                   job failed if it can't subdivide further.
 * - `fatal`      — validation failure, unknown assertion, etc.; no retry.
 */
export type PromoteFailureClassification = 'transient' | 'cap_exceeded' | 'fatal';

/**
 * An agent that acts on share jobs. It may act on the jobs of its own storage lane
 * (`agentAddress` of the request). The node operator acts without one, on every job.
 */
export interface PromoteJobCaller {
  readonly agentAddress: string;
}

/**
 * A promote request — the payload the queue persists for the worker to
 * replay. Validated at the HTTP layer; the queue stores it verbatim.
 */
interface PromoteRequestScope {
  contextGraphId: string;
  subGraphName?: string;
  assertionName: string;
  /** Worker-facing storage namespace used to locate the WM draft; conflict keys canonicalize separately. */
  agentAddress?: string;
  /** Signing author used by finalize/seal during promote replay. */
  authorAgentAddress?: string;
}

export interface OrdinaryPromoteRequest extends PromoteRequestScope {
  recoveryBinding?: undefined;
  entities: readonly string[] | 'all';
}

/** Internal immutable share-recovery authority; never client supplied. */
export interface BoundPromoteRequest extends PromoteRequestScope {
  recoveryBinding: PromoteRecoveryBinding;
  entities: 'all';
  agentAddress: string;
}

export type PromoteRequest = OrdinaryPromoteRequest | BoundPromoteRequest;
export type BoundPromoteJob = PromoteJob & { request: BoundPromoteRequest; formatVersion: typeof PROMOTE_IMMUTABLE_RECOVERY_FORMAT };

/**
 * Per-attempt lease metadata. Present only when state is `running`.
 * The lease prevents two workers from claiming the same job; the
 * `claimToken` is included in heartbeat / succeed / fail calls so the
 * queue can reject operations from a worker whose lease already expired
 * and was reassigned elsewhere.
 */
export interface PromoteLease {
  workerId: string;
  acquiredAt: number;
  expiresAt: number;
  lastHeartbeatAt: number;
  claimToken: string;
}

export interface PromoteAttemptError {
  message: string;
  retryable: boolean;
  classification: PromoteFailureClassification;
  recordedAt: number;
  /**
   * Producer-owned publisher diagnostic code when the worker recognized one
   * (for example `PROMOTE_POST_COMMIT_FAILURE`). Only the publisher's closed
   * diagnostic set is ever persisted here; arbitrary upstream error codes
   * never reach the queue row. The recovery sweep keys on it.
   */
  diagnosticCode?: string;
  /**
   * The context-graph authority reason behind a retryable prerequisite failure,
   * when the worker recognized one from its closed set (for example
   * `approved-member-metadata-pending`). Never free text.
   */
  authorityReason?: string;
  /**
   * The lack of room behind the failure, when there was one (`StorageShortageCode`). The message stays
   * the fixed one of the diagnostic code, which older rows are recognized by.
   */
  causeCode?: StorageShortageCode;
  /** Producer certificate; only the fenced first failed attempt may retire its owner. */
  noEffectProof?: PromoteNoEffectProof;
}

export interface PromoteAttemptState {
  count: number;
  maxRetries: number;
  nextRetryAt?: number;
  lastError?: PromoteAttemptError;
}

export interface PromoteResult {
  /** Additive versioned observation; not queue replay authority. */
  shareEvidence?: ShareCompletionEvidence;
  promotedCount: number;
  succeededAt: number;
  /** Informational only — populated when the worker observed the gossip payload size. */
  gossipMessageSize?: number;
}

/**
 * Per-job commit marker — written by the worker as it observes progress.
 * `promoteStarted` means the worker has crossed into the promote pipeline,
 * so recovery can no longer prove SWM was untouched. `swmInserted` means
 * the outer promote call returned and the worker observed the local commit.
 * The remaining flags are operator-facing evidence reserved for future
 * phase-level plumbing.
 */
export interface PromoteCommitMarker {
  promoteStarted: boolean;
  swmInserted: boolean;
  wmCleaned: boolean;
  lifecycleStamped: boolean;
  gossiped: boolean;
}

export const PROMOTE_COMMIT_MARKER_STEPS = [
  'promoteStarted',
  'swmInserted',
  'wmCleaned',
  'lifecycleStamped',
  'gossiped',
] as const;
export type PromoteCommitMarkerStep = (typeof PROMOTE_COMMIT_MARKER_STEPS)[number];

export interface PromoteJob {
  jobId: string;
  request: PromoteRequest;
  state: PromoteJobState;
  enqueuedAt: number;
  updatedAt: number;
  lease?: PromoteLease;
  attempt: PromoteAttemptState;
  result?: PromoteResult;
  /** Contiguous initial attempts proven to have failed before promotion started. */
  preparationAttempts?: number;
  commitMarker?: PromoteCommitMarker;
  /**
   * Stable string describing why a job is currently in its state when
   * that explanation isn't captured by other fields. Populated for
   * cancel/recover transitions and partial-promote ambiguity. Cleared
   * on successful re-queue.
   */
  reason?: string;
  /**
   * Persistence-format version stamped at enqueue / recover time. See
   * `ASYNC_PROMOTE_QUEUE_FORMAT_VERSION`. Optional on the type so
   * legacy rows still parse (so recovery can inspect and quarantine
   * them), but always set to `ASYNC_PROMOTE_QUEUE_FORMAT_VERSION` by
   * the current implementation when it writes a fresh job.
   */
  formatVersion?: number;
}

export interface PromoteListFilter {
  state?: readonly PromoteJobState[];
  contextGraphId?: string;
  limit?: number;
}

/** A paged listing request (OT-RFC-73 P8a). Every call that goes through `listPage` is paged; `list` is the complete read. */
export interface PromoteListPageRequest {
  /** The `nextCursor` of the previous page, unchanged; absent for the first page. A malformed one is a `PromoteListRequestError`. */
  cursor?: string;
  /** Rows per page: 100 when absent, at most 1,000. */
  pageSize?: number;
}

/**
 * One page of the keyset listing, oldest `enqueuedAt` first and then `jobId` by code point (not the ready-time order of `list`).
 * `complete` means no row followed this page at the time it was read, never proof that nothing was added since.
 */
export interface PromoteJobPage {
  jobs: PromoteJob[];
  /** Present exactly when `complete` is false. */
  nextCursor?: string;
  complete: boolean;
}

/** The fields that name a share's selector: the uniqueness key a job is stored under. */
export type PromoteSelector = Pick<PromoteRequest, 'contextGraphId' | 'subGraphName' | 'assertionName' | 'agentAddress'>;

/**
 * Result of a startup recovery sweep. See RFC §4.4.
 *
 * - `reclaimed`  — `running` jobs whose lease expired before the worker
 *                  recorded `commitMarker.promoteStarted`. The queue moves
 *                  them back to `queued` for a clean rerun.
 * - `abandoned`  — `running` jobs whose lease expired after
 *                  `commitMarker.promoteStarted` (or after `swmInserted`).
 *                  The queue parks them in `failed` with
 *                  `reason="partial promote ambiguity"` because re-running
 *                  risks duplicate gossip and partial WM state. An operator
 *                  inspects and either cancels or manually `recover()`s
 *                  after verifying SWM.
 */
export interface PromoteRecordInspection {
  subject: string;
  reason: 'conflicting-states' | 'conflicting-payloads' | 'unreadable-payload' | 'subject-mismatch' | 'state-mismatch';
}

export type PromoteInspectionObserver = (record: PromoteRecordInspection,
  source: 'claimNext' | 'recoverOnStartup' | 'recoverPostCommitFailures') => void;

export interface PromoteWorkScheduler {
  onWorkAvailable(): void;
}

export interface PromoteRecoverySummary {
  inspection?: PromoteRecordInspection[];
  reclaimed: number;
  abandoned: number;
}

/**
 * One decision of the post-commit recovery sweep. A `failed` job whose last
 * attempt was a publisher post-commit failure (the exact SWM replace was
 * dispatched, but a later durable step failed) is `requeued` for the
 * publisher's idempotent replay, which validates the committed payload and
 * repairs the durable tail instead of re-promoting. The replay consumes the
 * job's own retry budget; once `attempt.count` reaches `maxRetries` the job
 * is `exhausted`: it stays `failed` with an explanatory `reason` and waits
 * for an explicit operator `recover()`.
 */
export interface PromotePostCommitRecoveryEvent {
  jobId: string;
  action: 'requeued' | 'exhausted';
  /** Attempts consumed so far (the attempt that recorded the failure). */
  attempt: number;
  maxAttempts: number;
  /** Earliest claim time of the replay; present only when `requeued`. */
  nextRetryAt?: number;
}

/** The exact failure transition acknowledged after the queue's write and flush. */
export type PromoteFailureTransition =
  | Readonly<{ state: 'failed_retrying'; jobId: string; attemptCount: number; nextRetryAt: number }>
  | Readonly<{ state: 'failed'; jobId: string; attemptCount: number; retiredNoEffect?: true }>;

export type PromoteStats = Record<PromoteJobState, number>;

export interface AsyncPromoteQueue {
  /**
   * Effective claim lease used by this queue. Worker timing invariants depend
   * on this value, so every implementation must expose the same policy that
   * grants its claims; consumers must never guess a fallback duration.
   */
  readonly effectiveLeaseMs: number;
  // RFC §3.1
  enqueue(request: PromoteRequest, options?: { signal?: AbortSignal }): Promise<string>;
  /** Persist ownership and the inline lease together, before content mutation. */
  enqueueAndClaim?(request: BoundPromoteRequest, workerId: string): Promise<BoundPromoteJob>;
  /** Bind a claimed, unstarted job under the publisher lifecycle fence. Never HTTP supplied. */
  bindRecovery?(jobId: string, claimToken: string, binding: PromoteRecoveryBinding): Promise<BoundPromoteJob>;
  // RFC §3.2
  getStatus(jobId: string): Promise<PromoteJob | null>;
  // RFC §3.3
  list(filter?: PromoteListFilter): Promise<PromoteJob[]>;
  /** One bounded page of the listing (cursor + page size), in the keyset order of `PromoteJobPage`. */
  listPage?(filter?: Omit<PromoteListFilter, 'limit'>, request?: PromoteListPageRequest): Promise<PromoteJobPage>;
  /** Every job stored under the selector's uniqueness key, in any state, in `list` order. */
  listForSelector?(selector: PromoteSelector): Promise<PromoteJob[]>;
  reconcileShare?(input: ShareReconciliationInput): Promise<ShareReconciliationResult>;
  // RFC §3.4
  /** With a `caller`, a job of another agent is answered like a missing one. */
  cancel(jobId: string, caller?: PromoteJobCaller): Promise<void>;
  recover(jobId: string, caller?: PromoteJobCaller): Promise<void>;
  // Worker-side surface — used by the in-process worker loop (PR #3); never
  // exposed via HTTP. Each worker passes its own opaque `workerId` (typically
  // the daemon process id + a slot index).
  /** Ephemeral, process-local execution authority using this queue's lease clock; never HTTP supplied. */
  createExecutionAuthority(jobId: string, claimToken: string, assertRunning: () => void): PromoteExecutionAuthority;
  claimNext(workerId: string, onInspection?: PromoteInspectionObserver): Promise<PromoteJob | null>;
  heartbeat(jobId: string, claimToken: string): Promise<void>;
  recordCommitMarker(jobId: string, claimToken: string, step: PromoteCommitMarkerStep): Promise<void>;
  succeed(jobId: string, claimToken: string, result: PromoteResult): Promise<void>;
  /** Atomically record the SWM marker and success for a started, bound job with producer proof. */
  succeedWithShareEvidence?(jobId: string, claimToken: string, result: PromoteResult & { shareEvidence: ShareCompletionEvidence }): Promise<void>;
  fail(jobId: string, claimToken: string, error: PromoteAttemptError): Promise<PromoteFailureTransition>;
  // Startup / lifecycle.
  recoverOnStartup(onInspection?: PromoteInspectionObserver): Promise<PromoteRecoverySummary>;
  /**
   * Requeue terminal post-commit failures for the publisher's idempotent
   * replay, bounded by each job's retry budget with the queue backoff. The
   * worker runs it after `recoverOnStartup()` and then periodically; rows an
   * operator must inspect (partial-promote ambiguity, legacy formats, missing
   * storage lanes, cancellations) are never touched.
   */
  recoverPostCommitFailures(onInspection?: PromoteInspectionObserver): Promise<PromotePostCommitRecoveryEvent[]>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  getStats(): Promise<PromoteStats>;
  /**
   * Optional in-process scheduling capability. This is exclusive ownership,
   * not pub/sub: attaching a new scheduler atomically supersedes the old one,
   * and a stale detach cannot remove the current owner. Durable queue state
   * remains authoritative; the owner must retain periodic polling for
   * cross-process writes and retry deadlines.
   */
  readonly workScheduling?: {
    attachScheduler(scheduler: PromoteWorkScheduler): () => void;
  };
}

/** Required on agent-owned queues that expose the reconciliation read API. */
export interface PromoteShareReconciler {
  reconcileShare(input: ShareReconciliationInput): Promise<ShareReconciliationResult>;
}

/**
 * #1837 — atomic by-exact-jobId terminal cleanup for the SWM share (promote) queue.
 * Segregated off the base contract (mirrors the publisher-side VmPublishTerminalJobClearer);
 * a mutation/admin capability. Clears the exact job ONLY when in a native terminal state
 * ({succeeded, failed}, no carve-out — nothing background re-drives a terminal promote row),
 * rejects otherwise without mutation, idempotent for an absent job, never broadens to other
 * jobs. Reuses the shared TerminalJobClearOutcome for symmetry with the lift clearer.
 */
export interface PromoteTerminalJobClearer {
  clearTerminalJob(jobId: string, caller?: PromoteJobCaller): Promise<TerminalJobClearOutcome>;
}

export interface AsyncPromoteQueueConfig {
  /** Queue admission budget, including mutex wait. Defaults to 10 seconds. */
  admissionTimeoutMs?: number;
  /** Defaults to `urn:dkg:promote-queue:control-plane` per RFC §4.1. */
  graphUri?: string;
  /** Defaults to 5 — promote retries are cheap. RFC §4.2. */
  maxRetries?: number;
  /** Defaults to 15 minutes — longer than bounded managed-store recovery. */
  leaseMs?: number;
  /** Defaults to `Date.now()`. Tests inject deterministic time. */
  now?: () => number;
  /** Defaults to `crypto.randomUUID()`. Tests inject deterministic ids. */
  idGenerator?: () => string;
  /** Defaults to `crypto.randomUUID()`. Must be fresh for every lease claim. */
  claimTokenGenerator?: () => string;
  /**
   * Backoff curve for `failed_retrying` jobs. Receives the next attempt
   * count (1-indexed — first retry is attempt 1) and returns ms-from-now.
   * Default: `min(60_000 * 2^(attempt-1), 15 * 60_000)`, varied by up to +-20 %
   * so jobs that failed together do not return together (GH#3067). A curve the
   * caller supplies is used as given.
   */
  backoff?: (attemptCount: number) => number;
  /** Random source of the default backoff's jitter, in [0, 1). Defaults to `Math.random`. */
  rand?: () => number;
  /** Payloads read per hold of the queue's mutex by a complete listing (`list`); defaults to 1,000 (the paged maximum). */
  listPageSize?: number;
  /** Keys read per hold, and per ordered scan, by a complete listing; defaults to 10,000, at most 100,000. */
  listKeyPageSize?: number;
  /** A complete listing of more rows than this logs a warning that points at cursor paging; defaults to 5,000. */
  listWarnRows?: number;
}

/**
 * Thrown when an operation fails because the queue's per-assertion
 * uniqueness key `(contextGraphId, subGraphName, assertionName)` is
 * already held by another active job. Carries the existing jobId so the
 * HTTP layer can return a 409 with the duplicate id.
 */
export class PromoteJobConflictError extends Error {
  override readonly name = 'PromoteJobConflictError';
  constructor(
    readonly existingJobId: string,
    readonly key: { contextGraphId: string; subGraphName?: string; assertionName: string; agentAddress?: string },
    readonly observedAdmission = false,
  ) {
    const lane = key.agentAddress ? `, agentAddress=${key.agentAddress}` : '';
    super(
      observedAdmission ? `Previously observed share admission: ${existingJobId}; inspect job status for its current state`
      : `Promote job already active for (${key.contextGraphId}, ${key.subGraphName ?? '<no-sub>'}, ${key.assertionName}${lane}): ${existingJobId}`,
    );
  }
}

/** Cancellation conflicts with a queue-owned lifecycle obligation or active lease. */
export class PromoteJobCancellationConflictError extends Error {
  override readonly name = 'PromoteJobCancellationConflictError';
  constructor(readonly jobId: string, reason: string) {
    super(`Cannot cancel job ${jobId}: ${reason}`);
  }
}

/**
 * Thrown when a worker calls heartbeat / succeed / fail / recordCommitMarker
 * with a `claimToken` that no longer matches the job's current lease.
 * Workers should drop the in-flight job and let the next `claimNext` pick
 * up wherever recovery left it.
 */
export class PromoteJobLeaseError extends Error {
  override readonly name = 'PromoteJobLeaseError';
  constructor(
    readonly jobId: string,
    reason: string,
  ) {
    super(`Stale promote lease for ${jobId}: ${reason}`);
  }
}

/** Atomic admission may have committed; callers must observe this owner before retrying. */
export class PromoteAdmissionUncertainError extends Error {
  override readonly name = 'PromoteAdmissionUncertainError';
  constructor(readonly jobId: string, cause: unknown) {
    super(withStorageShortage('Durable share admission could not be confirmed', storageShortageCode(cause)), { cause });
  }
}
