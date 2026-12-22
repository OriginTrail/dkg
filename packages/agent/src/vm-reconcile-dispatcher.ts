import type { VmRegistrationHints } from './internal/vm-registration-hints.js';
import { VmDispatchSources } from './internal/vm-reconcile-dispatch-work.js';
import type { VmReconcileAdmission, VmReconcileDispatchState, VmReconcileDispatchWork } from './internal/vm-reconcile-dispatch-work.js';
/** Agent-owned admission and scheduling for chain-driven VM reconciliation. */
import { DeferredVmSweeps, type SweepSlice } from './internal/vm-reconcile-deferred-sweeps.js';
import { VmReconcilePauses } from './internal/vm-reconcile-pauses.js';

import {
  VmReconcileLocalAdmissionWait,
  type LocalAdmissionWaitOptions,
} from './internal/vm-reconcile-local-admission-wait.js';
import {
  VmReconcileAbsentTargetBackoff,
  type VmReconcileAbsentTargetBackoffOptions,
} from './internal/vm-reconcile-absent-target-backoff.js';
import { VmReconcileLocalRpcRefusalWindow } from './internal/vm-reconcile-local-rpc-refusal.js';
import type { VmReconcileSweepAdmission } from './internal/vm-reconcile-sweep-admission.js';
import { VmReconcileSweepPlanner } from './internal/vm-reconcile-sweep.js';
import {
  ContextGraphNameAbsentError,
  VmReconcileQueueClosedError,
  VmReconcileQueueFullError,
  type VmReconcileSource, type ContextGraphReconcileResult,
} from './vm-reconcile-service.js';

/**
 * Per-CG, source-aware single-flight scheduling policy for VM reconciliation.
 *
 * Keep an unfinished live obligation separate from the failure hold that
 * throttles immediate nudges. Each key has one prioritized queued source
 * and at most one trailing pass. A periodic pass can satisfy live work.
 * Trigger methods are deliberately fire-and-forget; callers that need a
 * completion boundary must use waitForIdle() explicitly. Agent/API result
 * models and route-facing errors live in `vm-reconcile-service.ts`.
 */
export interface VmReconcileDispatcherOptions {
  /** Internal foreground owner; queued work is retained within the existing bounds. */
  pauses?: VmReconcilePauses;
  concurrency?: number;
  maxPending?: number;
  maxForegroundBurst?: number;
}

export interface VmReconcileSchedulingOptions<T = unknown> extends VmReconcileDispatcherOptions {
  pendingLive?: (result: T) => boolean;
  retainLive?: (key: string) => boolean;
  discoveryBatchSize?: number;
  periodicBoundBatchSize?: number;
  /** How long the sweep's unbound lane leaves a graph the chain does not hold. */
  absentTargetBackoff?: VmReconcileAbsentTargetBackoffOptions;
}

/**
 * Single admission and scheduling policy for chain-driven VM reconciliation.
 *
 * This dispatcher owns per-CG coalescing, live failure holds, pending priority
 * upgrades, global concurrency, overload bounds, foreground fairness, and
 * shutdown. Keeping those decisions in one state machine prevents a CG from
 * looking active to one scheduler while it is only queued in another.
 */
