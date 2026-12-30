import type { Rfc64PublicCatalogReceiverReconcilerV1, Rfc64PublicCatalogReceiverReconcilerBaseV1, Rfc64PublicCatalogHeadSatisfactionCheckV1 } from './public-catalog-reconciler-contract-v1.js';
import { normalizeRfc64PublicCatalogReceiverReconcilerV1 } from './public-catalog-reconciler-contract-v1.js';
export { normalizeRfc64PublicCatalogReceiverReconcilerV1 } from './public-catalog-reconciler-contract-v1.js';
// SPDX-License-Identifier: Apache-2.0

/**
 * RFC-64 Gate 1 receiver scheduler for public author-catalog head availability.
 *
 * `onCatalogHeadAvailable` hands us an untrusted, policy-admitted hint. The
 * transport awaits that callback *before* it ACKs the announcement, so this
 * scheduler MUST return synchronously: {@link Rfc64PublicCatalogReceiverV1.schedule}
 * only enqueues and pumps; the fetch/verify/stage work runs on the pool after
 * the announcement handler has returned.
 *
 * Per hinted head it deduplicates exact work, retains every distinct provider,
 * serializes mutations for one author-catalog scope, and delegates the full
 * fetch/verify/activate/applied-inventory transaction to a reconciler. Durable
 * applied state -- never mere control-object staging -- is the restart dedup
 * boundary. Correctness still comes from pull: a dropped or failed hint is
 * retriggered by a later announcement or reconcile cadence.
 */

import { isFinalizedChainAdmissionContention } from '@origintrail-official/dkg-chain';

import { outsideCatalogExchange, withCatalogExchange } from '../internal/catalog-exchange.js';
import {
  Rfc64CatalogProviderFailureAggregateV1,
  type Rfc64CatalogProviderTerminalFailureV1,
} from './public-catalog-reconciliation-failure-v1.js';
import {
  createRfc64PublicCatalogReceiverCompletionV1,
  type Rfc64PublicCatalogReceiverCompletionV1,
} from './public-catalog-reconciliation-outcome-v1.js';
import {
  Rfc64ReceiverTaskLifecycleV1,
  rfc64ReceiverSchedulingPolicyV1,
  rfc64ReceiverCatalogScopeKeyV1,
  rfc64ReceiverHeadKeyV1,
  rfc64ReceiverNonNegativeIntV1,
  rfc64ReceiverPositiveIntV1,
  rfc64ReceiverProviderContextKeyV1,
  type Rfc64ReceiverLifecycleTaskV1,
  type Rfc64ReceiverSchedulingClassV1,
} from './public-catalog-receiver-task-lifecycle-v1.js';
import type { Rfc64CatalogApplyPaceV1 } from '../internal/catalog-apply-pace.js';
import type { Rfc64PublicCatalogHeadAnnouncementV1 } from './public-catalog-transport-v1.js';

export type {
  Rfc64PublicCatalogReceiverCompletionOutcomeV1,
  Rfc64PublicCatalogReceiverCompletionV1,
} from './public-catalog-reconciliation-outcome-v1.js';

export type { Rfc64PublicCatalogReconcileResultV1, Rfc64PublicCatalogHeadSatisfactionCheckV1, Rfc64PublicCatalogCurrentReceiverReconcilerV1, Rfc64PublicCatalogLegacyReceiverReconcilerV1, Rfc64PublicCatalogReceiverReconcilerV1 } from './public-catalog-reconciler-contract-v1.js';

export interface Rfc64PublicCatalogReceiverOptionsV1 {
  /** Max concurrent fetch/stage chains. Default 4. */
  readonly maxConcurrent?: number;
  /** Max queued distinct heads before new hints are dropped. Default 1024. */
  readonly maxQueue?: number;
  /** Max reconcile attempts per provider before giving up on that provider. Default 3. */
  readonly maxAttempts?: number;
  /** Max distinct providers retained for one exact head. Default 8. */
  readonly maxProvidersPerHead?: number;
  /** Base backoff between attempts (doubled per retry). Default 250ms. */
  readonly retryBackoffMs?: number;
  /**
   * Wait before re-queuing a task that found the process-wide finalized
   * chain-read lane busy. Default 500ms.
   */
  readonly admissionDeferralMs?: number;
  /**
   * Bound on those deferrals so a permanently wedged lane degrades into an
   * ordinary failure instead of looping. Default 240 (~2 minutes at 500ms).
   */
  readonly maxAdmissionDeferrals?: number;
  /**
   * Which failures mean "retry later, nothing is wrong with this head".
   * Defaults to the chain layer's own contention predicate; injectable so the
   * receiver does not hardcode another layer's error shapes.
   */
  readonly isDeferrableError?: (error: unknown) => boolean;
  /** Owned by the receiver from here on. Without one, lists are applied back to back. */
  readonly applyPace?: Rfc64CatalogApplyPaceV1;
  readonly onHeadApplied?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    remotePeerId: string,
  ) => void;
  /**
   * Terminal observer for a head that every retained provider reported as
   * not-found. Nothing is thrown on this path, so without an observer the
   * outcome is invisible to operators even though the head was never applied.
   */
  readonly onNotFound?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    providerAttempts: number,
    providerCount: number,
  ) => void;
  /** Single typed terminal boundary for ambient and explicit work alike. */
  readonly onTerminalEvent?: (
    event: Rfc64PublicCatalogReceiverTerminalEventV1,
  ) => void;
  /**
   * Scheduling-time observer called once for a distinct exact-head request.
   * It is not an execution boundary and must not own attempt-scoped state.
   */
  readonly onAttemptStart?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
  ) => void;
  /** @deprecated Observer-only compatibility hook for execution start. */
  readonly onReconciliationAttemptStart?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
  ) => number;
  /** @deprecated Observer-only compatibility hook for successful execution. */
  readonly onReconciliationAttemptSuccess?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    attemptToken: number,
  ) => void;
  /** @deprecated Observer-only compatibility hook for balanced terminal cleanup. */
  readonly onReconciliationAttemptEnd?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    attemptToken: number,
  ) => void;
  /** Single admission/settlement boundary for authenticated current-head work. */
  readonly onVerifiedCurrentHeadTargetLifecycleEvent?: (
    event: Rfc64VerifiedCurrentHeadTargetLifecycleEventV1,
  ) => void;
  /** @deprecated Use onVerifiedCurrentHeadTargetLifecycleEvent. */
  readonly onVerifiedCurrentHeadTargetAccepted?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    targetToken: number,
  ) => void;
  /** @deprecated Use onVerifiedCurrentHeadTargetLifecycleEvent. */
  readonly onVerifiedCurrentHeadTargetRejected?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    outcome: 'dropped',
  ) => void;
  /** @deprecated Use onVerifiedCurrentHeadTargetLifecycleEvent. */
  readonly onVerifiedCurrentHeadTargetSettled?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    targetToken: number,
    attemptToken: number | null,
    outcome: Rfc64PublicCatalogReceiverCompletionV1['outcome'],
  ) => void;
  readonly onError?: (
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    error: unknown,
    /** @deprecated Attempt token retained for callback compatibility. */
    attemptToken: number | null,
  ) => void;
}

export type Rfc64PublicCatalogReceiverTerminalEventV1 = Readonly<{
  readonly kind: 'receiver-completed';
  readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
  readonly outcome: Rfc64PublicCatalogReceiverCompletionV1['outcome'];
}>;

