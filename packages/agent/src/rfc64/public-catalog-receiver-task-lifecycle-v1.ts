// SPDX-License-Identifier: Apache-2.0

import type {
  Rfc64PublicCatalogReceiverCompletionV1,
} from './public-catalog-reconciliation-outcome-v1.js';
import type { Rfc64PublicCatalogHeadAnnouncementV1 } from
  './public-catalog-transport-v1.js';
import { RFC64_CATALOG_HEAD_LINEAGE_WINDOW_V1 } from './catalog-head-lineage-v1.js';

/** How many heads a jump may leave out after the durable head of its scope. */
const RFC64_RECEIVER_MAX_HEAD_JUMP_V1 = BigInt(RFC64_CATALOG_HEAD_LINEAGE_WINDOW_V1);
/** Scopes whose settled heads this scheduler remembers; the oldest is forgotten first. */
const RFC64_RECEIVER_MAX_SETTLED_SCOPES_V1 = 4_096;

export type Rfc64ReceiverSchedulingClassV1 =
  | 'ambient'
  | 'isolated'
  | 'verified-current-head';

export interface Rfc64ReceiverSchedulingPolicyV1 {
  readonly schedulingClass: Rfc64ReceiverSchedulingClassV1;
  readonly placement: 'tail' | 'before-same-scope';
  /**
   * Version dominance over strictly older AMBIENT work for the same scope, in
   * two halves: on admission, abort the active task holding the scope lock;
   * after this task's durable success, retire the queued heads.
   */
  readonly preemptsOlderActiveAmbient: boolean;
  readonly retiresOlderAmbientAfterDurableSuccess: boolean;
}

const RFC64_RECEIVER_SCHEDULING_POLICIES_V1 = Object.freeze({
  ambient: Object.freeze({
    schedulingClass: 'ambient',
    placement: 'tail',
    preemptsOlderActiveAmbient: false,
    retiresOlderAmbientAfterDurableSuccess: false,
  }),
  isolated: Object.freeze({
    schedulingClass: 'isolated',
    placement: 'tail',
    preemptsOlderActiveAmbient: false,
    retiresOlderAmbientAfterDurableSuccess: false,
  }),
  'verified-current-head': Object.freeze({
    schedulingClass: 'verified-current-head',
    placement: 'before-same-scope',
    preemptsOlderActiveAmbient: true,
    retiresOlderAmbientAfterDurableSuccess: true,
  }),
} satisfies Record<Rfc64ReceiverSchedulingClassV1, Rfc64ReceiverSchedulingPolicyV1>);

/** One explicit policy snapshot for every validated receiver task class. */
export function rfc64ReceiverSchedulingPolicyV1(
  schedulingClass: Rfc64ReceiverSchedulingClassV1,
): Rfc64ReceiverSchedulingPolicyV1 {
  return RFC64_RECEIVER_SCHEDULING_POLICIES_V1[schedulingClass];
}

/** Mutable task state owned by the receiver lifecycle scheduler. */
export interface Rfc64ReceiverLifecycleTaskV1 {
  readonly key: string;
  readonly scopeKey: string;
  readonly contextGraphId: string;
  readonly catalogVersion: bigint;
  readonly schedulingPolicy: Rfc64ReceiverSchedulingPolicyV1;
  readonly cancellation: AbortController;
  completionWaiters?: Array<(result: Rfc64PublicCatalogReceiverCompletionV1) => void>;
  running?: boolean;
  settled?: boolean;
  /** A newer head of its scope ran in its place once; it now runs in queue order. */
  passedOver?: boolean;
  /** Who delivered the head, by provider context key; a task without any never coalesces. */
  readonly providers?: ReadonlyMap<string, unknown>;
}

/**
 * One owner for receiver task membership and terminal settlement.
 *
 * A task may be queued, deferred, or active (`running`). This scheduler owns
 * every mutable transition: pending-key identity, scope lock, timer, active
 * membership, cancellation, and exactly-once completion settlement. The
 * receiver supplies the reconciliation body only, so it cannot independently
 * mutate task membership or idleness.
 */
export class Rfc64ReceiverTaskLifecycleV1<
  TTask extends Rfc64ReceiverLifecycleTaskV1,
