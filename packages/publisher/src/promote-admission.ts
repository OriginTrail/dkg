import { Logger, createOperationContext, currentAsyncAdmissionDiagnosticContext } from '@origintrail-official/dkg-core';
import { isStoreOperationTimeoutError, isStoreSchedulerBusyError, type TripleStore } from '@origintrail-official/dkg-storage';
import { hasUnfinishedBoundObligation, storedPromoteLaneScope } from './async-promote-ownership.js';
import { PromoteJobConflictError, type PromoteJob, type PromoteRequest } from './async-promote-queue-types.js';
import { ACTIVE_PROMOTE_STATES, promoteLaneConflictScope, promoteLaneScopesConflict, uniquenessKey } from './async-promote-queue-utils.js';

export type PromoteAdmissionPhase = 'lock' | 'graph' | 'conflict' | 'persist';
export type PromoteAdmissionOutcome = 'not_admitted' | 'indeterminate';
export interface PromoteAdmissionEvent {
  event: 'phase_settled' | 'deadline' | 'caller_aborted';
  phase: PromoteAdmissionPhase;
  elapsedMs: number;
  outcome: 'completed' | PromoteAdmissionOutcome;
}

export type PromoteAdmissionEvidence =
  | { readonly phase: PromoteAdmissionPhase; readonly admissionOutcome: 'not_admitted'; readonly jobId?: never }
  | { readonly phase: 'persist'; readonly admissionOutcome: 'indeterminate'; readonly jobId: string };

/** This verdict describes job admission, never every mutation in the HTTP request. */
export class PromoteAdmissionError extends Error {
  readonly code = 'PROMOTE_ADMISSION_UNAVAILABLE';
  readonly retryable = true;
  readonly evidence: PromoteAdmissionEvidence;
  constructor(evidence: PromoteAdmissionEvidence, cause?: unknown) {
    super('Async share admission could not be confirmed', { cause });
    if (evidence.admissionOutcome === 'indeterminate') {
      if (evidence.phase !== 'persist' || typeof evidence.jobId !== 'string' || !evidence.jobId) {
        throw new TypeError('Indeterminate admission requires a persistence job ID');
      }
      this.evidence = Object.freeze({ phase: 'persist', admissionOutcome: 'indeterminate', jobId: evidence.jobId });
    } else {
      if (evidence.admissionOutcome !== 'not_admitted' || evidence.jobId !== undefined
        || !['lock', 'graph', 'conflict', 'persist'].includes(evidence.phase)) {
        throw new TypeError('Invalid non-admission evidence');
      }
      this.evidence = Object.freeze({ phase: evidence.phase, admissionOutcome: 'not_admitted' });
    }
    this.name = 'PromoteAdmissionError';
  }
  get phase(): PromoteAdmissionPhase { return this.evidence.phase; }
  get admissionOutcome(): PromoteAdmissionOutcome { return this.evidence.admissionOutcome; }
  get jobId(): string | undefined { return this.evidence.jobId; }
}

const logger = new Logger('AsyncPromoteAdmission');
function admissionTrace(): (event: PromoteAdmissionEvent) => void {
  if (process.env.DKG_ASYNC_PROMOTE_ADMISSION_TRACE !== '1') return () => {};
  // A close listener can run outside the original request's async context.
  const context = currentAsyncAdmissionDiagnosticContext();
  const requestId = context?.route === 'share_async' ? context.requestId : undefined;
  return event => {
    logger.info(createOperationContext('publish', 'admission'), `async_promote_admission ${JSON.stringify({ ...event, requestId })}`);
  };
}

type PrePersistencePhase = Exclude<PromoteAdmissionPhase, 'persist'>;
type AdmissionState = { phase: PrePersistencePhase; jobId?: never } | { phase: 'persist'; jobId: string };