export type Rfc64VerifiedCurrentHeadTargetLifecycleEventV1 =
  | Readonly<{
    readonly kind: 'admission-result';
    readonly result: 'accepted';
    readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
    readonly targetToken: number;
  }>
  | Readonly<{
    readonly kind: 'admission-result';
    readonly result: 'rejected';
    readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
    readonly outcome: 'dropped';
  }>
  | Readonly<{
    readonly kind: 'settled';
    readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
    readonly targetToken: number;
    readonly attemptToken: number | null;
    readonly outcome: Rfc64PublicCatalogReceiverCompletionV1['outcome'];
  }>;

export interface Rfc64PublicCatalogReceiverStatsV1 {
  readonly scheduled: number;
  readonly dedupedInFlight: number;
  readonly dedupedAlreadyApplied: number;
  readonly applied: number;
  readonly stagedOnly: number;
  readonly notFound: number;
  readonly failed: number;
  readonly droppedQueueFull: number;
  readonly droppedProviders: number;
  /** Older ambient heads discarded after a verified current head became durable. */
  readonly supersededQueued: number;
  /**
   * Active strictly-older ambient tasks aborted so a verified current head for
   * the same scope could start instead of waiting behind stale provider work.
   */
  readonly preemptedActive: number;
  /**
   * Times a task stepped aside for a busy finalized chain lane. Distinct from
   * `failed`: the head is still pending, not lost.
   */
  readonly admissionDeferred: number;
  /** Accepted heads currently waiting on the chain lane: neither queued nor active. */
  readonly deferred: number;
  /** Times the rest of a graph ended in turn and its waiting heads were let through. */
  readonly restsEnded: number;
  /** Heads that skipped their rest because somebody waited for the receiver to be idle. */
  readonly restsEndedForWaiter: number;
  readonly inFlight: number;
  readonly queued: number;
  readonly providerAttempts: number;
  readonly providerSwitches: number;
  readonly providerSuccesses: number;
  readonly providerBackoffMs: number;
}

interface ReceiverTaskV1 extends Rfc64ReceiverLifecycleTaskV1 {
  readonly key: string;
  readonly scopeKey: string;
  readonly contextGraphId: string;
  readonly catalogVersion: bigint;
  readonly cancellation: AbortController;
  /** Canonical provider registry; Map insertion order is the round-robin order. */
  readonly providers: Map<string, ReceiverProviderV1>;
  /** Monotonic accepted mutation revision used to close the settlement race. */
  revision: bigint;
  /**
   * How many times this task has stepped aside for a busy finalized chain lane.
   * Mutable, and deliberately NOT a provider attempt: contention says nothing
   * about the head or the peer.
   */
  admissionDeferrals?: number;
  /**
   * Provider retry bookkeeping, carried ACROSS admission deferrals.
   *
   * These were locals in `#runTask`. Because a deferral exits and requeues the
   * task, the next run restarted them at zero — so `maxAttempts` stopped being a
   * per-provider bound whenever contention landed between ordinary failures: a
   * provider could fail twice, hit a busy lane, and then get a fresh three
   * attempts. Repeated contention multiplied retries without limit.
   */
  attemptsByProvider?: Map<string, number>;
  /** Latest non-deferrable terminal error for each bounded provider. */
  terminalFailuresByProvider?: Map<string, Rfc64CatalogProviderTerminalFailureV1>;
  /** Latest provider hint revision that returned not-found. */
  notFoundProviderRevisions?: Map<string, bigint>;
  providerCursor?: number;
  lastProviderKey?: string;
  providerAttempts?: number;
  completionWaiters?: Array<(result: Rfc64PublicCatalogReceiverCompletionV1) => void>;
  reconciliationAttemptStarted?: boolean;
  reconciliationAttemptToken?: number | null;
  reconciliationAttemptEnded?: boolean;
  verifiedCurrentHeadTargetAccepted?: boolean;
  verifiedCurrentHeadTargetToken?: number;
  verifiedCurrentHeadTargetSettled?: boolean;
  running?: boolean;
  settled?: boolean;
}

interface ReceiverProviderV1 {
  readonly key: string;
  readonly peerId: string;
  readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
  /**
   * Monotonic availability observation for this exact provider context. A
   * repeated hint advances the revision so a prior `not-found` observation
   * cannot suppress newly advertised availability while another provider is
   * still being tried. The existing per-provider attempt budget remains the
   * hard bound against duplicate-hint retry amplification.
   */
  hintRevision: bigint;
}

/**
 * A parked idle wait. `isIdle` is the waiter's OWN scope — the whole node, or
 * one context graph — so settlement never has to know which kind it is waking.
 */
interface ReceiverIdleWaiterV1 {
  readonly isIdle: () => boolean;
  readonly resolve: () => void;
}

type ReceiverTaskOutcomeV1 =
  | { readonly kind: 'defer-admission' }
  | { readonly kind: 'aborted' }
  | {
    readonly kind: 'already-applied';
    readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
  }
  | {
    readonly kind: 'applied';
    readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
    readonly peerId: string;
  }
  | { readonly kind: 'staged-only'; readonly taskRevision: bigint }
  | { readonly kind: 'not-found'; readonly taskRevision: bigint }
  | {
    readonly kind: 'failed';
    readonly taskRevision: bigint;
    readonly announcement: Rfc64PublicCatalogHeadAnnouncementV1;
    readonly error: unknown;
  };

export const RFC64_RECEIVER_ADMISSION_DEFERRAL_MS_V1 = 500;
export const RFC64_RECEIVER_MAX_ADMISSION_DEFERRALS_V1 = 240;
/**
 * The longest a task may legitimately sit in admission deferral while the
 * process-wide finalized chain-read lane is held elsewhere. Anything that waits
 * for this receiver to go idle must allow strictly MORE than this, or a single
 * lawfully-deferring task defeats it every time.
 */
export const RFC64_RECEIVER_MAX_ADMISSION_DEFERRAL_WINDOW_MS_V1 =
  RFC64_RECEIVER_ADMISSION_DEFERRAL_MS_V1 * RFC64_RECEIVER_MAX_ADMISSION_DEFERRALS_V1;

const DEFAULTS = Object.freeze({
  maxConcurrent: 4,
  maxQueue: 1024,
  maxAttempts: 3,
  maxProvidersPerHead: 8,
  retryBackoffMs: 250,
  admissionDeferralMs: RFC64_RECEIVER_ADMISSION_DEFERRAL_MS_V1,
  maxAdmissionDeferrals: RFC64_RECEIVER_MAX_ADMISSION_DEFERRALS_V1,
});

/**
 * Default deferral policy: "the chain lane is busy" rather than "this head is bad".
 *
 * The pinned finalized read is one-per-chain PROCESS-WIDE, so an unrelated
 * context graph on the same chain can legitimately hold it for up to the
 * snapshot deadline. That is contention, not an error about this head — but the
 * generic retry path treated it like a provider failure: three attempts and
 * exponential backoff finish in under two seconds, the task is marked failed,
 * and its pending key is deleted.
 *
 * The predicate itself is OWNED BY THE CHAIN PACKAGE, whose code
 * `concurrency-saturated` is, and is injectable here — the receiver should not
 * be crawling the shape of errors from a layer it does not own.
 */
const DEFAULT_DEFERRABLE_ERROR = isFinalizedChainAdmissionContention;