export class VmReconcileDispatcher<T> {
  private readonly pauses: VmReconcilePauses;
  private readonly stopWatchingPauses: () => void;
  private active = 0;
  private queued = 0;
  private sequence = 0;
  private foregroundBurst = 0;
  private periodicCapacityClaims = 0;
  protected closed = false;
  private readonly states = new Map<string, VmReconcileDispatchState<T>>();
  private readonly pending: Array<VmReconcileDispatchWork<T>> = [];
  private readonly idleWaiters = new Set<() => void>();
  private readonly periodicStateWaiters = new Set<() => void>();
  private readonly keyIdleWaiters = new Map<string, Set<() => void>>();
  private readonly concurrency: number;
  private readonly maxPending: number;
  private readonly maxForegroundBurst: number;
  private timerBoundOutstanding = 0;
  private readonly timerBoundOutstandingLimit: number;
  constructor(
    private readonly run: (key: string, source: VmReconcileSource) => Promise<T>,
    private readonly onFailure: (key: string, error: unknown) => void,
    private readonly options: VmReconcileSchedulingOptions<T> = {},
  ) {
    const {
      concurrency = 1,
      maxPending = 256,
      maxForegroundBurst = 8,
    } = options;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new Error(`VM reconcile concurrency must be a positive safe integer, got ${concurrency}`);
    }
    if (!Number.isSafeInteger(maxPending) || maxPending < 1) {
      throw new Error(`VM reconcile maxPending must be a positive safe integer, got ${maxPending}`);
    }
    if (!Number.isSafeInteger(maxForegroundBurst) || maxForegroundBurst < 1) {
      throw new Error(`VM reconcile maxForegroundBurst must be a positive safe integer, got ${maxForegroundBurst}`);
    }
    this.concurrency = concurrency;
    this.maxPending = maxPending;
    this.maxForegroundBurst = maxForegroundBurst;
    this.timerBoundOutstandingLimit = 2 * concurrency;
    this.pauses = options.pauses ?? new VmReconcilePauses();
    this.stopWatchingPauses = this.pauses.onResume(() => {
      this.drain();
      // A sweep can be waiting for admission with no queued work: a paused
      // graph cannot use the immediate-run exception to the reserved slot.
      this.resolvePeriodicStateWaiters();
    });
  }

  /** Enqueue a low-latency chain-event nudge; suppressed until a sweep after failure. */
  triggerLive(key: string): void {
    this.tryDispatchLive(key);
  }

  remember(key: string, discovery?: { block?: number }): void {
    if (this.closed || !this.options.retainLive?.(key)) return;
    const state = this.stateFor(key);
    // Speculation cannot downgrade a real event or pending retry.
    if (!discovery || state.discovery || (!state.liveOwed && state.hold === 'ready' && !this.isInFlight(key))) {
      state.discovery = discovery;
    }
    state.liveOwed = true;
  }

  ready(keys: readonly string[], due: ReadonlySet<string>): string[] {
    const selected = new Set(keys);
    for (const [key, state] of this.states) {
      if (!state.liveOwed || selected.has(key)) continue;
      state.liveOwed = false;
      if (!this.isInFlight(key) && state.hold === 'ready') this.states.delete(key);
    }
    return keys.filter(key => {
      const state = this.states.get(key);
      return !this.isInFlight(key) && (due.has(key) || state?.liveOwed || state?.hold === 'live-blocked');
    });
  }

  /** Only an admitted, idle timer retry can reopen a failed live pass. */
  protected tryDispatchLive(key: string, origin: 'event' | 'timer' | 'deferred' = 'event'): Promise<T> | undefined {
    const existing = this.states.get(key);
    if (existing && origin === 'event') existing.discovery = undefined;
    if (origin === 'event' ? this.states.get(key)?.hold === 'live-blocked' : this.isInFlight(key)) return undefined;
    // A deferred waiter owns the failed pass's hold even if admission is full.
    if (origin === 'deferred') this.releaseLiveHold(key);
    const outcome = this.admit(key, 'live');
    if (!('completion' in outcome)) {
      if (outcome.kind === 'full') this.remember(key, existing?.discovery);
      return undefined;
    }
    // Allow self-continuations. Keep the generation so a fresh failure reinstates the hold.
    if (origin === 'timer') this.stateFor(key).hold = 'ready';
    void outcome.completion.catch(() => undefined);
    return outcome.completion;
  }

  /** A newly established binding is fresh evidence, so its first live nudge must not inherit an old discovery miss. */
  releaseLiveHold(key: string): void {
    const state = this.states.get(key);
    if (!state) return;
    // Record the evidence even while a pass is active. Otherwise that older
    // pass could fail after the rebind and restore the hold over a fresh nudge.
    state.releaseGeneration += 1;
    state.hold = 'ready';
    if (!state.active && !state.pending && !state.trailing && !state.liveOwed) this.states.delete(key);
  }

  /** Enqueue the reliability path; every periodic sweep gets one failure retry. */
  triggerPeriodic(key: string): void {
    void this.dispatch(key, 'periodic').catch(() => undefined);
  }

  /**
   * Attempt periodic admission without hiding bounded-queue overflow.
   *
   * Sweep orchestration retains its round-robin cursor at the first rejected
   * key, so stable iteration order cannot permanently starve the tail. Keep
   * one pending slot for manual/live work until the foreground burst is spent;
   * then a retained sweep can claim that slot. Immediately runnable work and
   * coalescing do not consume either reserve.
   */
  tryTriggerPeriodic(key: string): boolean {
    return this.tryDispatchPeriodic(key) !== undefined;
  }

  /** Periodic admission with its exact completion handle; undefined means no admission. */
  protected tryDispatchPeriodic(key: string): Promise<T> | undefined {
    const outcome = this.admit(key, 'periodic');
    if (!('completion' in outcome)) return undefined;
    void outcome.completion.catch(() => undefined);
    return outcome.completion;
  }

  /** Count only newly admitted timer work; coalesced calls create no backlog. */
  protected tryDispatchPeriodicBoundTimer(key: string): Promise<T> | undefined {
    if (this.timerBoundOutstanding >= this.timerBoundOutstandingLimit) {
      const state = this.states.get(key);
      // Pending/trailing work can coalesce without creating another task.
      if (!state?.pending && !state?.trailing) return undefined;
    }
    const outcome = this.admit(key, 'periodic');
    if (!('completion' in outcome)) return undefined;
    if (outcome.kind === 'admitted') {
      this.timerBoundOutstanding += 1;
      void outcome.completion.then(
        () => { this.timerBoundOutstanding -= 1; },
        () => { this.timerBoundOutstanding -= 1; },
      );
    }
    void outcome.completion.catch(() => undefined);
    return outcome.completion;
  }

  protected waitForPeriodicStateChange(signal?: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
      const finish = () => {
        this.periodicStateWaiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      this.periodicStateWaiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      if (this.closed || signal?.aborted) finish();
    });
  }

  /** A sweep owns its capacity claim across notifications, retries, and cancellation. */
  protected retainPeriodicCapacity(signal: AbortSignal): () => void {
    if (this.closed || signal.aborted) return () => undefined;
    this.periodicCapacityClaims++;
    let retained = true;
    const release = () => {
      if (!retained) return;
      retained = false;
      this.periodicCapacityClaims--;
      signal.removeEventListener('abort', release);
    };
    signal.addEventListener('abort', release, { once: true });
    return release;
  }

  private resolvePeriodicStateWaiters(): void {
    for (const resolve of this.periodicStateWaiters) resolve();
    this.periodicStateWaiters.clear();
  }

  /** Operator path; errors and the typed domain result propagate to the API. */
  triggerManual(key: string): Promise<T> {
    return this.dispatch(key, 'manual');
  }

  /** Typed admission used by the canonical agent operation and focused tests. */
  dispatch(key: string, source: VmReconcileSource): Promise<T> {
    const outcome = this.admit(key, source);
    if ('completion' in outcome) return outcome.completion;
    return Promise.reject(outcome.kind === 'closed'
      ? new VmReconcileQueueClosedError()
      : new VmReconcileQueueFullError(this.maxPending));
  }

  isInFlight(key: string): boolean {
    const state = this.states.get(key);
    return Boolean(state?.active || state?.pending || state?.trailing);
  }

  pendingSource(key: string): VmReconcileSource | undefined {
    return this.states.get(key)?.pending?.sources.priority;
  }

  snapshot(): { active: number; queued: number; closed: boolean } {
    return { active: this.active, queued: this.queued, closed: this.closed };
  }

  /** Reject queued work immediately and wait only for already-active work. */
  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.stopWatchingPauses();
      const error = new VmReconcileQueueClosedError();
      for (const work of this.pending.splice(0)) {
        const state = this.states.get(work.key);
        if (state?.pending === work) state.pending = undefined;
        work.reject(error);
      }
      for (const [key, state] of this.states) {
        if (state.trailing) {
          state.trailing.reject(error);
          state.trailing = undefined;
        }
        if (!state.active) this.states.delete(key);
        this.resolveKeyIdleWaiters(key);
      }
      this.queued = 0;
      this.resolvePeriodicStateWaiters();
      this.resolveIdleWaiters();
    }
    return this.waitForIdle();
  }

  /** Wait globally for shutdown, or for one CG including its trailing pass. */
  waitForIdle(key?: string): Promise<void> {
    if (key !== undefined) {
      if (!this.isInFlight(key)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let waiters = this.keyIdleWaiters.get(key);
        if (!waiters) {
          waiters = new Set();
          this.keyIdleWaiters.set(key, waiters);
        }
        waiters.add(resolve);
      });
    }
    if (this.active === 0 && this.queued === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  private stateFor(key: string): VmReconcileDispatchState<T> {
    let state = this.states.get(key);
    if (!state) {
      state = { hold: 'ready', releaseGeneration: 0 };
      this.states.set(key, state);
    }
    return state;
  }

  /** One synchronous transition owns coalescing, capacity and source reservation. */
  private admit(key: string, source: VmReconcileSource): VmReconcileAdmission<T> {
    const outcome = this.admitState(key, source);
    // A newly admitted foreground trailing pass can make a waiting periodic
    // request coalescible without freeing queue capacity. Failed attempts never
    // wake other rejected attempts, which would recreate a retry spin.
    if ('completion' in outcome) this.resolvePeriodicStateWaiters();
    return outcome;
  }

  private admitState(key: string, source: VmReconcileSource): VmReconcileAdmission<T> {
    if (this.closed) return { kind: 'closed' };
    const state = this.stateFor(key);

    if (state.pending) {
      this.mergeWork(state.pending, source);
      this.sortPending();
      return { kind: 'coalesced', completion: state.pending.promise };
    }

    if (state.active) {
      // An operator request must observe a head snapshot taken no earlier than
      // that request. It may share an already-active operator pass, but never
      // an older automatic pass. In that case it joins or creates one fresh
      // trailing pass; repeated operator requests coalesce there.
      if (source === 'manual' && state.active.sources.priority === 'manual') {
        return { kind: 'coalesced', completion: state.active.promise };
      }
      if (state.trailing) {
        this.mergeWork(state.trailing, source);
        return { kind: 'coalesced', completion: state.trailing.promise };
      }
      const trailing = this.createQueuedWork(key, source, 'trailing');
      if (!trailing) return { kind: 'full' };
      state.trailing = trailing;
      return { kind: 'admitted', completion: trailing.promise };
    }

    const work = this.createQueuedWork(key, source, 'pending');
    if (!work) {
      if (state.hold === 'ready' && !state.liveOwed) this.states.delete(key);
      return { kind: 'full' };
    }
    state.pending = work;
    this.pending.push(work);
    this.sortPending();
    this.drain();
    return { kind: 'admitted', completion: work.promise };
  }

  private createQueuedWork(
    key: string,
    source: VmReconcileSource,
    placement: 'pending' | 'trailing',
  ): VmReconcileDispatchWork<T> | undefined {
    const immediatelyRunnable = placement === 'pending' && this.active < this.concurrency && !this.pauses.isPaused(key);
    const periodicTurn = this.foregroundBurst >= this.maxForegroundBurst;
    const reservePendingSlot = source === 'periodic'
      ? !periodicTurn
      : periodicTurn && this.periodicCapacityClaims > 0;
    const pendingLimit = reservePendingSlot && !immediatelyRunnable
      ? this.maxPending - 1 : this.maxPending;
    if (this.queued >= pendingLimit) return undefined;
    let resolveWork!: (value: T) => void;
    let rejectWork!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    this.queued += 1;
    return {
      key,
      sources: new VmDispatchSources(source),
      sequence: this.sequence++,
      promise,
      resolve: resolveWork,
      reject: rejectWork,
    };
  }

  private sortPending(): void {
    this.pending.sort((a, b) => {
      const priorityDelta = (a.sources.priority === 'periodic' ? 1 : 0)
        - (b.sources.priority === 'periodic' ? 1 : 0);
      return priorityDelta || a.sequence - b.sequence;
    });
  }

  private mergeWork(work: VmReconcileDispatchWork<T>, source: VmReconcileSource): void {
    work.sources.add(source);
  }

  private takeNext(): VmReconcileDispatchWork<T> | undefined {
    if (this.pending.length === 0) return undefined;
    let index = this.pending.findIndex(work => !this.pauses.isPaused(work.key));
    if (index < 0) return undefined;
    if (this.foregroundBurst >= this.maxForegroundBurst) {
      const backgroundIndex = this.pending.findIndex((work) => work.sources.priority === 'periodic' && !this.pauses.isPaused(work.key));
      if (backgroundIndex >= 0) index = backgroundIndex;
    }
    const [work] = this.pending.splice(index, 1);
    if (!work) return undefined;
    const state = this.states.get(work.key);
    if (state?.pending === work) state.pending = undefined;
    this.queued -= 1;
    if (work.sources.priority !== 'periodic') this.foregroundBurst += 1;
    else this.foregroundBurst = 0;
    return work;
  }

  private resolveIdleWaiters(): void {
    if (this.active !== 0 || this.queued !== 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private resolveKeyIdleWaiters(key: string): void {
    if (this.isInFlight(key)) return;
    const waiters = this.keyIdleWaiters.get(key);
    if (!waiters) return;
    this.keyIdleWaiters.delete(key);
    for (const resolve of waiters) resolve();
  }

  private drain(): void {
    while (!this.closed && this.active < this.concurrency && this.pending.length > 0) {
      const work = this.takeNext();
      if (!work) return;
      const state = this.stateFor(work.key);
      state.active = work;
      this.pauses.started(work.key);
      if (work.sources.periodic) state.hold = 'ready';
      const releaseGeneration = state.releaseGeneration;
      const live = work.sources.live || state.liveOwed;
      const discovery = state.discovery;
      state.liveOwed = false;
      this.active += 1;
      let failure: unknown;
      void Promise.resolve()
        .then(() => this.run(work.key, work.sources.priority))
        .then(
          (result) => {
            // Any successful full pass, including an operator-forced recovery,
            // proves the failed-live hold can be released.
            state.hold = 'ready';
            if (state.discovery === discovery) state.discovery = undefined;
            if (live && this.options.pendingLive?.(result)) this.remember(work.key);
            work.resolve(result);
          },
          (error) => {
            failure = error;
            // A hold regulates when to retry. Binding evidence can release the
            // hold before this pass fails without satisfying its obligation.
            const ruledOut = discovery && state.discovery === discovery && error instanceof ContextGraphNameAbsentError
              && (discovery.block === undefined || (error.throughBlock !== undefined && error.throughBlock >= discovery.block));
            if (ruledOut) {
              state.discovery = undefined;
              state.hold = 'ready';
            } else if (live) this.remember(work.key, state.discovery);
            if (work.sources.automatic) {
              if (!ruledOut && state.releaseGeneration === releaseGeneration) {
                state.hold = 'live-blocked';
              }
              try {
                this.onFailure(work.key, error);
              } catch {
                // Observability must never break admission or callers.
              }
            }
            work.reject(error);
          },
        )
        .finally(() => {
          this.active -= 1;
          state.active = undefined;
          this.pauses.finished(work.key);
          const trailing = state.trailing;
          state.trailing = undefined;
          if (
            trailing
            && state.hold === 'live-blocked'
            && trailing.sources.priority === 'live'
            && !trailing.sources.periodic
          ) {
            // A failing live pass must not immediately retry itself. Preserve
            // the failure hold until the periodic reliability path arrives.
            // A manual completion boundary is never suppressed by this rule.
            this.queued -= 1;
            trailing.reject(failure);
          } else if (trailing && !this.closed) {
            state.pending = trailing;
            this.pending.push(trailing);
            this.sortPending();
          } else if (!trailing && state.hold === 'ready' && !state.liveOwed) {
            this.states.delete(work.key);
          }
          this.drain();
          this.resolvePeriodicStateWaiters();
          this.resolveIdleWaiters();
          this.resolveKeyIdleWaiters(work.key);
        });
    }
  }
}

/** Module-private bridge: the sweep capability never escapes the cohesive runtime. */
class VmReconcileRuntimeDispatcher<T> extends VmReconcileDispatcher<T> {
  constructor(
    run: (key: string, source: VmReconcileSource) => Promise<T>,
    onFailure: (key: string, error: unknown) => void,
    policy: VmReconcileSchedulingOptions<T>,
    installSweepAdmission: (admission: VmReconcileSweepAdmission<T>) => void,
  ) {
    super(run, onFailure, { ...policy, retainLive: policy.retainLive ?? (() => true) });
    installSweepAdmission(Object.freeze({
      tryAdmit: (key: string) => this.tryDispatchPeriodic(key),
      tryAdmitBoundTimer: (key: string) => this.tryDispatchPeriodicBoundTimer(key),
      waitForChange: (signal?: AbortSignal) => this.waitForPeriodicStateChange(signal),
      isClosed: () => this.closed,
      retainCapacity: (signal: AbortSignal) => this.retainPeriodicCapacity(signal),
    }));
  }

  retryLive(key: string): boolean { return this.tryDispatchLive(key, 'timer') !== undefined; }

  /** The runtime's nudge for a graph that waited for sync admission. */
  nudgeLive(key: string, deferred = false): Promise<T> | undefined {
    return this.tryDispatchLive(key, deferred ? 'deferred' : 'event');
  }
}

export type { LocalAdmissionWaitOptions };

/**
 * Cohesive host-owned runtime for foreground nudges and periodic sweep work.
 *
 * The dispatcher/planner relationship and exact-completion admission bridge
 * are deliberately private, leaving one lifecycle and scheduling identity at
 * the agent boundary.
 */
export class VmReconcileSchedulingRuntime<T> {
  private readonly dispatcher: VmReconcileRuntimeDispatcher<T>;
  private readonly planner: VmReconcileSweepPlanner;
  private readonly sweepAdmission: VmReconcileSweepAdmission<T>;
  private readonly localAdmissionWait: VmReconcileLocalAdmissionWait;
  private readonly localRpcRefusals: VmReconcileLocalRpcRefusalWindow;
  private readonly deferredSweeps = new DeferredVmSweeps();
  private readonly absentTargets: VmReconcileAbsentTargetBackoff;


  constructor(
    run: (key: string, source: VmReconcileSource) => Promise<T>,
    onFailure: (key: string, error: unknown) => void,
    options: VmReconcileSchedulingOptions<T> = {},
  ) {
    let sweepAdmission!: VmReconcileSweepAdmission<T>;
    this.dispatcher = new VmReconcileRuntimeDispatcher(
      async (key, source) => {
        if (source !== 'periodic') this.deferredSweeps.clear(key);
        const pass = this.localAdmissionWait.passStarted(key);
        let succeeded = false;
        try {
          const result = await run(key, source);
          succeeded = true;
          this.absentTargets.clear(key);
          return result;
        } catch (error) {
          this.deferredSweeps.clear(key);
          if (error instanceof ContextGraphNameAbsentError) this.absentTargets.noteAbsent(key);
          throw error;
        } finally {
          this.localRpcRefusals.passEnded(key, succeeded);
          this.localAdmissionWait.passEnded(pass);
        }
      },
      onFailure,
      options,
      (admission) => { sweepAdmission = admission; },
    );
    this.localAdmissionWait = new VmReconcileLocalAdmissionWait({
      nudge: (key, deferred) => this.dispatcher.nudgeLive(key, deferred),
      maxWaiters: options.maxPending ?? 256,
    });
    this.localRpcRefusals = new VmReconcileLocalRpcRefusalWindow(options.maxPending ?? 256);
    this.absentTargets = new VmReconcileAbsentTargetBackoff(options.absentTargetBackoff);
    this.planner = new VmReconcileSweepPlanner({
      discoveryBatchSize: options.discoveryBatchSize ?? 8,
      periodicBoundBatchSize: options.periodicBoundBatchSize ?? 8,
    }, sweepAdmission.retainCapacity);
    this.sweepAdmission = sweepAdmission;
  }

  triggerLive(key: string): void {
    this.dispatcher.nudgeLive(key);
  }

  timerTick(targets: { periodicBound: string[]; periodicUnbound: string[]; discovery: string[]; liveOnly: string[]; liveBindings: Map<string, string>; registrations?: VmRegistrationHints;
    isLifecycleCurrent: () => boolean }, due: ReadonlySet<string>, refreshing: (key: string) => boolean): void {
    if (!targets.isLifecycleCurrent()) return;
    const registrations = targets.registrations;
    if (registrations) {
      registrations.retain(targets.liveBindings, targets.liveOnly);
      for (const [key, id] of targets.liveBindings) {
        if (registrations.match(id, key)) this.dispatcher.remember(key);
      }
      const candidates = registrations.discover(targets.discovery);
      const block = registrations.discoveryBlock();
      for (const key of candidates) {
        this.absentTargets.clear(key);
        this.dispatcher.remember(key, { block });
      }
    }
    this.revisitLiveOnly(targets.liveOnly, due, refreshing);
    this.scheduleSweep(targets.periodicBound, targets.periodicUnbound, targets.isLifecycleCurrent);
  }

  revisitLiveOnly(keys: readonly string[], due: ReadonlySet<string>, refreshing: (key: string) => boolean): void {
    const ready = this.absentTargets.due(this.dispatcher.ready(keys, due)).filter(key => !refreshing(key));
    this.planner.admitLive(ready, key => this.dispatcher.retryLive(key));
  }
  /**
   * Local sync pressure earns a bounded retry, rather than peer backoff: the
   * graph waits in arrival order and is nudged once the node's sync admission
   * can take its fetch (see `internal/vm-reconcile-local-admission-wait.ts`).
   * The nudge re-enters the ordinary bounded dispatcher, including
   * foreground-burst and periodic fairness.
   */
  retryLocalAdmission(key: string, options: LocalAdmissionWaitOptions): void {
    this.localAdmissionWait.retry(key, options);
  }

  /**
   * A graph that just used the node's sync admission and has more to fetch
   * goes behind the graphs already waiting for it. Returns false, and parks
   * nothing, when no other graph is waiting.
   */
  yieldLocalAdmissionTurn(key: string, options: LocalAdmissionWaitOptions): boolean {
    return this.localAdmissionWait.yieldTurn(key, options);
  }

  /**
   * A pass whose read-authority check got no answer did none of its work, so
   * its end says nothing about the graph. The graph waits with those refused
   * by sync admission and is asked again from there (see `defer` in
   * `internal/vm-reconcile-local-admission-wait.ts`). The pass still ends as
   * a failed one, so live nudges from elsewhere stay held; only the wait's own
   * nudge lifts that hold. Undefined when the wait did not take the graph: the
   * periodic sweep then retries it, as after any failed pass.
   */
  deferForReadAuthority(
    key: string,
    options: LocalAdmissionWaitOptions,
  ): 'parked' | 'again' | undefined {
    return this.localAdmissionWait.defer(key, options);
  }

  /**
   * The graph's running pass met a chain read whose attempt the node's own
   * RPC admission refused, so that attempt was never sent. The graph waits
   * like one whose read-authority check got no answer, and is asked again
   * from there, while it is inside its window (see
   * `internal/vm-reconcile-local-rpc-refusal.ts`). Undefined when the window
   * has run out or the wait did not take the graph: the periodic sweep then
   * retries it, as after any pass that ended this way before.
   */
  deferForLocalRpcRefusal(
    key: string,
    options: LocalAdmissionWaitOptions,
  ): 'parked' | 'again' | undefined {
    if (!this.localRpcRefusals.refused(key)) return undefined;
    return this.localAdmissionWait.defer(key, options);
  }

  /**
   * The graph's running pass met such a read and is not asked again for it.
   * Its window stays as it is all the same: only a pass that succeeds
   * without meeting one shows the node's RPC admission open again.
   */
  noteLocalRpcRefusal(key: string): void {
    this.localRpcRefusals.refused(key);
  }

  /**
   * The graph's running pass was overtaken: its target changed under it on a
   * node that is not shutting down (see
   * `internal/vm-reconcile-overtaken-pass.ts`). The graph waits like one whose
   * read was refused and is asked again from there. One window bounds both:
   * a graph whose passes keep ending either way is left to the periodic sweep
   * once it has run out. Undefined when it has, or when the wait did not take
   * the graph.
   */
  deferForOvertakenPass(
    key: string,
    options: LocalAdmissionWaitOptions,
  ): 'parked' | 'again' | undefined {
    return this.deferForLocalRpcRefusal(key, options);
  }
  /** Fresh evidence for the graph, such as a new binding: no earlier failure holds it back. */
  releaseLiveHold(key: string): void {
    this.absentTargets.clear(key);
    this.deferredSweeps.clear(key);
    this.dispatcher.releaseLiveHold(key);
  }
  triggerPeriodic(key: string): void { this.dispatcher.triggerPeriodic(key); }
  tryTriggerPeriodic(key: string): boolean { return this.dispatcher.tryTriggerPeriodic(key); }
  triggerManual(key: string): Promise<T> { return this.dispatcher.triggerManual(key); }
  dispatch(key: string, source: VmReconcileSource): Promise<T> {
    return this.dispatcher.dispatch(key, source);
  }
  isInFlight(key: string): boolean { return this.dispatcher.isInFlight(key); }
  pendingSource(key: string): VmReconcileSource | undefined {
    return this.dispatcher.pendingSource(key);
  }
  snapshot(): { active: number; queued: number; closed: boolean } {
    return this.dispatcher.snapshot();
  }
  waitForIdle(key?: string): Promise<void> { return this.dispatcher.waitForIdle(key); }

  /** Report completed subscription work without exposing timer eligibility to the host. */
  recordSweepOutcome(pass: ContextGraphReconcileResult, slice: SweepSlice, metRpcRefusal: boolean): void {
    this.deferredSweeps.observe(pass, slice, metRpcRefusal);
  }

  scheduleSweep(
    boundKeys: readonly string[],
    unboundKeys: readonly string[],
    isCurrent: () => boolean,
  ): void {
    this.planner.admit(
      this.deferredSweeps.due(boundKeys),
      this.absentTargets.due(unboundKeys),
      {
        tryAdmit: key => isCurrent() ? this.sweepAdmission.tryAdmit(key) : undefined,
        tryAdmitBoundTimer: key => isCurrent()
          ? this.sweepAdmission.tryAdmitBoundTimer(key) : undefined,
      },
    );
  }

  completeSweep(
    boundKeys: readonly string[],
    unboundKeys: readonly string[],
    isCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.planner.complete(
      boundKeys,
      this.absentTargets.due(unboundKeys),
      this.sweepAdmission,
      isCurrent,
      signal,
    );
  }

  resetSweep(): void { this.planner.reset(); }

  close(): Promise<void> {
    this.localAdmissionWait.close();
    this.planner.reset();
    return this.dispatcher.close();
  }
}