/** One bounded operation. Expiry before persist forbids a later admission write. */
export class PromoteAdmissionAttempt {
  private state: AdmissionState = { phase: 'lock' };
  get phase(): PromoteAdmissionPhase { return this.state.phase; }
  get jobId(): string | undefined { return this.state.jobId; }
  private expired = false;
  private phaseStarted = performance.now();
  private readonly deadlineAt: number;
  constructor(timeoutMs: number, private readonly emit: (event: PromoteAdmissionEvent) => void, private readonly signal?: AbortSignal) {
    this.deadlineAt = performance.now() + timeoutMs;
  }
  enter(phase: PrePersistencePhase): void { this.transition({ phase }); }
  beginPersistence(jobId: string): void {
    if (typeof jobId !== 'string' || !jobId) throw new TypeError('Persistence requires a job ID');
    this.transition({ phase: 'persist', jobId });
  }
  private transition(state: AdmissionState): void {
    if (this.state.phase === 'persist') throw new Error('Cannot leave or restart persistence');
    if (this.expired || this.signal?.aborted || performance.now() >= this.deadlineAt) throw this.expire();
    this.report('completed');
    this.state = state;
    this.phaseStarted = performance.now();
  }
  error(cause?: unknown): PromoteAdmissionError {
    return new PromoteAdmissionError(this.state.phase === 'persist'
      ? { ...this.state, admissionOutcome: 'indeterminate' }
      : { ...this.state, admissionOutcome: 'not_admitted' }, cause);
  }
  expire(): PromoteAdmissionError { this.expired = true; return this.error(); }
  report(outcome: PromoteAdmissionEvent['outcome'], event: PromoteAdmissionEvent['event'] = 'phase_settled'): void {
    try { this.emit({ event, phase: this.phase, elapsedMs: Math.round(performance.now() - this.phaseStarted), outcome }); }
    catch { /* Observation cannot alter admission or release its integrity lock. */ }
  }
}

interface Flight { attempt: PromoteAdmissionAttempt; result: Promise<string>; scope: ReturnType<typeof promoteLaneConflictScope>; }
interface Observation { jobId: string; scope: ReturnType<typeof storedPromoteLaneScope>; observedAt: number; }
const coordinators = new WeakMap<TripleStore, Map<string, PromoteAdmissionCoordinator>>();
const MAX_PENDING = 64;
const MAX_OBSERVATIONS = 1024;
const OBSERVATION_TTL_MS = 5 * 60_000;