function normalizeVerifiedCurrentHeadTargetLifecycleObserverV1(
  options: Rfc64PublicCatalogReceiverOptionsV1,
): Rfc64PublicCatalogReceiverOptionsV1['onVerifiedCurrentHeadTargetLifecycleEvent'] {
  const typed = options.onVerifiedCurrentHeadTargetLifecycleEvent;
  const accepted = options.onVerifiedCurrentHeadTargetAccepted;
  const rejected = options.onVerifiedCurrentHeadTargetRejected;
  const settled = options.onVerifiedCurrentHeadTargetSettled;
  if (typed === undefined && accepted === undefined && rejected === undefined
    && settled === undefined) return undefined;
  const notify = (observer: (() => void) | undefined): void => {
    if (observer === undefined) return;
    try { observer(); } catch { /* observer failures never own receiver work */ }
  };
  return (event) => {
    notify(typed === undefined ? undefined : () => typed(event));
    if (event.kind === 'settled') {
      notify(settled === undefined ? undefined : () => settled(
        event.announcement,
        event.targetToken,
        event.attemptToken,
        event.outcome,
      ));
    } else if (event.result === 'accepted') {
      notify(accepted === undefined ? undefined : () => accepted(
        event.announcement,
        event.targetToken,
      ));
    } else {
      notify(rejected === undefined ? undefined : () => rejected(
        event.announcement,
        event.outcome,
      ));
    }
  };
}

export class Rfc64PublicCatalogReceiverV1 {
  readonly #reconciler: Rfc64PublicCatalogReceiverReconcilerBaseV1;
  readonly #isHeadSatisfied: Rfc64PublicCatalogHeadSatisfactionCheckV1;
  readonly #maxConcurrent: number;
  readonly #maxQueue: number;
  readonly #maxAttempts: number;
  readonly #maxProvidersPerHead: number;
  readonly #retryBackoffMs: number;
  readonly #onHeadApplied?: Rfc64PublicCatalogReceiverOptionsV1['onHeadApplied'];
  readonly #onNotFound?: Rfc64PublicCatalogReceiverOptionsV1['onNotFound'];
  readonly #onTerminalEvent?: Rfc64PublicCatalogReceiverOptionsV1['onTerminalEvent'];
  readonly #onAttemptStart?: Rfc64PublicCatalogReceiverOptionsV1['onAttemptStart'];
  readonly #onReconciliationAttemptStart?:
    Rfc64PublicCatalogReceiverOptionsV1['onReconciliationAttemptStart'];
  readonly #onReconciliationAttemptSuccess?:
    Rfc64PublicCatalogReceiverOptionsV1['onReconciliationAttemptSuccess'];
  readonly #onReconciliationAttemptEnd?:
    Rfc64PublicCatalogReceiverOptionsV1['onReconciliationAttemptEnd'];
  readonly #onVerifiedCurrentHeadTargetLifecycleEvent?:
    Rfc64PublicCatalogReceiverOptionsV1['onVerifiedCurrentHeadTargetLifecycleEvent'];
  readonly #onError?: Rfc64PublicCatalogReceiverOptionsV1['onError'];

  /** Every exact head and its queued/deferred/terminal task lifecycle. */
  readonly #tasks: Rfc64ReceiverTaskLifecycleV1<ReceiverTaskV1>;
  readonly #applyPace: Rfc64CatalogApplyPaceV1 | undefined;
  /** Execution promises only; task state and scope ownership live in #tasks. */
  readonly #active = new Set<Promise<void>>();
  readonly #closing = new AbortController();
  #closed = false;
  #idleWaiters: ReceiverIdleWaiterV1[] = [];

  readonly #admissionDeferralMs: number;
  readonly #maxAdmissionDeferrals: number;
  readonly #isDeferrableError: (error: unknown) => boolean;
  #isolatedCompletionSequence = 0;
  #verifiedCurrentHeadTargetSequence = 0;

  #scheduled = 0;
  #admissionDeferred = 0;
  #restsEnded = 0;
  #restsEndedForWaiter = 0;
  #dedupedInFlight = 0;
  #dedupedAlreadyApplied = 0;
  #applied = 0;
  #stagedOnly = 0;
  #notFound = 0;
  #failed = 0;
  #droppedQueueFull = 0;
  #droppedProviders = 0;
  #supersededQueued = 0;
  #preemptedActive = 0;
  #providerAttempts = 0;
  #providerSwitches = 0;
  #providerSuccesses = 0;
  #providerBackoffMs = 0;

