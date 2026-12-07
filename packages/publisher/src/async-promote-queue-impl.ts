import { retireFailedPromote, type PromoteRetirementApproval } from './promote-job-retirement.js';
import type { PromoteLockOperation } from './promote-lock-timing.js';
import { bindUnstartedPromoteJob } from './bind-promote-recovery.js';
import type { PromoteRecoveryBinding } from './promote-recovery-binding.js';
import { reconcileRetainedShare, type ShareReconciliationInput } from './share-reconciliation.js';
import { readShareCompletionEvidence, type ShareCompletionEvidence } from './share-completion-evidence.js';
import { promoteSuccessTransition } from './async-promote-success.js';
import { persistPromoteJobWithEvidence, type PromoteJobWriteDurability, type PromotePersistenceResult } from './promote-admission-persistence.js';
import { PromoteAdmissionCoordinator, PromoteAdmissionError, type PromoteAdmissionAttempt } from './promote-admission.js';
import { recordUnstartedPromoteAttempt, isRetiredBoundRejection } from './promote-no-effect-rejection.js';
import { FIND_ACTIVE_CONFLICT_SOURCE, createPromoteOwnershipReader, hasUnfinishedBoundObligation, readPromoteOwnershipCandidates, promoteOwnershipLookup, storedPromoteLaneScope, type PromoteConflictLookup } from './async-promote-ownership.js';
import { withPromoteControlLock } from './promote-control-lock.js';
import { countPromoteJobsByState, listAllPromoteJobs, listPromoteJobsForSelector, listPromoteJobsPage, promoteListingTuning } from './promote-job-listing.js';
import type { PromoteListingHost } from './promote-job-page.js';
import { sweepPostCommitFailures } from './promote-post-commit-sweep.js';
import { isBoundPromoteJob, snapshotPromoteRequest, claimPromoteJob } from './bound-promote-job.js';
import { DEFAULT_PROMOTE_RETRY_TUNING } from './promote-retry-policy.js';
import { countLeaseRecovery, isAutomaticallyRecoverablePostCommitFailure, missingStorageLaneForAuthorOnlyJob, promoteFailureTransition, requiresManualInspection } from './async-promote-recovery-policy.js';
/** RDF queue: immutable bound replay or conservative legacy recovery; one owner per assertion. */

import { controlStoreOptions, deleteByPatternWithoutCount, withoutDefaultStoreWorkPriority, withoutShareStoreHold, type TripleStore } from '@origintrail-official/dkg-storage';
import { withoutAsyncAdmissionDiagnosticContext } from '@origintrail-official/dkg-core';
import { type TerminalJobClearOutcome } from './terminal-job-clear.js';
import { isSafeJobId } from './job-id.js';
import {
  ASYNC_PROMOTE_QUEUE_FORMAT_VERSION,
  ASYNC_PROMOTE_QUEUE_MIN_AUTO_RECOVERABLE_FORMAT_VERSION,
  PromoteJobConflictError, PromoteJobCancellationConflictError,
  PromoteAdmissionUncertainError,
  type BoundPromoteRequest, type BoundPromoteJob,
  PromoteJobLeaseError,
  PROMOTE_JOB_STATES,
  type AsyncPromoteQueue,
  type AsyncPromoteQueueConfig,
  type PromoteTerminalJobClearer,
  type PromoteAttemptError,
  type PromoteFailureTransition,
  type PromoteCommitMarker,
  type PromoteCommitMarkerStep,
  type PromoteJob,
  type PromoteJobPage,
  type PromoteJobState,
  type PromoteListFilter,
  type PromoteListPageRequest,
  type PromotePostCommitRecoveryEvent,
  type PromoteRecoverySummary,
  type PromoteRequest,
  type PromoteResult,
  type PromoteSelector,
  type PromoteStats,
} from './async-promote-queue-types.js';
import {
  ACTIVE_PROMOTE_STATES,
  DEFAULT_PROMOTE_CONTROL_GRAPH_URI,
  PROMOTE_CONTEXT_GRAPH_ID,
  PROMOTE_PAYLOAD,
  PROMOTE_STATE,
  classifyJobPayload,
  comparePromoteJobs,
  createDefaultPromoteBackoff,
  expectBindings,
  isTerminalPromoteJobState,
  jobSubject,
  literal,
  normalizePromoteAgentLane,
  parseJobPayload,
  promoteLaneConflictScope,
  promoteLaneScopesConflict,
  uniquenessKey,
  type PromoteUniquenessInput,
} from './async-promote-queue-utils.js';

type ActivationConflict = { kind: 'pending'; error: PromoteAdmissionError }
  | { kind: 'durable'; job: PromoteJob; error: PromoteJobConflictError };

/**
 * Whether a commit marker write waits for disk. Lease recovery reads an unbound job's markers to decide
 * whether its promote may have started, so they must be on disk before the worker goes on. A bound job
 * is reclaimed and its admitted operation replayed whatever its markers say (`reconcileExpiredRunning`),
 * and its success write waits for a flush: `succeedWithShareEvidence` sets `swmInserted` in that write and
 * requires `promoteStarted` in the stored job, and `succeed` requires `swmInserted`. Its markers reach
 * disk with that write, so a durable share waits for two whole-snapshot writes of an embedded store: at
 * admission and at success.
 */