// Accessed under the same graph lock as claims. A failed scan or uncertain
// write must leave the next worker on the running-only recovery path.
class PromoteLeaseSchedule {
  #next = 0;
  due(now: number): boolean { return now >= this.#next; }
  invalidate(): void { this.#next = 0; }
  include(job: PromoteJob): void {
    if (job.state === 'running') this.#next = Math.min(this.#next, job.lease?.expiresAt ?? 0);
  }
  async scan<T>(work: () => Promise<{ next: number; result: T }>): Promise<T> {
    this.invalidate();
    const { next, result } = await work();
    this.#next = next;
    return result;
  }
}

/** Positive observations only: no cache entry ever authorizes a new admission. */
export class PromoteAdmissionCoordinator {
  readonly leases = new PromoteLeaseSchedule();
  private readonly pending = new Map<string, Flight>();
  private readonly owners = new Map<string, Observation>();

  static for(store: TripleStore, graph: string): PromoteAdmissionCoordinator {
    let graphs = coordinators.get(store);
    if (!graphs) { graphs = new Map(); coordinators.set(store, graphs); }
    let coordinator = graphs.get(graph);
    if (!coordinator) { coordinator = new PromoteAdmissionCoordinator(); graphs.set(graph, coordinator); }
    return coordinator;
  }

  /**
   * The coordinator the queue of this exact store object and graph already created, or `undefined`. It never creates one: a coordinator made here would be empty
   * and shared with nobody, so a caller that needs the queue's pending admissions (share retention, OT-RFC-73 AC7) would silently see none.
   */
  static existing(store: TripleStore, graph: string): PromoteAdmissionCoordinator | undefined {
    return coordinators.get(store)?.get(graph);
  }

  invalidate(jobId: string): void { this.owners.delete(jobId); }
  /**
   * True while an admission that has handed this job ID to persistence is still unsettled: in flight, or retained because its outcome is
   * uncertain until a durable read of the job settles it. Retention never deletes such a job (OT-RFC-73 AC7).
   */
  hasPendingJob(jobId: string): boolean {
    for (const flight of this.pending.values()) if (flight.attempt.jobId === jobId) return true;
    return false;
  }
  /** One pending-owner lookup, including legacy wildcard lanes and caller exclusions. */
  findPendingConflict(scope: ReturnType<typeof promoteLaneConflictScope>, excludeJobId?: string,
    excludeAttempt?: PromoteAdmissionAttempt): PromoteAdmissionError | undefined {
    for (const flight of this.pending.values()) {
      if (flight.attempt === excludeAttempt || (excludeJobId && flight.attempt.jobId === excludeJobId)) continue;
      if (promoteLaneScopesConflict(flight.scope, scope)) return flight.attempt.error();
    }
    return undefined;
  }
  observe(job: PromoteJob): void {
    this.invalidate(job.jobId);
    // A fresh durable observation settles a retained ambiguous admission, even
    // when the worker has already completed it. Absence is NOT equivalent proof.
    for (const [key, flight] of this.pending) {
      if (flight.attempt.jobId === job.jobId) this.pending.delete(key);
    }
    if (!ACTIVE_PROMOTE_STATES.includes(job.state) && !hasUnfinishedBoundObligation(job)) return;
    if (this.owners.size >= MAX_OBSERVATIONS) this.owners.delete(this.owners.keys().next().value!);
    this.owners.set(job.jobId, { jobId: job.jobId, scope: storedPromoteLaneScope(job), observedAt: performance.now() });
  }

  async run(request: PromoteRequest, work: (attempt: PromoteAdmissionAttempt) => Promise<string>,
    timeoutMs: number, emit = admissionTrace(), signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new PromoteAdmissionError({ phase: 'lock', admissionOutcome: 'not_admitted' });
    const key = uniquenessKey(request);
    const existing = this.pending.get(key);
    if (existing) {
      if (existing.attempt.phase === 'persist') throw existing.attempt.error();
      // Share the original bounded attempt; never start a second admission to
      // escape uncertainty. Preserve the established conflict response on success.
      throw new PromoteJobConflictError(await existing.result, request);
    }
    const scope = promoteLaneConflictScope(request);
    for (const [id, owner] of this.owners) {
      if (performance.now() - owner.observedAt >= OBSERVATION_TTL_MS) { this.owners.delete(id); continue; }
      if (promoteLaneScopesConflict(owner.scope, scope)) throw new PromoteJobConflictError(id, request, true);
    }
    if (this.pending.size >= MAX_PENDING) throw new PromoteAdmissionError({ phase: 'lock', admissionOutcome: 'not_admitted' });
    const attempt = new PromoteAdmissionAttempt(timeoutMs, emit, signal);
    let timer: ReturnType<typeof setTimeout>;
    let onAbort: (() => void) | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        const error = attempt.expire();
        attempt.report(error.admissionOutcome, 'caller_aborted');
        reject(error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        const error = attempt.expire();
        attempt.report(error.admissionOutcome, 'deadline');
        reject(error);
      }, timeoutMs);
    });
    // Start in a microtask so the entry exists before any observation can settle it.
    const operation = Promise.resolve().then(() => work(attempt)).catch(cause => {
      if (cause instanceof PromoteJobConflictError || cause instanceof PromoteAdmissionError) throw cause;
      if (attempt.phase === 'persist' || isStoreSchedulerBusyError(cause) || isStoreOperationTimeoutError(cause)) throw attempt.error(cause);
      throw cause;
    });
    const result = Promise.race([operation, deadline]).finally(() => {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    });
    const flight = { attempt, result, scope };
    this.pending.set(key, flight);
    void operation.then(() => {
      attempt.report('completed');
      if (this.pending.get(key) === flight) this.pending.delete(key);
    }, error => {
      if (error instanceof PromoteAdmissionError) attempt.report(error.admissionOutcome);
      // A settled transport failure can still hide a committed write. Keep its
      // handle until durable observation; never blindly replay it with a new ID.
      if (!(error instanceof PromoteAdmissionError) || error.admissionOutcome === 'not_admitted') {
        if (this.pending.get(key) === flight) this.pending.delete(key);
      }
    });
    return result;
  }
}