  constructor(
    reconciler: Rfc64PublicCatalogReceiverReconcilerV1,
    options: Rfc64PublicCatalogReceiverOptionsV1 = {},
  ) {
    const normalizedReconciler = normalizeRfc64PublicCatalogReceiverReconcilerV1(reconciler);
    this.#reconciler = normalizedReconciler;
    this.#isHeadSatisfied = normalizedReconciler.isHeadSatisfied;
    this.#applyPace = options.applyPace;
    this.#tasks = new Rfc64ReceiverTaskLifecycleV1<ReceiverTaskV1>(
      (task, result) => this.#observeTaskSettlement(task, result),
      options.applyPace,
    );
    this.#applyPace?.onRestOver((contextGraphId) => {
      if (this.#tasks.nextTurn(contextGraphId)) this.#restsEnded += 1;
      this.#pump();
    });
    this.#maxConcurrent = rfc64ReceiverPositiveIntV1(
      options.maxConcurrent,
      DEFAULTS.maxConcurrent,
    );
    this.#maxQueue = rfc64ReceiverPositiveIntV1(options.maxQueue, DEFAULTS.maxQueue);
    this.#maxAttempts = rfc64ReceiverPositiveIntV1(
      options.maxAttempts,
      DEFAULTS.maxAttempts,
    );
    this.#maxProvidersPerHead = rfc64ReceiverPositiveIntV1(
      options.maxProvidersPerHead,
      DEFAULTS.maxProvidersPerHead,
    );
    this.#retryBackoffMs = rfc64ReceiverNonNegativeIntV1(
      options.retryBackoffMs,
      DEFAULTS.retryBackoffMs,
    );
    this.#admissionDeferralMs = rfc64ReceiverNonNegativeIntV1(
      options.admissionDeferralMs,
      DEFAULTS.admissionDeferralMs,
    );
    this.#maxAdmissionDeferrals = rfc64ReceiverPositiveIntV1(
      options.maxAdmissionDeferrals,
      DEFAULTS.maxAdmissionDeferrals,
    );
    this.#isDeferrableError = options.isDeferrableError ?? DEFAULT_DEFERRABLE_ERROR;
    this.#onHeadApplied = options.onHeadApplied;
    this.#onNotFound = options.onNotFound;
    this.#onTerminalEvent = options.onTerminalEvent;
    this.#onAttemptStart = options.onAttemptStart;
    this.#onReconciliationAttemptStart = options.onReconciliationAttemptStart;
    this.#onReconciliationAttemptSuccess = options.onReconciliationAttemptSuccess;
    this.#onReconciliationAttemptEnd = options.onReconciliationAttemptEnd;
    this.#onVerifiedCurrentHeadTargetLifecycleEvent =
      normalizeVerifiedCurrentHeadTargetLifecycleObserverV1(options);
    this.#onError = options.onError;
  }

  /**
   * Enqueue an announced head for reconciliation. Non-blocking and synchronous:
   * it never awaits network or storage work, so the ACK path is not stalled.
   * Duplicate heads contribute alternate providers instead of creating a second
   * semantic writer.
   */
  schedule(
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    remotePeerId: string,
  ): void {
    this.scheduleMany([{ announcement, remotePeerId }]);
  }

  /**
   * True while this receiver admits work and holds no queued, deferred, or
   * running ambient task for this exact head: scheduling it now could only
   * start a new task, never add a provider or a fresh hint to existing work.
   */
  hasNoPendingTaskForHead(announcement: Rfc64PublicCatalogHeadAnnouncementV1): boolean {
    return !this.#closed
      && this.#tasks.pending(rfc64ReceiverHeadKeyV1(announcement)) === undefined;
  }

  /** Whether a background pull of this scope's current head has to wait for its graph's rest. */
  holdsBackgroundPull(scope: Parameters<typeof rfc64ReceiverCatalogScopeKeyV1>[0]): boolean {
    return this.#tasks.holdsBackgroundPull(rfc64ReceiverCatalogScopeKeyV1(scope));
  }

  /** Atomically retain all discovered providers before the first fetch starts. */
  scheduleMany(
    inputs: readonly Readonly<{
      announcement: Rfc64PublicCatalogHeadAnnouncementV1;
      remotePeerId: string;
    }>[],
  ): void {
    this.#scheduleMany(inputs);
  }

  /** Schedule one exact head and await that task's result, not global idleness. */
  scheduleManyAndWait(
    inputs: readonly Readonly<{
      announcement: Rfc64PublicCatalogHeadAnnouncementV1;
      remotePeerId: string;
    }>[],
  ): Promise<Rfc64PublicCatalogReceiverCompletionV1> {
    if (inputs.length === 0) {
      throw new TypeError('RFC-64 receiver completion requires at least one provider');
    }
    const firstKey = rfc64ReceiverHeadKeyV1(inputs[0]!.announcement);
    if (inputs.some(({ announcement }) => rfc64ReceiverHeadKeyV1(announcement) !== firstKey)) {
      throw new TypeError('RFC-64 receiver completion inputs must name one exact head');
    }
    const exactProviderKeys = new Set(inputs.map(({ announcement, remotePeerId }) => (
      rfc64ReceiverProviderContextKeyV1(remotePeerId, announcement)
    )));
    if (exactProviderKeys.size !== inputs.length) {
      throw new TypeError('RFC-64 receiver completion providers must be distinct');
    }
    // Explicit synchronization owns an immutable request-scoped provider set.
    // Ambient hints keep their configurable per-head cap and coalescing; an
    // awaited failover request must retain every provider already validated by
    // the service, even when maxProvidersPerHead is lower.
    return new Promise((resolve) => this.#scheduleIsolatedCompletion(
      inputs,
      resolve,
      'isolated',
    ));
  }

  /**
   * Await a head already discovered, fetched by exact digest, and verified by
   * the catalog service as the current head for its chain-bound scope.
   *
   * Unlike an ambient announcement, this authenticated recovery task may move
   * ahead of older queued heads in the same scope. If it becomes durable, only
   * strictly older ambient work is then retired. A failed jump leaves the
   * history queue intact so monotonic reconciliation can still proceed.
   */
  scheduleVerifiedCurrentHeadAndWait(
    inputs: readonly Readonly<{
      announcement: Rfc64PublicCatalogHeadAnnouncementV1;
      remotePeerId: string;
    }>[],
  ): Promise<Rfc64PublicCatalogReceiverCompletionV1> {
    if (inputs.length === 0) {
      throw new TypeError('RFC-64 verified current-head completion requires at least one provider');
    }
    const firstKey = rfc64ReceiverHeadKeyV1(inputs[0]!.announcement);
    if (inputs.some(({ announcement }) => rfc64ReceiverHeadKeyV1(announcement) !== firstKey)) {
      throw new TypeError('RFC-64 verified current-head providers must name one exact head');
    }
    const exactProviderKeys = new Set(inputs.map(({ announcement, remotePeerId }) => (
      rfc64ReceiverProviderContextKeyV1(remotePeerId, announcement)
    )));
    if (exactProviderKeys.size !== inputs.length) {
      throw new TypeError('RFC-64 verified current-head providers must be distinct');
    }
    return new Promise((resolve) => this.#scheduleIsolatedCompletion(
      inputs,
      resolve,
      'verified-current-head',
    ));
  }

  #scheduleMany(
    inputs: readonly Readonly<{
      announcement: Rfc64PublicCatalogHeadAnnouncementV1;
      remotePeerId: string;
    }>[],
  ): void {
    if (this.#closed) {
      const observedHeadKeys = new Set<string>();
      for (const { announcement } of inputs) {
        const headKey = rfc64ReceiverHeadKeyV1(announcement);
        if (observedHeadKeys.has(headKey)) continue;
        observedHeadKeys.add(headKey);
        this.#observeCompletion(announcement, 'closed');
      }
      return;
    }
    for (const { announcement, remotePeerId } of inputs) {
      this.#scheduled += 1;
      const key = rfc64ReceiverHeadKeyV1(announcement);
      const candidate = this.#tasks.pending(key);
      const existing = candidate?.cancellation.signal.aborted === true
        ? undefined
        : candidate;
      if (existing !== undefined) {
        this.#dedupedInFlight += 1;
        const providerKey = rfc64ReceiverProviderContextKeyV1(remotePeerId, announcement);
        const provider = existing.providers.get(providerKey);
        if (provider !== undefined) {
          provider.hintRevision += 1n;
        } else {
          if (existing.providers.size >= this.#maxProvidersPerHead) {
            this.#droppedProviders += 1;
            continue;
          }
          existing.providers.set(providerKey, {
            key: providerKey,
            peerId: remotePeerId,
            announcement,
            hintRevision: 1n,
          });
        }
        existing.revision += 1n;
        continue;
      }
      if (!this.#hasAdmissionCapacity()) {
        this.#droppedQueueFull += 1;
        this.#observeCompletion(announcement, 'dropped');
        continue;
      }
      this.#safeNotify(() => this.#onAttemptStart?.(announcement));
      const task = this.#createTask(
        [{ announcement, remotePeerId }],
        'ambient',
        key,
      );
      this.#tasks.schedule(task);
    }
    // A full queue drops the newest hint: resting heads never fill more than half of it.
    if (this.#tasks.queuedCount * 2 > this.#maxQueue) this.#tasks.endRest();
    this.#pump();
  }

  /**
   * Single validated construction boundary for every scheduler task class.
   * After this point catalogVersion is numeric, the provider set names one
   * exact head, and placement/supersession behavior is an explicit policy.
   */
  #createTask(
    inputs: readonly Readonly<{
      announcement: Rfc64PublicCatalogHeadAnnouncementV1;
      remotePeerId: string;
    }>[],
    schedulingClass: Rfc64ReceiverSchedulingClassV1,
    key: string,
    completion?: (result: Rfc64PublicCatalogReceiverCompletionV1) => void,
  ): ReceiverTaskV1 {
    const first = inputs[0];
    if (first === undefined) {
      throw new TypeError('RFC-64 receiver task requires at least one provider');
    }
    const exactHeadKey = rfc64ReceiverHeadKeyV1(first.announcement);
    const providers = new Map<string, ReceiverProviderV1>();
    for (const { announcement, remotePeerId } of inputs) {
      if (rfc64ReceiverHeadKeyV1(announcement) !== exactHeadKey) {
        throw new TypeError('RFC-64 receiver task providers must name one exact head');
      }
      const providerKey = rfc64ReceiverProviderContextKeyV1(remotePeerId, announcement);
      if (providers.has(providerKey)) {
        throw new TypeError('RFC-64 receiver task providers must be distinct');
      }
      providers.set(providerKey, {
        key: providerKey,
        peerId: remotePeerId,
        announcement,
        hintRevision: 1n,
      });
    }
    return {
      key,
      scopeKey: rfc64ReceiverCatalogScopeKeyV1(first.announcement),
      contextGraphId: first.announcement.contextGraphId,
      authorAddress: first.announcement.authorAddress,
      catalogVersion: parseCatalogVersionV1(first.announcement.catalogVersion),
      schedulingPolicy: rfc64ReceiverSchedulingPolicyV1(schedulingClass),
      cancellation: new AbortController(),
      revision: 1n,
      providers,
      ...(completion === undefined ? {} : { completionWaiters: [completion] }),
    };
  }

  /**
   * Keep an explicit synchronization request on exactly its caller-supplied
   * providers when process-wide work for the same head already contains an
   * ambient provider. The shared scope lock still prevents two semantic
   * writers; the isolated task therefore observes `already-applied` when the
   * earlier task wins, but it can never report that ambient peer as its own
   * applied provider.
   */
  #scheduleIsolatedCompletion(
    inputs: readonly Readonly<{
      announcement: Rfc64PublicCatalogHeadAnnouncementV1;
      remotePeerId: string;
    }>[],
    completion: (result: Rfc64PublicCatalogReceiverCompletionV1) => void,
    schedulingClass: Exclude<Rfc64ReceiverSchedulingClassV1, 'ambient'>,
  ): void {
    // An awaited request can arrive after discovery has completed but after
    // service shutdown closed the receiver. A closed receiver never pumps its
    // queue, so resolve at the scheduling boundary instead of enqueuing a
    // completion that can never settle.
    if (this.#closed) {
      this.#observeCompletion(inputs[0]!.announcement, 'closed');
      completion(createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'closed',
        providerAttempts: 0,
      }));
      return;
    }
    this.#scheduled += inputs.length;
    const first = inputs[0]!;
    let evictedAmbient = false;
    if (
      schedulingClass === 'verified-current-head'
      && !this.#hasAdmissionCapacity()
    ) {
      // Public ambient hints must not starve an exact head that crossed
      // current-head discovery, exact fetch, signature, scope, and authority
      // verification. If the queue itself is full, evicting deferred work
      // cannot admit the verified task, so prefer one queued ambient. When
      // only the total pending bound is full, queued or deferred ambient work
      // may release capacity. Never evict active or other explicit work.
      const finalizeAmbient = this.#tasks.queuedCount >= this.#maxQueue
        ? this.#tasks.finalizeOneQueuedWhere.bind(this.#tasks)
        : this.#tasks.finalizeOneNonRunningWhere.bind(this.#tasks);
      evictedAmbient = finalizeAmbient(
        (task) => task.schedulingPolicy.schedulingClass === 'ambient',
        (task) => createRfc64PublicCatalogReceiverCompletionV1({
          outcome: 'dropped',
          providerAttempts: task.providerAttempts ?? 0,
        }),
        (waiter) => this.#safeNotify(waiter),
      );
      if (evictedAmbient) this.#droppedQueueFull += 1;
    }
    if (!this.#hasAdmissionCapacity()) {
      this.#droppedQueueFull += 1;
      if (schedulingClass === 'verified-current-head') {
        this.#observeVerifiedCurrentHeadTargetLifecycle({
          kind: 'admission-result',
          result: 'rejected',
          announcement: first.announcement,
          outcome: 'dropped',
        });
      }
      this.#observeCompletion(first.announcement, 'dropped');
      completion(createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'dropped',
        providerAttempts: 0,
      }));
      // Requeued deferrals can leave the queue over its bound, so one eviction
      // does not always buy admission; the evicted graph may be idle regardless.
      if (evictedAmbient) this.#settleIdleWaiters();
      return;
    }
    this.#safeNotify(() => this.#onAttemptStart?.(first.announcement));
    const task = this.#createTask(
      inputs,
      schedulingClass,
      `${rfc64ReceiverHeadKeyV1(first.announcement)}\nexplicit-provider-set:${
        ++this.#isolatedCompletionSequence
      }`,
      completion,
    );
    this.#preemptSupersededActiveAmbientHead(task);
    this.#tasks.schedule(task);
    if (schedulingClass === 'verified-current-head') {
      task.verifiedCurrentHeadTargetAccepted = true;
      task.verifiedCurrentHeadTargetToken = ++this.#verifiedCurrentHeadTargetSequence;
      this.#observeVerifiedCurrentHeadTargetLifecycle({
        kind: 'admission-result',
        result: 'accepted',
        announcement: first.announcement,
        targetToken: task.verifiedCurrentHeadTargetToken,
      });
    }
    this.#pump();
    // The evicted ambient task can belong to ANY context graph and may have
    // been that graph's last one. Settle only now that the admitted task is
    // scheduled: evicting and admitting within one graph must not wake its
    // waiter in the gap between the two.
    if (evictedAmbient) this.#settleIdleWaiters();
  }

  /** Resolve once no work is queued or in-flight; heads that come later and rest don't count. */
  whenIdle(): Promise<void> {
    this.#endRestsForWaiter();
    return this.#whenIdle(() => this.#tasks.isIdle);
  }

  /**
   * Resolve once ONE context graph has no work queued, deferred, or in-flight,
   * without waiting for other context graphs to drain theirs. Scoped is not
   * unqueued: this graph's own tasks still take their turn in the shared FIFO
   * queue and slot pool, so other graphs' work ahead of them delays this too.
   */
  whenIdleForContextGraph(
    contextGraphId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted !== true) this.#endRestsForWaiter(contextGraphId);
    return this.#whenIdle(
      () => this.#tasks.isIdleForContextGraph(contextGraphId),
      signal,
    );
  }

  #endRestsForWaiter(contextGraphId?: string): void {
    const ended = this.#tasks.endRestsForWaiter(contextGraphId);
    this.#restsEndedForWaiter += ended;
    if (ended > 0) this.#pump();
  }

  #whenIdle(isIdle: () => boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (isIdle()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let waiter!: ReceiverIdleWaiterV1;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = this.#idleWaiters.indexOf(waiter);
        if (index >= 0) this.#idleWaiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
        reject(signal?.reason ?? new DOMException(
          'RFC-64 receiver idle wait aborted',
          'AbortError',
        ));
      };
      waiter = { isIdle, resolve: finish };
      this.#idleWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  /** Fence queued, deferred, and active work for one no-longer-selected CG. */
  cancelContextGraph(contextGraphId: string): void {
    this.#applyPace?.forget(contextGraphId);
    this.#tasks.cancelContextGraph(
      contextGraphId,
      new Error(`RFC-64 receiver selection inactive for ${contextGraphId}`),
      (task) => createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'closed',
        providerAttempts: task.providerAttempts ?? 0,
      }),
      (waiter) => this.#safeNotify(waiter),
    );
    // Unconditional: this context graph's queued and deferred tasks are gone
    // even when the node as a whole is still busy, and a scoped waiter for it
    // must not outlive them. Running tasks are only aborted here; they leave
    // through their run's `.finally`, which settles again.
    this.#settleIdleWaiters();
  }

  /**
   * Stop accepting hints, abort in-flight fetch retries, and await every
   * in-flight chain so no durable stage write races the control store close.
   */
  async close(): Promise<void> {
    if (this.#closed) {
      await Promise.allSettled([...this.#active]);
      return;
    }
    this.#closed = true;
    this.#applyPace?.close();
    this.#tasks.abortAll(new Error('RFC-64 public catalog receiver closing'));
    this.#tasks.clearDeferredTimers();
    this.#finalizeNonRunningAsClosed();
    this.#closing.abort(new Error('RFC-64 public catalog receiver closing'));
    await Promise.allSettled([...this.#active]);
    // A run whose `.then` had already deferred or requeued its task was still
    // `running` when the fence above ran, so that pass skipped it; its timer is
    // cleared and a closed receiver never pumps, so nothing else would finalize
    // it. Sweep again now that every run has drained.
    this.#finalizeNonRunningAsClosed();
    // Only now has every task settled, so per-waiter evaluation releases all
    // waiters, scoped or not. That matters: the graceful-close fence awaits
    // this same wait, and a waiter left parked here would hang shutdown.
    this.#settleIdleWaiters();
  }

  #finalizeNonRunningAsClosed(): void {
    this.#tasks.finalizeNonRunning(
      (task) => createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'closed',
        providerAttempts: task.providerAttempts ?? 0,
      }),
      (waiter) => this.#safeNotify(waiter),
    );
  }

  stats(): Rfc64PublicCatalogReceiverStatsV1 {
    return Object.freeze({
      scheduled: this.#scheduled,
      dedupedInFlight: this.#dedupedInFlight,
      dedupedAlreadyApplied: this.#dedupedAlreadyApplied,
      applied: this.#applied,
      stagedOnly: this.#stagedOnly,
      notFound: this.#notFound,
      failed: this.#failed,
      droppedQueueFull: this.#droppedQueueFull,
      droppedProviders: this.#droppedProviders,
      supersededQueued: this.#supersededQueued,
      preemptedActive: this.#preemptedActive,
      admissionDeferred: this.#admissionDeferred,
      deferred: this.#tasks.deferredCount,
      restsEnded: this.#restsEnded,
      restsEndedForWaiter: this.#restsEndedForWaiter,
      inFlight: this.#tasks.activeCount,
      queued: this.#tasks.queuedCount,
      providerAttempts: this.#providerAttempts,
      providerSwitches: this.#providerSwitches,
      providerSuccesses: this.#providerSuccesses,
      providerBackoffMs: this.#providerBackoffMs,
    });
  }

  #pump(): void {
    while (
      !this.#closed
      && this.#tasks.activeCount < this.#maxConcurrent
      && this.#tasks.queuedCount > 0
    ) {
      const task = this.#tasks.takeNextRunnable();
      if (task === undefined) return;
      if (task.cancellation.signal.aborted) {
        this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
          outcome: 'closed',
          providerAttempts: task.providerAttempts ?? 0,
        }));
        continue;
      }
      this.#tasks.begin(task);
      const run = this.#runTask(task).then((outcome) => {
        // A deferral releases the concurrency slot AND the semantic scope lock
        // before waiting, and keeps the pending key so a duplicate announcement
        // still dedupes onto this task instead of creating a second writer.
        if (
          outcome.kind === 'defer-admission'
          && !this.#closed
          && !task.cancellation.signal.aborted
        ) {
          this.#scheduleAdmissionRetry(task);
          return;
        }
        if (
          !this.#closed
          && 'taskRevision' in outcome
          && outcome.taskRevision !== task.revision
        ) {
          // `#runTask` chose a non-durable terminal result, then `schedule`
          // accepted a fresher hint before this completion continuation ran.
          // Keep the pending key and put the mutated task back through the
          // scheduler instead of deleting the accepted observation.
          if (!this.#tasks.requeue(task)) {
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'closed',
              providerAttempts: task.providerAttempts ?? 0,
            }));
          }
          return;
        }
        switch (outcome.kind) {
          case 'already-applied':
            this.#dedupedAlreadyApplied += 1;
            this.#retireSupersededAmbientHeads(task);
            this.#finishSuccessfulReconciliationAttempt(task, outcome.announcement);
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'already-applied',
              providerAttempts: task.providerAttempts ?? 0,
            }));
            break;
          case 'applied':
            this.#applied += 1;
            this.#providerSuccesses += 1;
            this.#retireSupersededAmbientHeads(task);
            this.#safeNotify(() => this.#onHeadApplied?.(
              outcome.announcement,
              outcome.peerId,
            ));
            this.#finishSuccessfulReconciliationAttempt(task, outcome.announcement);
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'applied',
              appliedProviderPeerId: outcome.peerId,
              providerAttempts: task.providerAttempts ?? 0,
            }));
            break;
          case 'staged-only':
            this.#stagedOnly += 1;
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'staged-only',
              providerAttempts: task.providerAttempts ?? 0,
            }));
            break;
          case 'not-found': {
            this.#notFound += 1;
            const firstProvider = task.providers.values().next().value;
            if (firstProvider !== undefined) {
              this.#safeNotify(() => this.#onNotFound?.(
                firstProvider.announcement,
                task.providerAttempts ?? 0,
                task.providers.size,
              ));
            }
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'not-found',
              providerAttempts: task.providerAttempts ?? 0,
            }));
            break;
          }
          case 'failed':
            this.#failed += 1;
            this.#safeNotify(() => this.#onError?.(
              outcome.announcement,
              outcome.error,
              task.reconciliationAttemptToken ?? null,
            ));
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'failed',
              providerAttempts: task.providerAttempts ?? 0,
              error: outcome.error,
            }));
            break;
          case 'aborted':
          case 'defer-admission':
            this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
              outcome: 'closed',
              providerAttempts: task.providerAttempts ?? 0,
            }));
            break;
        }
      }).finally(() => {
        this.#tasks.finishRunning(task);
        this.#active.delete(run);
        if (!this.#closed) this.#pump();
        this.#settleIdleWaiters();
      });
      this.#active.add(run);
    }
  }

  /**
   * Re-queue a task whose chain lane was busy, after a bounded delay.
   *
   * Detached on purpose: the receiver slot and the per-scope semantic lock are
   * already released by the time this runs, so waiting here costs no capacity.
   * The counter bounds it so a permanently wedged lane degrades into a normal
   * failure instead of looping forever.
   */
  #scheduleAdmissionRetry(task: ReceiverTaskV1): void {
    task.admissionDeferrals = (task.admissionDeferrals ?? 0) + 1;
    this.#admissionDeferred += 1;
    if (task.admissionDeferrals > this.#maxAdmissionDeferrals) {
      this.#failed += 1;
      const firstProvider = task.providers.values().next().value;
      this.#safeNotify(() => this.#onError?.(
        firstProvider!.announcement,
        new Error('RFC-64 receiver gave up waiting for the finalized chain-read lane'),
        task.reconciliationAttemptToken ?? null,
      ));
      this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'failed',
        providerAttempts: task.providerAttempts ?? 0,
        error: new Error('RFC-64 receiver gave up waiting for the finalized chain-read lane'),
      }));
      // No settle here: this only runs from the run's `.then`, where the task
      // is still active, and that run's `.finally` settles right after.
      return;
    }
    // Registered BEFORE the timer is armed: between these two statements the
    // task must never be invisible to the idle predicate.
    if (!this.#tasks.defer(task, this.#admissionDeferralMs, () => {
      if (
        this.#closed
        || this.#closing.signal.aborted
        || task.cancellation.signal.aborted
      ) {
        this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
          outcome: 'closed',
          providerAttempts: task.providerAttempts ?? 0,
        }));
        this.#settleIdleWaiters();
        return;
      }
      if (this.#tasks.requeue(task)) this.#pump();
    })) {
      this.#finishTask(task, createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'closed',
        providerAttempts: task.providerAttempts ?? 0,
      }));
      return;
    }
  }

  async #runTask(task: ReceiverTaskV1): Promise<ReceiverTaskOutcomeV1> {
    this.#beginReconciliationAttempt(task);
    // Resumed, not reset: see `ReceiverTaskV1.attemptsByProvider`.
    const notFoundProviderRevisions = (
      task.notFoundProviderRevisions ??= new Map<string, bigint>()
    );
    const attemptsByProvider = (task.attemptsByProvider ??= new Map<string, number>());
    const terminalFailuresByProvider = (
      task.terminalFailuresByProvider ??= new Map<
        string,
        Rfc64CatalogProviderTerminalFailureV1
      >()
    );
    let providerCursor = task.providerCursor ?? 0;
    while (true) {
      if (this.#closing.signal.aborted || task.cancellation.signal.aborted) {
        return { kind: 'aborted' };
      }
      const providers = [...task.providers.values()];
      const selection = nextEligibleProvider(
        providers,
        notFoundProviderRevisions,
        attemptsByProvider,
        this.#maxAttempts,
        providerCursor,
      );
      if (selection === null) {
        if (
          providers.length > 0
          && providers.every(
            (provider) => notFoundProviderRevisions.get(provider.key)
              === provider.hintRevision,
          )
        ) {
          return { kind: 'not-found', taskRevision: task.revision };
        }
        return {
          kind: 'failed',
          taskRevision: task.revision,
          announcement: providers[0]!.announcement,
          error: terminalFailuresByProvider.size > 0
            ? providerFailureV1(providers.length, terminalFailuresByProvider)
            : new Error(
              'RFC-64 receiver exhausted the per-provider attempt budget before '
              + 'reconciling the latest accepted provider hint',
            ),
        };
      }
      const { provider, nextCursor } = selection;
      providerCursor = nextCursor;
      task.providerCursor = nextCursor;
      const hintRevision = provider.hintRevision;
      const providerAttempt = (attemptsByProvider.get(provider.key) ?? 0) + 1;
      attemptsByProvider.set(provider.key, providerAttempt);
      const recordProviderAttempt = () => {
        this.#providerAttempts += 1;
        task.providerAttempts = (task.providerAttempts ?? 0) + 1;
        if (task.lastProviderKey !== undefined && task.lastProviderKey !== provider.key) {
          this.#providerSwitches += 1;
        }
        task.lastProviderKey = provider.key;
      };
      try {
        if (await this.#isHeadSatisfied(provider.announcement)) {
          recordProviderAttempt();
          return { kind: 'already-applied', announcement: provider.announcement };
        }
        // Applying a list holds up the shares of its graph. So only the first list of an author since
        // the start is fetched in one go; the ones after it leave the shares time between them.
        const fetching = this.#tasks.hasSettled(task.scopeKey) ? outsideCatalogExchange : withCatalogExchange;
        const result = await fetching(async () => this.#reconciler.reconcileHead(
          provider.peerId,
          provider.announcement,
          task.cancellation.signal,
        ));
        if (task.cancellation.signal.aborted) return { kind: 'aborted' };
        recordProviderAttempt();
        if (result === 'not-found') {
          terminalFailuresByProvider.delete(provider.key);
          notFoundProviderRevisions.set(provider.key, hintRevision);
          continue;
        }
        if (result === 'staged-only') {
          return { kind: 'staged-only', taskRevision: task.revision };
        }
        return {
          kind: 'applied',
          announcement: provider.announcement,
          peerId: provider.peerId,
        };
      } catch (error) {
        if (this.#closing.signal.aborted || task.cancellation.signal.aborted) {
          return { kind: 'aborted' };
        }
        if (this.#isDeferrableError(error)) {
          // Not this head's fault and not this provider's fault: roll back ONLY
          // this attempt and let the task wait for the lane outside the slot.
          // Every other provider's tally survives on the task, so contention
          // cannot launder a provider back to a full attempt budget.
          if (providerAttempt <= 1) attemptsByProvider.delete(provider.key);
          else attemptsByProvider.set(provider.key, providerAttempt - 1);
          return { kind: 'defer-admission' };
        }
        recordProviderAttempt();
        terminalFailuresByProvider.set(provider.key, Object.freeze({
          providerPeerId: provider.peerId,
          error,
        }));
        if (this.#closing.signal.aborted || task.cancellation.signal.aborted) {
          return { kind: 'aborted' };
        }
        await this.#backoff(providerAttempt - 1, task.cancellation.signal);
      }
    }
  }

  #backoff(attempt: number, signal: AbortSignal): Promise<void> {
    const delay = this.#retryBackoffMs * 2 ** attempt;
    if (delay <= 0) return Promise.resolve();
    this.#providerBackoffMs += delay;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delay);
      (timer as { unref?: () => void }).unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #safeNotify(fn: () => void): void {
    try {
      fn();
    } catch {
      // Observer callbacks must never break the scheduler.
    }
  }

  #beginReconciliationAttempt(task: ReceiverTaskV1): void {
    if (task.reconciliationAttemptStarted === true) return;
    task.reconciliationAttemptStarted = true;
    const firstProvider = task.providers.values().next().value;
    try {
      task.reconciliationAttemptToken =
        this.#onReconciliationAttemptStart?.(firstProvider!.announcement) ?? null;
    } catch {
      task.reconciliationAttemptToken = null;
    }
  }

  #finishSuccessfulReconciliationAttempt(
    task: ReceiverTaskV1,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
  ): void {
    const token = task.reconciliationAttemptToken;
    if (token === undefined || token === null) return;
    this.#safeNotify(() => this.#onReconciliationAttemptSuccess?.(announcement, token));
  }

  #retireSupersededAmbientHeads(appliedTask: ReceiverTaskV1): void {
    const appliedVersion = appliedTask.catalogVersion;
    if (!appliedTask.schedulingPolicy.retiresOlderAmbientAfterDurableSuccess) {
      return;
    }
    this.#supersededQueued += this.#tasks.finalizeNonRunningWhere(
      (candidate) => (
        candidate.schedulingPolicy.schedulingClass === 'ambient'
        && candidate.scopeKey === appliedTask.scopeKey
        && candidate.catalogVersion < appliedVersion
      ),
      (candidate) => createRfc64PublicCatalogReceiverCompletionV1({
        outcome: 'closed',
        providerAttempts: candidate.providerAttempts ?? 0,
      }),
      (waiter) => this.#safeNotify(waiter),
    );
  }

  /**
   * The admission half of the version-dominance rule over ambient work; the
   * durable-success half is {@link #retireSupersededAmbientHeads}. Both are
   * declared as policy data (`preemptsOlderActiveAmbient`,
   * `retiresOlderAmbientAfterDurableSuccess`) and hold only for
   * `verified-current-head`. A verified current head must not wait behind a
   * strictly older ambient task that is merely slow (iterating unreachable
   * providers): placement alone only reorders the queue, while the scope lock
   * is held by the ACTIVE task, so abort it. Its run returns `aborted` and
   * settles as `closed`, releasing the scope so the pump can start the
   * verified task. Equal or newer active work, and every non-ambient class,
   * is never preempted.
   *
   * Unlike retirement this fires at admission, before the verified head is
   * known to succeed, so a nearly finished older reconcile can be discarded
   * for a head that then fails. That trade is deliberate: the admitted head
   * passed exact fetch, signature, scope and authority verification and is
   * strictly newer, so the aborted head is stale by construction;
   * `reconcileHead` is idempotent by contract, so an aborted run leaves
   * nothing a later run cannot redo; and the caller that admitted the
   * verified head owns its retry (the bounded announced-head re-pull for the
   * acceleration lane), while the older head stays reachable via replay.
   *
   * The preempted task settles as `closed`, the same outcome as receiver
   * shutdown or CG deactivation, and its abort reason is not carried into
   * the completion, so terminal-event consumers cannot tell the two apart;
   * `preemptedActive` is the discriminating counter. A dedicated outcome
   * would widen the completion type observability records and is left for a
   * follow-up.
   */
  #preemptSupersededActiveAmbientHead(admittedTask: ReceiverTaskV1): void {
    if (!admittedTask.schedulingPolicy.preemptsOlderActiveAmbient) return;
    const active = this.#tasks.activeForScope(admittedTask.scopeKey);
    if (
      active === undefined
      || active.schedulingPolicy.schedulingClass !== 'ambient'
      || active.cancellation.signal.aborted
      || active.catalogVersion >= admittedTask.catalogVersion
    ) return;
    this.#preemptedActive += 1;
    active.cancellation.abort(new Error(
      'RFC-64 receiver preempted an older active ambient head for a verified current head',
    ));
  }

  #finishTask(
    task: ReceiverTaskV1,
    result: Rfc64PublicCatalogReceiverCompletionV1,
  ): void {
    this.#tasks.finalize(
      task,
      result,
      (waiter) => this.#safeNotify(waiter),
    );
  }

  #observeCompletion(
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    outcome: Rfc64PublicCatalogReceiverCompletionV1['outcome'],
  ): void {
    this.#safeNotify(() => this.#onTerminalEvent?.({
      kind: 'receiver-completed',
      announcement,
      outcome,
    }));
  }

  /** Single terminal hook for every accepted task lifecycle. */
  #observeTaskSettlement(
    task: ReceiverTaskV1,
    result: Rfc64PublicCatalogReceiverCompletionV1,
  ): void {
    const firstProvider = task.providers.values().next().value;
    if (firstProvider !== undefined) {
      this.#observeCompletion(firstProvider.announcement, result.outcome);
    }
    this.#settleVerifiedCurrentHeadTarget(task, result.outcome);
    this.#finishReconciliationAttempt(task);
  }

  #settleVerifiedCurrentHeadTarget(
    task: ReceiverTaskV1,
    outcome: Rfc64PublicCatalogReceiverCompletionV1['outcome'],
  ): void {
    if (
      task.schedulingPolicy.schedulingClass !== 'verified-current-head'
      || task.verifiedCurrentHeadTargetAccepted !== true
      || task.verifiedCurrentHeadTargetSettled === true
    ) return;
    task.verifiedCurrentHeadTargetSettled = true;
    const targetToken = task.verifiedCurrentHeadTargetToken;
    if (targetToken === undefined) return;
    const firstProvider = task.providers.values().next().value;
    if (firstProvider === undefined) return;
    this.#observeVerifiedCurrentHeadTargetLifecycle({
      kind: 'settled',
      announcement: firstProvider.announcement,
      targetToken,
      attemptToken: task.reconciliationAttemptToken ?? null,
      outcome,
    });
  }

  #observeVerifiedCurrentHeadTargetLifecycle(
    event: Rfc64VerifiedCurrentHeadTargetLifecycleEventV1,
  ): void {
    this.#safeNotify(() => this.#onVerifiedCurrentHeadTargetLifecycleEvent?.(event));
  }

  #finishReconciliationAttempt(task: ReceiverTaskV1): void {
    if (task.reconciliationAttemptEnded === true) return;
    task.reconciliationAttemptEnded = true;
    const token = task.reconciliationAttemptToken;
    if (token === undefined || token === null) return;
    const firstProvider = task.providers.values().next().value;
    if (firstProvider === undefined) return;
    this.#safeNotify(() => this.#onReconciliationAttemptEnd?.(
      firstProvider.announcement,
      token,
    ));
  }

  #hasAdmissionCapacity(): boolean {
    return this.#tasks.queuedCount < this.#maxQueue
      && this.#tasks.pendingCount < this.#maxQueue + this.#maxConcurrent;
  }

  /**
   * Wake every waiter whose OWN scope has gone idle. Global waiters still wait
   * for global idle; a waiter scoped to one context graph wakes as soon as that
   * graph's work has drained, even while other graphs keep the node busy.
   *
   * Call sites run this unconditionally: a task leaving the lifecycle can idle
   * ONE graph while the node stays busy, so "is the node idle?" is no longer a
   * usable shortcut, and a site that skips it strands that graph's waiter
   * until some unrelated run happens to finish.
   */
  #settleIdleWaiters(): void {
    if (this.#idleWaiters.length === 0) return;
    const parked = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const waiter of parked) {
      if (waiter.isIdle()) waiter.resolve();
      else this.#idleWaiters.push(waiter);
    }
  }
}