function commitMarkerDurability(job: PromoteJob): PromoteJobWriteDurability {
  return isBoundPromoteJob(job) ? 'next-flush' : 'flush';
}

export class TripleStoreAsyncPromoteQueue implements AsyncPromoteQueue, PromoteTerminalJobClearer {
  // A managed-store recovery can legitimately reject every heartbeat and
  // bookkeeping write for several minutes. Keep the lease longer than the
  // worker's bounded bookkeeping-retry window so an in-process worker is not
  // misclassified as a crashed partial promote while it is still trying to
  // persist the outcome.
  private static readonly DEFAULT_LEASE_MS = 15 * 60 * 1000;

  private readonly graphUri: string;
  private readonly maxRetries: number;
  readonly effectiveLeaseMs: number;
  private readonly now: () => number;
  private readonly idGenerator: () => string;
  private readonly claimTokenGenerator: () => string;
  private readonly backoff: (attemptCount: number) => number;
  private workScheduler?: { onWorkAvailable(): void };
  private paused = false;
  private nextIdleClaimAt = 0;
  private graphEnsured = false;
  private readonly admissions: PromoteAdmissionCoordinator;
  private readonly admissionTimeoutMs: number;
  private readonly listing: PromoteListingHost;

  /** Compose lifecycle ownership independently of constructing a polling queue. */
  static ownershipReader(store: TripleStore, config: Pick<AsyncPromoteQueueConfig, 'graphUri'> = {}) {
    return createPromoteOwnershipReader(store, config.graphUri);
  }

  constructor(
    private readonly store: TripleStore,
    config: AsyncPromoteQueueConfig = {},
  ) {
    this.graphUri = config.graphUri ?? DEFAULT_PROMOTE_CONTROL_GRAPH_URI;
    this.admissions = PromoteAdmissionCoordinator.for(store, this.graphUri);
    this.admissionTimeoutMs = config.admissionTimeoutMs ?? 10_000;
    if (!Number.isFinite(this.admissionTimeoutMs) || this.admissionTimeoutMs <= 0) {
      throw new Error('admissionTimeoutMs must be positive and finite');
    }
    this.maxRetries = config.maxRetries ?? DEFAULT_PROMOTE_RETRY_TUNING.maxRetries;
    this.effectiveLeaseMs = config.leaseMs ?? TripleStoreAsyncPromoteQueue.DEFAULT_LEASE_MS;
    this.now = config.now ?? (() => Date.now());
    this.idGenerator = config.idGenerator ?? (() => crypto.randomUUID());
    this.claimTokenGenerator = config.claimTokenGenerator ?? (() => crypto.randomUUID());
    this.backoff = config.backoff ?? createDefaultPromoteBackoff(config.rand);
    this.listing = { store, graphUri: this.graphUri, now: this.now, ...promoteListingTuning(config), observe: job => this.admissions.observe(job),
      locked: (operation, run) => this.withMutationLock(operation, async () => { await this.ensureGraph(); return run(); }) };
  }

  // Public surface — RFC §3.1–3.4

  async enqueue(request: PromoteRequest, options?: { signal?: AbortSignal }): Promise<string> {
    this.validateRequest(request);
    const requestSnapshot = this.snapshotRequest(request);
    return this.admissions.run(requestSnapshot, admission => this.withMutationLock('enqueue', async () => {
      admission.enter('graph');
      await this.ensureGraph();
      admission.enter('conflict');
      await this.assertNoActiveConflict(this.conflictLookupForRequest(requestSnapshot), undefined, admission);

      const now = this.now();
      const jobId = this.idGenerator();
      this.validateJobId(jobId);
      const job: PromoteJob = {
        jobId,
        request: requestSnapshot,
        state: 'queued',
        enqueuedAt: now,
        updatedAt: now,
        attempt: { count: 0, maxRetries: this.maxRetries },
        formatVersion: ASYNC_PROMOTE_QUEUE_FORMAT_VERSION,
      };
      admission.beginPersistence(jobId);
      const persistence = await this.writeJobWithEvidence(job);
      if (!persistence.ok) throw new PromoteAdmissionError(persistence.admissionOutcome === 'indeterminate'
        ? { phase: 'persist', admissionOutcome: 'indeterminate', jobId }
        : { phase: 'persist', admissionOutcome: 'not_admitted' }, persistence.cause);
      this.notifyWorkAvailable();
      return jobId;
    }), this.admissionTimeoutMs, undefined, options?.signal);
  }