> {
  readonly #queue: TTask[] = [];
  readonly #pendingByKey = new Map<string, TTask>();
  readonly #deferred = new Set<TTask>();
  readonly #active = new Set<TTask>();
  /** One semantic writer per scope: the task currently holding that scope's lock. */
  readonly #activeByScopeKey = new Map<string, TTask>();
  readonly #deferredTimers = new Map<TTask, ReturnType<typeof setTimeout>>();
  /**
   * Per scope, the highest head a task settled as applied or already applied:
   * the durable head is at least that one.
   */
  readonly #settledVersionByScopeKey = new Map<string, bigint>();

  constructor(
    private readonly onSettled: (
      task: TTask,
      result: Rfc64PublicCatalogReceiverCompletionV1,
    ) => void,
  ) {}

  get queuedCount(): number {
    return this.#queue.length;
  }

  get deferredCount(): number {
    return this.#deferred.size;
  }

  get activeCount(): number {
    return this.#active.size;
  }

  get pendingCount(): number {
    return this.#pendingByKey.size;
  }

  get isIdle(): boolean {
    return this.#queue.length === 0 && this.#deferred.size === 0 && this.#active.size === 0;
  }

  /**
   * Idleness for ONE context graph.
   *
   * A replay pass for graph A must not be held open by graph B's queued work:
   * while it is parked, A latches its own replay-active flag, and the status
   * projection withholds A's catalog parity for as long as that lasts. Every
   * task already carries its own `contextGraphId` — `cancelContextGraph` fences
   * on the same field — so scoping the question needs no new state. It is a
   * linear scan where `isIdle` is O(1), bounded by the receiver's admission
   * caps; an id that matches no task reads idle, so callers must pass the
   * exact id their tasks were filed under.
   *
   * Deferred tasks count as busy, matching `isIdle`: a task waiting on its
   * retry timer is work this context graph has not finished.
   */
  isIdleForContextGraph(contextGraphId: string): boolean {
    for (const task of this.#queue) {
      if (task.contextGraphId === contextGraphId) return false;
    }
    for (const task of this.#deferred) {
      if (task.contextGraphId === contextGraphId) return false;
    }
    for (const task of this.#active) {
      if (task.contextGraphId === contextGraphId) return false;
    }
    return true;
  }

  pending(key: string): TTask | undefined {
    return this.#pendingByKey.get(key);
  }

  schedule(task: TTask): void {
    this.#pendingByKey.set(task.key, task);
    if (task.schedulingPolicy.placement === 'tail') {
      this.#queue.push(task);
      return;
    }
    const scopeIndex = this.#queue.findIndex((queued) => queued.scopeKey === task.scopeKey);
    if (scopeIndex < 0) this.#queue.push(task);
    else this.#queue.splice(scopeIndex, 0, task);
  }

  requeue(task: TTask): boolean {
    if (task.settled === true || task.cancellation.signal.aborted) return false;
    this.#deferred.delete(task);
    this.#queue.push(task);
    return true;
  }

  defer(task: TTask, delayMs: number, onReady: () => void): boolean {
    if (task.settled === true || task.cancellation.signal.aborted) return false;
    this.#deferred.add(task);
    const timer = setTimeout(() => {
      this.#deferredTimers.delete(task);
      this.#deferred.delete(task);
      onReady();
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.#deferredTimers.set(task, timer);
    return true;
  }

  removeDeferred(task: TTask): boolean {
    const timer = this.#deferredTimers.get(task);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#deferredTimers.delete(task);
    }
    return this.#deferred.delete(task);
  }

  /**
   * The first queued task whose scope has no writer, or the newest queued head
   * of that scope in its place.
   *
   * Each head a receiver applies costs one receiver lease of its graph, and
   * the leases of all graphs take one node-wide turn at a time. A scope whose
   * writer waited for its turn has often had several newer heads delivered in
   * the meantime. Run in queue order, each would wait for a turn of its own
   * and apply a transition the next one replaces. The newest one applies the
   * same end state in one turn: a head is a complete signed set, and the
   * receiver proves its signed lineage back to the durable head. The heads it
   * replaced stay queued and then settle as already applied, without a lease.
   *
   * Only ambient heads, delivered hints, take part. A caller-awaited head
   * keeps its place: no head queued behind it runs ahead of it. A verified
   * current head has its own placement and retirement rules. A delivered head
   * is not verified yet, so the jump is bounded three times:
   * - it reaches at most one signed lineage window past the durable head, the
   *   furthest the receiver applies in one step. The scheduler knows the
   *   durable head only as the newest head of the scope it saw settle as
   *   applied, so a scope runs in order until one of its heads settled here;
   * - one provider delivered the head it jumps to and every head it replaces.
   *   The jump proves the lineage through the replaced heads; a provider that
   *   announced each of them can serve it, as running them in order would
   *   have needed. A head delivered only by a provider that lacks the older
   *   ones runs after them, as a direct successor;
   * - a head passed over once is never passed over again. When the newest
   *   head cannot be applied, the older ones run in queue order, so later
   *   hints for newer heads delay them by one attempt at most. The scope
   *   lock already made every head of a scope wait for each one before it.
   */
  takeNextRunnable(): TTask | undefined {
    const index = this.#queue.findIndex((task) => !this.#activeByScopeKey.has(task.scopeKey));
    if (index < 0) return undefined;
    const [task] = this.#queue.splice(this.#newestAmbientHeadOfScopeAt(index), 1);
    return task;
  }

  /** The queue index of the task to run in place of the one at `index`. */
  #newestAmbientHeadOfScopeAt(index: number): number {
    const first = this.#queue[index]!;
    const durable = this.#settledVersionByScopeKey.get(first.scopeKey);
    if (!isCoalescibleAmbientHeadV1(first) || first.passedOver === true || durable === undefined) {
      return index;
    }
    // The delivered heads of the scope, up to its first caller-awaited head.
    const heads: TTask[] = [first];
    for (let candidate = index + 1; candidate < this.#queue.length; candidate += 1) {
      const task = this.#queue[candidate]!;
      if (task.scopeKey !== first.scopeKey || task.cancellation.signal.aborted) continue;
      if (task.schedulingPolicy.schedulingClass !== 'ambient') break;
      heads.push(task);
    }
    const targets = heads
      .filter((task) => (
        task.catalogVersion > first.catalogVersion
        && task.catalogVersion - durable - 1n <= RFC64_RECEIVER_MAX_HEAD_JUMP_V1
      ))
      // Newest first.
      .sort((left, right) => (
        left.catalogVersion === right.catalogVersion ? 0 : left.catalogVersion > right.catalogVersion ? -1 : 1
      ));
    for (const target of targets) {
      const replaced = heads.filter((task) => task.catalogVersion < target.catalogVersion);
      if (!sharesOneProviderV1(target, replaced)) continue;
      for (const task of replaced) task.passedOver = true;
      return this.#queue.indexOf(target);
    }
    return index;
  }

  begin(task: TTask): void {
    this.#active.add(task);
    this.#activeByScopeKey.set(task.scopeKey, task);
    task.running = true;
  }

  finishRunning(task: TTask): void {
    task.running = false;
    this.#active.delete(task);
    if (this.#activeByScopeKey.get(task.scopeKey) === task) {
      this.#activeByScopeKey.delete(task.scopeKey);
    }
  }

  /** The task currently holding one scope's semantic writer lock, if any. */
  /** Whether a head of the scope settled as applied here since the start. */
  hasSettled(scopeKey: string): boolean {
    return this.#settledVersionByScopeKey.has(scopeKey);
  }

  activeForScope(scopeKey: string): TTask | undefined {
    return this.#activeByScopeKey.get(scopeKey);
  }

  cancelContextGraph(
    contextGraphId: string,
    reason: Error,
    completion: (task: TTask) => Rfc64PublicCatalogReceiverCompletionV1,
    notify: (waiter: () => void) => void,
  ): void {
    const tasks = new Set(
      [...this.#pendingByKey.values()].filter(
        (task) => task.contextGraphId === contextGraphId,
      ),
    );
    for (const task of tasks) {
      task.cancellation.abort(reason);
      if (task.running === true) continue;
      this.finalize(task, completion(task), notify);
    }
  }

  abortAll(reason: Error): void {
    for (const task of new Set(this.#pendingByKey.values())) {
      task.cancellation.abort(reason);
    }
  }

  clearDeferredTimers(): void {
    for (const timer of this.#deferredTimers.values()) clearTimeout(timer);
    this.#deferredTimers.clear();
  }

  finalizeNonRunning(
    completion: (task: TTask) => Rfc64PublicCatalogReceiverCompletionV1,
    notify: (waiter: () => void) => void,
  ): void {
    for (const task of new Set(this.#pendingByKey.values())) {
      if (task.running === true) continue;
      this.finalize(task, completion(task), notify);
    }
  }

  finalizeNonRunningWhere(
    predicate: (task: TTask) => boolean,
    completion: (task: TTask) => Rfc64PublicCatalogReceiverCompletionV1,
    notify: (waiter: () => void) => void,
  ): number {
    let finalized = 0;
    for (const task of new Set(this.#pendingByKey.values())) {
      if (task.running === true || !predicate(task)) continue;
      if (this.finalize(task, completion(task), notify)) finalized += 1;
    }
    return finalized;
  }

  /** Finalize at most one queued or deferred, but never active, task. */
  finalizeOneNonRunningWhere(
    predicate: (task: TTask) => boolean,
    completion: (task: TTask) => Rfc64PublicCatalogReceiverCompletionV1,
    notify: (waiter: () => void) => void,
  ): boolean {
    const task = [...this.#pendingByKey.values()].find(
      (candidate) => candidate.running !== true && predicate(candidate),
    );
    return task === undefined
      ? false
      : this.finalize(task, completion(task), notify);
  }

  /** Finalize at most one queued, but never deferred or active, task. */
  finalizeOneQueuedWhere(
    predicate: (task: TTask) => boolean,
    completion: (task: TTask) => Rfc64PublicCatalogReceiverCompletionV1,
    notify: (waiter: () => void) => void,
  ): boolean {
    const task = this.#queue.find(predicate);
    return task === undefined
      ? false
      : this.finalize(task, completion(task), notify);
  }

  finalize(
    task: TTask,
    result: Rfc64PublicCatalogReceiverCompletionV1,
    notify: (waiter: () => void) => void,
  ): boolean {
    if (task.settled === true) return false;
    task.settled = true;
    if (result.outcome === 'applied' || result.outcome === 'already-applied') {
      this.#recordSettledHead(task);
    }
    const queueIndex = this.#queue.indexOf(task);
    if (queueIndex >= 0) this.#queue.splice(queueIndex, 1);
    this.removeDeferred(task);
    if (this.#pendingByKey.get(task.key) === task) this.#pendingByKey.delete(task.key);
    this.onSettled(task, result);
    const waiters = task.completionWaiters?.splice(0) ?? [];
    for (const resolve of waiters) notify(() => resolve(result));
    return true;
  }

  #recordSettledHead(task: TTask): void {
    const settled = this.#settledVersionByScopeKey.get(task.scopeKey);
    if (settled !== undefined && settled >= task.catalogVersion) return;
    this.#settledVersionByScopeKey.delete(task.scopeKey);
    if (this.#settledVersionByScopeKey.size >= RFC64_RECEIVER_MAX_SETTLED_SCOPES_V1) {
      const oldest = this.#settledVersionByScopeKey.keys().next().value;
      if (oldest !== undefined) this.#settledVersionByScopeKey.delete(oldest);
    }
    this.#settledVersionByScopeKey.set(task.scopeKey, task.catalogVersion);
  }
}

/** Whether one provider delivered `target` and every task in `replaced`. */
function sharesOneProviderV1(
  target: Rfc64ReceiverLifecycleTaskV1,
  replaced: readonly Rfc64ReceiverLifecycleTaskV1[],
): boolean {
  for (const provider of target.providers?.keys() ?? []) {
    if (replaced.every((task) => task.providers?.has(provider) === true)) return true;
  }
  return false;
}

function isCoalescibleAmbientHeadV1(task: Rfc64ReceiverLifecycleTaskV1): boolean {
  return task.schedulingPolicy.schedulingClass === 'ambient' && !task.cancellation.signal.aborted;
}

/** Exact-head deduplication key owned by the receiver scheduler. */
export function rfc64ReceiverHeadKeyV1(
  announcement: Rfc64PublicCatalogHeadAnnouncementV1,
): string {
  return [
    announcement.networkId,
    announcement.contextGraphId,
    announcement.subGraphName ?? '',
    announcement.authorAddress,
    announcement.catalogEra,
    announcement.catalogVersion,
    announcement.policyDigest,
    announcement.catalogHeadObjectDigest,
    announcement.signatureVariantDigest,
  ].join('\n');
}

/** One-writer semantic scope key owned by the receiver scheduler. */
export function rfc64ReceiverCatalogScopeKeyV1(
  announcement: Pick<Rfc64PublicCatalogHeadAnnouncementV1, 'networkId' | 'contextGraphId' | 'subGraphName' | 'authorAddress' | 'catalogEra'>,
): string {
  return [
    announcement.networkId,
    announcement.contextGraphId,
    announcement.subGraphName ?? '',
    announcement.authorAddress,
    announcement.catalogEra,
  ].join('\n');
}

/** Provider identity is policy-bound so policy rotation cannot alias work. */
export function rfc64ReceiverProviderContextKeyV1(
  peerId: string,
  announcement: Rfc64PublicCatalogHeadAnnouncementV1,
): string {
  return `${peerId}\n${announcement.policyDigest}`;
}

export function rfc64ReceiverPositiveIntV1(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

export function rfc64ReceiverNonNegativeIntV1(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : fallback;
}