function parseCatalogVersionV1(value: string): bigint {
  try {
    const version = BigInt(value);
    if (version < 0n) throw new TypeError('catalog version must be non-negative');
    return version;
  } catch (cause) {
    throw new TypeError('validated catalog version must be a non-negative integer', {
      cause,
    });
  }
}

function nextEligibleProvider(
  providers: readonly ReceiverProviderV1[],
  notFoundProviderRevisions: ReadonlyMap<string, bigint>,
  attemptsByProvider: ReadonlyMap<string, number>,
  maxAttempts: number,
  cursor: number,
): { readonly provider: ReceiverProviderV1; readonly nextCursor: number } | null {
  for (let offset = 0; offset < providers.length; offset += 1) {
    const index = (cursor + offset) % providers.length;
    const provider = providers[index];
    const attempts = provider === undefined
      ? maxAttempts
      : attemptsByProvider.get(provider.key) ?? 0;
    if (
      provider !== undefined
      && notFoundProviderRevisions.get(provider.key) !== provider.hintRevision
      && attempts < maxAttempts
    ) {
      // Preserve round-robin order. A provider that just stepped aside for
      // admission contention must not jump ahead of a fresher hint that is
      // next at the cursor merely because its rolled-back attempt count is
      // lower.
      return { provider, nextCursor: cursor + offset + 1 };
    }
  }
  return null;
}

function providerFailureV1(
  attemptedProviderCount: number,
  failuresByProvider: ReadonlyMap<string, Rfc64CatalogProviderTerminalFailureV1>,
): unknown {
  const failures = [...failuresByProvider.values()];
  // Preserve the long-standing single-provider error identity and code.
  if (attemptedProviderCount === 1 && failures.length === 1) return failures[0]!.error;
  return new Rfc64CatalogProviderFailureAggregateV1(attemptedProviderCount, failures);
}