  async enqueueAndClaim(request: BoundPromoteRequest, workerId: string): Promise<BoundPromoteJob> {
    this.validateRequest(request);
    if (!workerId) throw new Error('workerId is required');
    const requestSnapshot = this.snapshotRequest(request);
    return this.withMutationLock('enqueueAndClaim', async () => {
      await this.ensureGraph();
      await this.assertNoActiveConflict(this.conflictLookupForRequest(requestSnapshot));
      const now = this.now(), jobId = this.idGenerator();
      this.validateJobId(jobId);
      const job = claimPromoteJob({ jobId, request: requestSnapshot, state: 'queued',
        enqueuedAt: now, updatedAt: now, attempt: { count: 0, maxRetries: this.maxRetries },
        formatVersion: ASYNC_PROMOTE_QUEUE_FORMAT_VERSION,
      }, workerId, now, this.effectiveLeaseMs, this.claimTokenGenerator());
      if (!isBoundPromoteJob(job)) throw new Error('Inline admission requires an immutable recovery binding');
      try { await this.writeJob(job); } catch (cause) {
        // An acknowledgement can be lost after the atomic write. Do not start
        // content mutation; retain the handle for observation and lease recovery.
        throw new PromoteAdmissionUncertainError(jobId, cause);
      }
      return job;
    });
  }

  async bindRecovery(jobId: string, claimToken: string, binding: PromoteRecoveryBinding): Promise<BoundPromoteJob> {
    return this.withMutationLock('bindRecovery', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      this.assertLeaseHeld(job, claimToken);
      const bound = bindUnstartedPromoteJob(job, binding, this.now());
      try { await this.writeJob(bound); }
      catch (cause) { throw new PromoteAdmissionUncertainError(jobId, cause); }
      return bound;
    });
  }

  async getStatus(jobId: string): Promise<PromoteJob | null> {
    return this.withMutationLock('getStatus', async () => {
      await this.ensureGraph();
      return this.readJob(jobId);
    });
  }

  /** The complete listing: keys in large pages, then payloads in batches, one hold of the mutex per key read and per batch (not a snapshot). */
  async list(filter: PromoteListFilter = {}): Promise<PromoteJob[]> {
    return listAllPromoteJobs(this.listing, filter);
  }

  async listPage(filter: Omit<PromoteListFilter, 'limit'> = {}, request: PromoteListPageRequest = {}): Promise<PromoteJobPage> {
    return listPromoteJobsPage(this.listing, filter, request);
  }

  async listForSelector(selector: PromoteSelector): Promise<PromoteJob[]> {
    return listPromoteJobsForSelector(this.listing, selector);
  }

  async reconcileShare(input: ShareReconciliationInput) {
    return reconcileRetainedShare(this.store, input, this.graphUri, read => this.withMutationLock('reconcileShare', read));
  }

  private async listUnlocked(
    filter: PromoteListFilter,
    source: string,
  ): Promise<PromoteJob[]> {
    const filters: string[] = [];
    if (filter.state && filter.state.length > 0) {
      const literals = [...new Set(filter.state)].map((s) => literal(s)).join(' ');
      filters.push(`VALUES ?state { ${literals} }`);
    }
    if (filter.contextGraphId) {
      filters.push(`?job <${PROMOTE_CONTEXT_GRAPH_ID}> ${literal(filter.contextGraphId)} .`);
    }
    const result = await this.store.query(
      `SELECT ?payload WHERE { GRAPH <${this.graphUri}> { ?job <${PROMOTE_STATE}> ?state ; <${PROMOTE_PAYLOAD}> ?payload . ${filters.join(' ')} } }`,
      controlStoreOptions('share', source),
    );
    const sorted = expectBindings(result)
      .map((row) => parseJobPayload(row['payload']))
      .filter((job): job is PromoteJob => job !== null)
      .sort(comparePromoteJobs);
    for (const job of sorted) this.admissions.observe(job);
    return filter.limit && filter.limit > 0 ? sorted.slice(0, Math.floor(filter.limit)) : sorted;
  }

  async retireFailedJob(jobId: string, approval?: PromoteRetirementApproval) {
    return this.withMutationLock('retirement', async () => {
      if (this.admissions.hasPendingJob(jobId)) return { outcome: 'ineligible' as const };
      try {
        return await retireFailedPromote(this.store, this.graphUri, jobId, this.now, approval);
      } finally {
        if (approval) this.admissions.invalidate(jobId);
      }
    });
  }

  async cancel(jobId: string): Promise<void> {
    await this.withMutationLock('cancel', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      if (hasUnfinishedBoundObligation(job)) throw new PromoteJobCancellationConflictError(jobId, 'an unfinished durable share obligation must retain its recovery owner');
      if (job.state !== 'queued') {
        throw new PromoteJobCancellationConflictError(
          jobId, `state '${job.state}'; only ordinary queued jobs can be cancelled`,
        );
      }
      const cancelled: PromoteJob = {
        ...job,
        state: 'failed',
        reason: 'cancelled',
        updatedAt: this.now(),
        lease: undefined,
        attempt: { ...job.attempt, nextRetryAt: undefined },
      };
      await this.writeJob(cancelled);
    });
  }

  async recover(jobId: string): Promise<void> {
    await this.withMutationLock('recover', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      if (job.state !== 'failed') {
        throw new Error(
          `Cannot recover job in state '${job.state}'. Only 'failed' jobs can be recovered.`,
        );
      }
      if (isRetiredBoundRejection(job)) throw new Error('Cannot recover a retired no-effect rejection; clear it and share a corrected asset');
      const now = this.now();
      if (await this.abandonIfMissingStorageLane(job, now)) {
        throw new Error(`Cannot recover job ${jobId}: ${this.missingStorageLaneReason()}`);
      }
      if (requiresManualInspection(job)) {
        throw new Error(
          `Cannot recover job ${jobId}: ${job.reason ?? job.attempt.lastError?.message ?? 'manual inspection required'}`,
        );
      }
      await this.assertNoActiveConflict(this.conflictLookupForStoredJob(job), job.jobId);
      const recovered: PromoteJob = {
        jobId: job.jobId,
        request: this.snapshotRequest(job.request),
        state: 'queued',
        enqueuedAt: job.enqueuedAt,
        updatedAt: now,
        attempt: { count: 0, maxRetries: job.attempt.maxRetries },
        // Explicit operator recovery is the right place to upgrade a
        // legacy row to the current persistence format: the operator
        // has already inspected the job and decided it's safe to
        // requeue, so subsequent failures will be reclaimable per the
        // current invariants.
        formatVersion: ASYNC_PROMOTE_QUEUE_FORMAT_VERSION,
      };
      await this.writeJob(recovered);
    });
    this.notifyWorkAvailable();
  }

  // ===========================================================================
  // Worker-side surface
  // ===========================================================================

  async claimNext(workerId: string): Promise<PromoteJob | null> {
    const { claims, failure } = await this.claimAvailable([workerId]);
    if (failure) throw failure.cause;
    return claims[0] ?? null;
  }

  async claimAvailable(workerIds: readonly string[]): Promise<{
    claims: PromoteJob[];
    failure?: { cause: unknown };
  }> {
    if (workerIds.some(id => !id || typeof id !== 'string')) throw new Error('workerId is required');
    const workers = [...workerIds];
    if (new Set(workers).size !== workers.length) throw new Error('worker IDs must be distinct');
    const claims: PromoteJob[] = [];
    if (workers.length === 0) return { claims };
    return this.withMutationLock('claimNext', async () => {
      await this.ensureGraph();
      if (this.paused) return { claims };

      const now = this.now();
      if (this.workScheduler && now < this.nextIdleClaimAt) return { claims };
      await this.reconcileExpiredRunning(now);
      const jobs = await this.listUnlocked(
        { state: [...ACTIVE_PROMOTE_STATES] },
        'publisher.asyncPromote.claimNext.candidates',
      );
      const candidates = jobs.filter((j) => {
        if ((j.formatVersion ?? 0) > ASYNC_PROMOTE_QUEUE_FORMAT_VERSION) return false;
        if (j.state === 'queued') return true;
        if (j.state === 'failed_retrying' && (j.attempt.nextRetryAt ?? 0) <= now) return true;
        return false;
      });
      const claimableCandidates: PromoteJob[] = [];
      for (const candidate of candidates) {
        if (await this.abandonIfMissingStorageLane(candidate, now)) continue;
        claimableCandidates.push(candidate);
      }

      // The candidates read is already an active-jobs snapshot under the queue's
      // mutation lock. Derive running lanes from it instead of issuing a
      // second full control-graph query on every worker poll.
      const running = jobs.filter((job) => job.state === 'running');
      const eligible = claimableCandidates.filter((candidate) =>
        !running.some((active) => active.jobId !== candidate.jobId && this.jobsShareClaimLane(active, candidate)),
      );
      if (eligible.length === 0) {
        // A hint only: bounded polling discovers out-of-process writes, while
        // local writes clear it. Never sleep past a known retry or lease expiry.
        this.nextIdleClaimAt = jobs.reduce((deadline, job) => {
          for (const at of [job.attempt.nextRetryAt, job.lease?.expiresAt]) {
            if (at !== undefined && at > now) deadline = Math.min(deadline, at);
          }
          return deadline;
        }, now + 1_000);
        return { claims };
      }

      // listUnlocked sorted once; filtering preserves the claim order.
      let failure: { cause: unknown } | undefined;
      const durability = workers.length > 1 ? 'next-flush' : 'flush';
      for (const next of eligible) {
        if (claims.length === workers.length) break;
        if (claims.some(active => this.jobsShareClaimLane(active, next))) continue;
        try {
          const claimed = claimPromoteJob(next, workers[claims.length]!, this.now(), this.effectiveLeaseMs, this.claimTokenGenerator());
          await this.writeJob(claimed, durability);
          claims.push(claimed);
        } catch (cause) {
          failure = { cause };
          break;
        }
      }
      if (durability === 'next-flush' && claims.length > 0) {
        // One snapshot covers all proved claims. A failed flush leaves all leases to normal queue recovery.
        try { await this.store.flush?.(); }
        catch (cause) { return { claims: [], failure: { cause } }; }
      }
      return failure ? { claims, failure } : { claims };
    });
  }

  async heartbeat(jobId: string, claimToken: string): Promise<void> {
    await this.withMutationLock('heartbeat', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      this.assertLeaseHeld(job, claimToken);
      const now = this.now();
      const refreshed: PromoteJob = {
        ...job,
        updatedAt: now,
        lease: {
          ...job.lease!,
          expiresAt: now + this.effectiveLeaseMs,
          lastHeartbeatAt: now,
        },
      };
      await this.writeJob(refreshed);
    });
  }

  async recordCommitMarker(jobId: string, claimToken: string, step: PromoteCommitMarkerStep): Promise<void> {
    await this.withMutationLock('recordCommitMarker', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      this.assertLeaseHeld(job, claimToken);
      const marker: PromoteCommitMarker = {
        promoteStarted: job.commitMarker?.promoteStarted ?? false,
        swmInserted: job.commitMarker?.swmInserted ?? false,
        wmCleaned: job.commitMarker?.wmCleaned ?? false,
        lifecycleStamped: job.commitMarker?.lifecycleStamped ?? false,
        gossiped: job.commitMarker?.gossiped ?? false,
        [step]: true,
      };
      const updated: PromoteJob = { ...job, updatedAt: this.now(), commitMarker: marker };
      await this.writeJob(updated, commitMarkerDurability(updated));
    });
  }

  async succeed(jobId: string, claimToken: string, result: PromoteResult): Promise<void> {
    const snapshot = { ...result, ...(result.shareEvidence ? { shareEvidence: readShareCompletionEvidence(result.shareEvidence) } : {}) };
    await this.withMutationLock('succeed', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      this.assertLeaseHeld(job, claimToken);
      const succeeded = promoteSuccessTransition(job, snapshot, this.now());
      await this.writeJob(succeeded);
    });
  }

  async succeedWithShareEvidence(jobId: string, claimToken: string, result: PromoteResult & { shareEvidence: ShareCompletionEvidence }): Promise<void> {
    const snapshot = { ...result, shareEvidence: readShareCompletionEvidence(result.shareEvidence) };
    await this.withMutationLock('succeed', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      this.assertLeaseHeld(job, claimToken);
      if (!isBoundPromoteJob(job) || !job.commitMarker?.promoteStarted) {
        throw new Error('Atomic share completion requires a started, bound promote job');
      }
      // The transition checks the proof against the durable operation and seal.
      // The bound writer commits marker, receipt and lease release in one replacement.
      const marked = { ...job, commitMarker: { ...job.commitMarker, swmInserted: true } };
      await this.writeJob(promoteSuccessTransition(marked, snapshot, this.now()));
    });
  }

  async fail(jobId: string, claimToken: string, error: PromoteAttemptError): Promise<PromoteFailureTransition> {
    return this.withMutationLock('fail', async () => {
      await this.ensureGraph();
      const job = await this.requireJob(jobId);
      this.assertLeaseHeld(job, claimToken);
      const failure = promoteFailureTransition(job, error, this.now(), this.backoff);
      await this.writeJob(failure.job);
      return failure.transition;
    });
  }

  // ===========================================================================
  // Startup / lifecycle
  // ===========================================================================

  async recoverOnStartup(): Promise<PromoteRecoverySummary> {
    return this.withMutationLock('recoverOnStartup', async () => {
      await this.ensureGraph();
      return this.reconcileExpiredRunning(this.now());
    });
  }

  private async reconcileExpiredRunning(now: number): Promise<PromoteRecoverySummary> {
    const running = await this.listUnlocked(
      { state: ['running'] },
      'publisher.asyncPromote.recoverExpired',
    );

    const summary: PromoteRecoverySummary = { reclaimed: 0, abandoned: 0 };

    for (const job of running) {
      const expiresAt = job.lease?.expiresAt ?? 0;
      if (expiresAt > now) continue; // lease still valid; worker is fine

      if (await this.abandonIfMissingStorageLane(job, now)) {
        countLeaseRecovery(summary, 'abandoned');
        continue;
      }

      const conflicting = await this.findActiveConflict(this.conflictLookupForStoredJob(job), job.jobId);
      if (conflicting?.kind === 'pending') continue;
      if (conflicting) {
        await this.abandonForManualInspection(
          job,
          now,
          `recovery conflict: active promote job ${conflicting.job.jobId} already owns this assertion`,
          `Startup recovery found active promote job ${conflicting.job.jobId} for the same assertion`,
        );
        countLeaseRecovery(summary, 'abandoned');
        continue;
      }

      const promoteStarted = job.commitMarker?.promoteStarted;
      const swmInserted = job.commitMarker?.swmInserted;
      // Pre-v2 workers could enter promotion without recording a marker.
      // Never infer absence of effects from a missing legacy marker.
      const formatVersion = job.formatVersion ?? 0;
      const hasRecoverableCommitMarker = formatVersion >= ASYNC_PROMOTE_QUEUE_MIN_AUTO_RECOVERABLE_FORMAT_VERSION;
      if (isBoundPromoteJob(job) || (formatVersion <= ASYNC_PROMOTE_QUEUE_FORMAT_VERSION
        && hasRecoverableCommitMarker && swmInserted === false && promoteStarted !== true)) {
        const reclaimedJob: PromoteJob = {
          ...recordUnstartedPromoteAttempt(job),
          request: this.snapshotRequest(job.request),
          state: 'queued',
          updatedAt: now,
          reason: undefined,
          lease: undefined,
          attempt: {
            ...job.attempt,
            nextRetryAt: undefined,
          },
          commitMarker: undefined,
          formatVersion: ASYNC_PROMOTE_QUEUE_FORMAT_VERSION,
        };
        await this.writeJob(reclaimedJob);
        countLeaseRecovery(summary, 'reclaimed');
        continue;
      }

      // RFC §4.4 partial-promote ambiguity. Once the worker has entered
      // assertionPromote(), a crash may have happened after the internal SWM
      // write but before our outer swmInserted marker. Without a stronger
      // store-side proof, expired running jobs past promoteStarted are not
      // safe to re-run automatically.
      const legacyReason = !hasRecoverableCommitMarker
        ? `legacy promote job (formatVersion=${formatVersion}); needs operator inspection — recovery refuses to reclaim pre-v${ASYNC_PROMOTE_QUEUE_MIN_AUTO_RECOVERABLE_FORMAT_VERSION} rows that may have started promote without writing a marker`
        : null;
      const legacyMessage = !hasRecoverableCommitMarker
        ? `Legacy promote job (formatVersion=${formatVersion}) found in recovery; daemon refuses automatic reclaim because pre-v${ASYNC_PROMOTE_QUEUE_MIN_AUTO_RECOVERABLE_FORMAT_VERSION} workers may have entered assertionPromote without recording promoteStarted`
        : null;
      await this.abandonForManualInspection(
        job,
        now,
        legacyReason
          ?? (swmInserted
            ? 'partial promote ambiguity: lease expired after SWM insert; needs operator inspection'
            : 'partial promote ambiguity: lease expired while job was running; needs operator inspection'),
        legacyMessage
          ?? (swmInserted
            ? 'Worker crashed after SWM insert; recovery aborted to prevent duplicate gossip'
            : 'Worker lease expired during promote; recovery aborted to prevent duplicate SWM/gossip'),
      );
      countLeaseRecovery(summary, 'abandoned');
    }

    return summary;
  }

  /** Requeue terminal post-commit failures for the publisher's idempotent replay (promote-post-commit-sweep.ts). */
  async recoverPostCommitFailures(): Promise<PromotePostCommitRecoveryEvent[]> {
    return sweepPostCommitFailures(this.listing, { backoff: this.backoff, write: job => this.writeJob(job),
      ownedElsewhere: async job => (await this.findActiveConflict(this.conflictLookupForStoredJob(job), job.jobId)) !== null });
  }

  async pause(): Promise<void> {
    this.paused = true;
  }

  async resume(): Promise<void> {
    this.paused = false;
    this.notifyWorkAvailable();
  }

  readonly workScheduling = {
    attachScheduler: (scheduler: { onWorkAvailable(): void }): (() => void) => {
      this.nextIdleClaimAt = 0;
      this.workScheduler = scheduler;
      return () => {
        if (this.workScheduler === scheduler) this.workScheduler = undefined;
      };
    },
  };

  async getStats(): Promise<PromoteStats> {
    return countPromoteJobsByState(this.listing);
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  private notifyWorkAvailable(): void {
    this.nextIdleClaimAt = 0;
    try {
      // Detached worker wakes inherit neither caller priority nor HTTP diagnostic context.
      withoutShareStoreHold(() =>
        withoutDefaultStoreWorkPriority(() => withoutAsyncAdmissionDiagnosticContext(() => this.workScheduler?.onWorkAvailable())));
    } catch {
      // Queue persistence has already committed. A best-effort in-process
      // wake must never change the enqueue/recover result; periodic polling
      // remains the durable fallback.
    }
  }

  private validateRequest(request: PromoteRequest): void {
    if (!request.contextGraphId || typeof request.contextGraphId !== 'string') {
      throw new Error('contextGraphId is required');
    }
    if (!request.assertionName || typeof request.assertionName !== 'string') {
      throw new Error('assertionName is required');
    }
    if (request.subGraphName !== undefined && typeof request.subGraphName !== 'string') {
      throw new Error('subGraphName must be a string when provided');
    }
    if (
      request.agentAddress !== undefined &&
      (typeof request.agentAddress !== 'string' || normalizePromoteAgentLane(request.agentAddress) === '')
    ) {
      throw new Error('agentAddress must be a non-empty string when provided');
    }
    if (request.authorAgentAddress !== undefined && typeof request.authorAgentAddress !== 'string') {
      throw new Error('authorAgentAddress must be a string when provided');
    }
    if (request.entities !== 'all' && !Array.isArray(request.entities)) {
      throw new Error('entities must be either "all" or an array of URIs');
    }
    if (Array.isArray(request.entities)) {
      if (request.entities.length === 0) {
        throw new Error('entities array must not be empty; use "all" to promote every root');
      }
      for (const e of request.entities) {
        if (typeof e !== 'string' || e.length === 0) {
          throw new Error('entities array must contain non-empty strings');
        }
      }
    }
  }

  private validateJobId(jobId: string): void {
    if (!jobId || typeof jobId !== 'string') {
      throw new Error('idGenerator must return a non-empty string jobId');
    }
    if (jobId.length > 256) {
      throw new Error('idGenerator returned a jobId that is too long');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(jobId)) {
      throw new Error("idGenerator returned an unsafe jobId; allowed characters are letters, numbers, '.', '_', ':', and '-'");
    }
  }

  private snapshotRequest(request: PromoteRequest): PromoteRequest {
    return snapshotPromoteRequest(request);
  }

  private async ensureGraph(): Promise<void> {
    if (this.graphEnsured) return;
    await this.store.createGraph(this.graphUri);
    this.graphEnsured = true;
  }

  private async readJob(jobId: string): Promise<PromoteJob | null> {
    const result = await this.store.query(
      `SELECT ?payload WHERE { GRAPH <${this.graphUri}> { <${jobSubject(jobId)}> <${PROMOTE_PAYLOAD}> ?payload } }`,
      controlStoreOptions('share', 'publisher.asyncPromote.readJob'),
    );
    const rows = expectBindings(result);
    if (rows.length === 0) { this.admissions.invalidate(jobId); return null; }
    const job = parseJobPayload(rows[0]?.['payload']);
    if (job) this.admissions.observe(job);
    return job;
  }

  private async requireJob(jobId: string): Promise<PromoteJob> {
    const job = await this.readJob(jobId);
    if (!job) throw new Error(`Promote job not found: ${jobId}`);
    return job;
  }

  private async writeJob(job: PromoteJob, durability: PromoteJobWriteDurability = 'flush'): Promise<void> {
    const result = await this.writeJobWithEvidence(job, durability);
    if (!result.ok) throw result.cause;
  }

  private async writeJobWithEvidence(job: PromoteJob, durability: PromoteJobWriteDurability = 'flush'): Promise<PromotePersistenceResult> {
    this.nextIdleClaimAt = 0;
    this.admissions.invalidate(job.jobId);
    const result = await persistPromoteJobWithEvidence(this.store, this.graphUri, job, durability);
    if (result.ok) this.admissions.observe(job);
    return result;
  }

  // #1837 — subject-scoped record removal (the delete half of writeJob, no re-insert).
  // All of a job's triples live under jobSubject(jobId) in the single control-plane
  // graph, so this provably cannot touch another job or another graph.
  private async deleteJob(jobId: string): Promise<void> {
    this.admissions.invalidate(jobId);
    await deleteByPatternWithoutCount(this.store, { subject: jobSubject(jobId), graph: this.graphUri }, controlStoreOptions('share', 'publisher.asyncPromote.deleteJob'));
    await this.store.flush?.();
  }

  /**
   * #1837 — atomic by-exact-jobId terminal clear. Runs INSIDE withMutationLock, which
   * already serializes EVERY transition (incl. the only terminal→active path, recover()
   * failed→queued), so a transitioning job cannot be swept and concurrent clears are
   * deterministic — no new lock needed. Classifies from a SINGLE canonical payload read
   * (matching the lift sibling): `classifyJobPayload` splits already_absent / malformed /
   * job without the enum drop that collapses them, and the enum + terminal checks run on
   * the parsed job. Never throws / never mutates on a reject.
   */
  async clearTerminalJob(jobId: string): Promise<TerminalJobClearOutcome> {
    // Reject an empty OR SPARQL-unsafe jobId as malformed before building the jobSubject
    // IRI (defense-in-depth; the SWM route already pre-validates via decodePromoteJobId,
    // but a direct agent.assertion.clearPromoteAsync caller must be bounded too).
    if (!isSafeJobId(jobId)) return { outcome: 'rejected', reason: 'malformed' };
    return this.withMutationLock('clearTerminalJob', async () => {
      await this.ensureGraph();
      const rows = expectBindings(
        await this.store.query(
          `SELECT ?payload WHERE { GRAPH <${this.graphUri}> { <${jobSubject(jobId)}> <${PROMOTE_PAYLOAD}> ?payload } }`,
          controlStoreOptions('share', 'publisher.asyncPromote.clearTerminalJob'),
        ),
      );
      const parsed = classifyJobPayload(rows[0]?.['payload']);
      if (parsed.kind === 'absent') return { outcome: 'already_absent' };
      if (parsed.kind === 'malformed') return { outcome: 'rejected', reason: 'malformed' };
      const { job } = parsed;
      if (job.jobId !== jobId) return { outcome: 'rejected', reason: 'malformed' };
      // Structurally-valid job whose state is a well-formed string but not a recognized enum
      // value → unknown (a missing/non-string state was already classified `malformed`). Narrow
      // to PromoteJobState only AFTER the membership check confirms it.
      if (!(PROMOTE_JOB_STATES as readonly string[]).includes(job.state)) {
        return { outcome: 'rejected', reason: 'unknown' };
      }
      if (hasUnfinishedBoundObligation(job)) return { outcome: 'rejected', reason: 'nonterminal' };
      if (!isTerminalPromoteJobState(job.state as PromoteJobState)) return { outcome: 'rejected', reason: 'nonterminal' };
      // The recovery sweep owns this replay-safe tail until its budget is spent.
      // A failed row is temporarily parked between sweeps, not eligible for clear.
      if (isAutomaticallyRecoverablePostCommitFailure({ ...job, state: job.state as PromoteJobState })
        && Math.max(1, job.attempt.count) < job.attempt.maxRetries) {
        return { outcome: 'rejected', reason: 'nonterminal' };
      }
      // Settle a retained lost-ack admission while its authoritative terminal
      // evidence still exists. Absence/corruption above must never do this.
      this.admissions.observe({ ...job, state: job.state as PromoteJobState });
      await this.deleteJob(jobId);
      return { outcome: 'cleared' };
    });
  }

  private assertLeaseHeld(job: PromoteJob, claimToken: string): void {
    if (job.state !== 'running') {
      throw new PromoteJobLeaseError(job.jobId, `job is in state '${job.state}', not 'running'`);
    }
    if (!job.lease) {
      throw new PromoteJobLeaseError(job.jobId, 'no lease present');
    }
    if (job.lease.claimToken !== claimToken) {
      throw new PromoteJobLeaseError(job.jobId, 'claim token does not match active lease');
    }
    if (job.lease.expiresAt <= this.now()) {
      throw new PromoteJobLeaseError(job.jobId, 'lease expired');
    }
  }

  private async assertNoActiveConflict(
    lookup: PromoteConflictLookup,
    excludeJobId?: string,
    excludeAttempt?: PromoteAdmissionAttempt,
  ): Promise<void> {
    const conflict = await this.findActiveConflict(lookup, excludeJobId, excludeAttempt);
    if (conflict) throw conflict.error;
  }

  /** All activation paths compose pending uncertainty and durable ownership here. */
  private async findActiveConflict(
    lookup: PromoteConflictLookup,
    excludeJobId?: string,
    excludeAttempt?: PromoteAdmissionAttempt,
  ): Promise<ActivationConflict | null> {
    const pending = this.admissions.findPendingConflict(lookup.laneScope, excludeJobId, excludeAttempt);
    if (pending) return { kind: 'pending', error: pending };
    const jobs = await readPromoteOwnershipCandidates(this.store, this.graphUri, lookup, controlStoreOptions('share', FIND_ACTIVE_CONFLICT_SOURCE));
    for (const job of jobs) this.admissions.observe(job);
    const job = jobs.find(job => job.jobId !== excludeJobId
      && (ACTIVE_PROMOTE_STATES.includes(job.state) || hasUnfinishedBoundObligation(job)));
    return job ? { kind: 'durable', job, error: new PromoteJobConflictError(job.jobId, lookup.request) } : null;
  }

  private jobsShareClaimLane(active: PromoteJob, candidate: PromoteJob): boolean {
    return promoteLaneScopesConflict(
      this.laneConflictScopeForStoredJob(active),
      this.laneConflictScopeForStoredJob(candidate),
    );
  }

  private conflictLookupForRequest(request: PromoteUniquenessInput): PromoteConflictLookup {
    return this.buildConflictLookup(request, false);
  }

  private conflictLookupForStoredJob(job: PromoteJob): PromoteConflictLookup {
    return this.buildConflictLookup(job.request, this.usesLegacyWildcardLane(job));
  }

  private buildConflictLookup(request: PromoteUniquenessInput, missingLaneMatchesAnyLane: boolean): PromoteConflictLookup {
    return promoteOwnershipLookup(request, missingLaneMatchesAnyLane);
  }

  private laneConflictScopeForStoredJob(job: PromoteJob): ReturnType<typeof promoteLaneConflictScope> {
    return storedPromoteLaneScope(job);
  }

  private usesLegacyWildcardLane(job: PromoteJob): boolean {
    return (job.formatVersion ?? 0) < 3 && job.request.agentAddress === undefined;
  }


  private missingStorageLaneReason(): string {
    return `missing storage lane for pre-v3 author-scoped promote job; needs operator inspection`;
  }

  private missingStorageLaneMessage(): string {
    return `Pre-v3 promote job carries authorAgentAddress without agentAddress; daemon refuses automatic reclaim because it cannot prove the WM storage lane`;
  }

  private async abandonIfMissingStorageLane(job: PromoteJob, now: number): Promise<boolean> {
    if (!missingStorageLaneForAuthorOnlyJob(job)) return false;
    await this.abandonForManualInspection(
      job,
      now,
      this.missingStorageLaneReason(),
      this.missingStorageLaneMessage(),
    );
    return true;
  }

  private async abandonForManualInspection(
    job: PromoteJob,
    now: number,
    reason: string,
    message: string,
  ): Promise<void> {
    const abandonedJob: PromoteJob = {
      ...job,
      state: 'failed',
      updatedAt: now,
      reason,
      lease: undefined,
      attempt: {
        count: job.attempt.count,
        maxRetries: job.attempt.maxRetries,
        lastError: {
          message,
          retryable: false,
          classification: 'fatal',
          recordedAt: now,
        },
      },
    };
    await this.writeJob(abandonedJob);
  }


  /** Per-control-graph FIFO mutex (promote-control-lock.ts): every store call made inside carries the share control options. */
  private withMutationLock<T>(operation: PromoteLockOperation, fn: () => Promise<T>): Promise<T> {
    return withPromoteControlLock(this.graphUri, fn, operation);
  }
}
