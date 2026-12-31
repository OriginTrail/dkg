// SPDX-License-Identifier: Apache-2.0
import { createOperationContext, type ContextGraphIdV1, type OperationContext } from '@origintrail-official/dkg-core';
import { withDefaultStoreWorkPriority } from '@origintrail-official/dkg-storage';
import { DeferredCatalogResetV1 } from '../rfc64/catalog-runtime-v1.js';
import { CoalescingRecurringTask } from '../coalescing-recurring-task.js';
import { CatalogRepairConditionErrorV1, CatalogRepairLaneInactiveErrorV1, catalogRepairDiagnosticV1 } from '../rfc64/catalog-repair-diagnostics-v1.js';
import type { Rfc64FinalizedPrivatePlacementRepairV1, Rfc64PrivatePlacementFailureWriteV1 } from '../rfc64/finalized-private-placement-repair-store-v1.js';
import { resetPrivatePlacementFailureStateV1, summarizePrivatePlacementFailuresV1, type PrivatePlacementFailureStateV1 } from '../rfc64/private-placement-failure-state-v1.js';
import { isFinalizedPlacementWarmingV1, finalizedPlacementAuthorityObservationV1, readFinalizedPlacementAuthorityV1, resolveFinalizedPlacementAdmissionDecisionV1, type FinalizedPlacementAdmissionDecisionV1, type FinalizedPlacementAuthorityV1 } from './finalized-placement-decision.js';
import { SwmCatalogAuthorityNotReady } from './swm-inventory-write.js';
import { FinalizedPrivateRepairRetryV1 } from './finalized-private-repair-retry.js';
import { finalizedPrivateRepairKeyV1 } from './finalized-private-placement-key.js';
import type { CatalogPlacementTimingV1, CatalogPlacementAttemptV1, CatalogPlacementWaiterObserverV1, FinalizedPrivatePlacementQueueStatusV1 } from './catalog-placement-timing.js';
import type { FullCatalogParkingV1 } from './full-catalog-parking.js';
import { FinalizedPrivatePlacementWaitersV1 } from './finalized-private-placement-waiters.js';
import { createMainThreadTimeSlice } from '../main-thread-time-slice.js';
import { NextTurnRecurringTaskV1 } from './next-turn-recurring-task.js';

interface RetryEntry {
  readonly key: string;
  readonly repair: Rfc64FinalizedPrivatePlacementRepairV1;
  readonly retry: FinalizedPrivateRepairRetryV1;
  failureHistoryRead: boolean;
  attempts: number;
  /** GH#3134 — the decision under the available authority last read, and its lane revision. */
  decided?: Readonly<{ revision: string; decision: FinalizedPlacementAdmissionDecisionV1 }>;
}
interface ResetPlan {
  readonly repair: Rfc64FinalizedPrivatePlacementRepairV1;
  readonly key: string;
  readonly state: PrivatePlacementFailureStateV1 | null;
}
interface GraphLane {
  readonly id: ContextGraphIdV1;
  readonly entries: Set<RetryEntry>;
  revision?: string;
  awaitingPolicy?: boolean;
}

// Keep every distinct wake for each graph. A transient listing failure can
// spend the retry for a due wake without consuming a later sibling's wake.
class RestoredDeadlines {
  readonly #due = new Map<string, Map<number, 'initial' | 'retry'>>();
  listed(): void { this.#due.clear(); }
  reset(id: string): void { this.#due.delete(id); }
  observe(id: string, at: number | null): void {
    if (at === null) return;
    const wakes = this.#due.get(id) ?? new Map<number, 'initial' | 'retry'>();
    wakes.set(at, 'initial');
    this.#due.set(id, wakes);
  }
  listingFailed(now: number, retryAt: number, periodic: boolean): void {
    for (const [id, wakes] of this.#due) {
      let retry = false;
      for (const [at, kind] of wakes) {
        if (at > now) continue;
        wakes.delete(at);
        if (kind === 'initial' || periodic) retry = true;
      }
      if (retry && !wakes.has(retryAt)) wakes.set(retryAt, 'retry');
      if (!wakes.size) this.#due.delete(id);
    }
  }
  earliest(): number {
    let at = Infinity;
    for (const wakes of this.#due.values()) for (const due of wakes.keys()) at = Math.min(at, due);
    return at;
  }
}

/** GH#3134 — one graph's authority as a pass read it since its last await. */
interface GraphRead {
  readonly authority: FinalizedPlacementAuthorityV1;
  /** The lane revision; undefined while the authority is unavailable. */
  readonly revision: string | undefined;
  /** An unavailable authority over a pending reset: the lane's waiters are released already. */
  blocked: boolean;
}
interface PassState {
  readonly blockedGraphs: Set<ContextGraphIdV1>;
  /** Cleared at every await: nothing read before one admits a marker after it. */
  readonly graphs: Map<string, GraphRead>;
}
type LaneReconciliation =
  | { readonly kind: 'decision'; readonly decision: FinalizedPlacementAdmissionDecisionV1; readonly resetCommitted: boolean }
  | { readonly kind: 'blocked'; readonly resetCommitted: false };
const BLOCKED: LaneReconciliation = Object.freeze({ kind: 'blocked', resetCommitted: false });
export type PrivatePlacementAttemptV1 = (
  repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>, placement: CatalogPlacementAttemptV1,
) => import('../rfc64/swm-inventory-shadow-runtime-v1.js').InventoryAdmissionV1<unknown>;

interface Dependencies {
  listFinalizedPrivateRepairsAsync(signal: AbortSignal): Promise<readonly Rfc64FinalizedPrivatePlacementRepairV1[]>;
  listFinalizedPrivateRepairs(): readonly Rfc64FinalizedPrivatePlacementRepairV1[];
  readFinalizedPlacementAuthority(contextGraphId: string): FinalizedPlacementAuthorityV1;
  readonly repairFinalizedPrivatePlacement: PrivatePlacementAttemptV1;
  readPrivateFailure(repair: Rfc64FinalizedPrivatePlacementRepairV1): PrivatePlacementFailureStateV1 | null;
  writePrivateFailures(entries: readonly Rfc64PrivatePlacementFailureWriteV1[]): void;
  warn(ctx: OperationContext, message: string): void;
}
interface Options {
  readonly retryIntervalMs: number;
  readonly timing: () => CatalogPlacementTimingV1;
  readonly fullCatalogs: FullCatalogParkingV1;
  readonly ctx: OperationContext;
}
export interface Rfc64FinalizedPrivatePlacementRepairRequestV1 {
  readonly accepted: boolean;
  /** Settles after this exact repair's first admitted attempt; publication never waits on it. */
  readonly whenAttempted: Promise<void>;
}

function refused(observer?: CatalogPlacementWaiterObserverV1): Rfc64FinalizedPrivatePlacementRepairRequestV1 {
  try { observer?.released(); } catch { /* Observation cannot prevent waiter settlement. */ }
  return Object.freeze({ accepted: false, whenAttempted: Promise.resolve() });
}

/** A lazy run. Closing admission also fences requests before the first run exists. */
export class FinalizedPrivatePlacementOwnerV1 {
  readonly #pendingResets = new Set<string>();
  #run?: PrivatePlacementRun;
  #accepting = true;
  start(): void { this.#accepting = true; }
  constructor(
    private readonly dependencies: Dependencies,
    private readonly options: Pick<Options, 'timing' | 'fullCatalogs'>,
    private readonly interval: () => number,
  ) {}

  #ensure(ctx: OperationContext, interval?: number): PrivatePlacementRun {
    return this.#run ??= new PrivatePlacementRun(this.dependencies,
      { ...this.options, retryIntervalMs: interval ?? this.interval(), ctx }, this.#pendingResets);
  }

  get running(): boolean { return this.#run?.running ?? false; }
  get retryIntervalMs(): number | undefined { return this.#run?.retryIntervalMs; }
  refresh(ctx: OperationContext, interval: number): void {
    if (this.#accepting) this.#ensure(ctx, interval).requestPass();
  }
  request(ctx: OperationContext, repair: Rfc64FinalizedPrivatePlacementRepairV1, observer?: CatalogPlacementWaiterObserverV1) {
    this.options.timing().owed(finalizedPrivateRepairKeyV1(repair));
    return this.#accepting ? this.#ensure(ctx).request(repair, observer) : refused(observer);
  }
  retryFailed(ctx: OperationContext): number {
    if (!this.#accepting) throw new Error('Catalog repair owner is closed');
    return this.#ensure(ctx).retryFailed();
  }
  authoringActive(id: string): boolean {
    return readFinalizedPlacementAuthorityV1(() => this.dependencies.readFinalizedPlacementAuthority(id)).status === 'active';
  }
  observeLaneAvailability(id: string, wasAuthoring = false): void {
    if (!this.#run && !wasAuthoring) return;
    // Receiver selection and the effective authoring lane can differ under
    // directly accepted compatibility policies. Only an inactive lane is an edge.
    const authority = readFinalizedPlacementAuthorityV1(() => this.dependencies.readFinalizedPlacementAuthority(id));
    if (wasAuthoring && authority.status === 'inactive') this.#pendingResets.add(id);
    this.#run?.observeLaneAvailability(id, authority);
  }
  policyReady(id: string): void {
    if (this.#accepting) this.#run?.policyReady(id);
  }
  status(): Readonly<FinalizedPrivatePlacementQueueStatusV1> {
    return this.#run?.status() ?? this.options.timing().queueStatus({ count: 0, oldestRequestedAt: undefined }, false);
  }
  whenIdle(): Promise<void> { return this.#run?.whenIdle() ?? Promise.resolve(); }
  closeAdmission(): void {
    this.#accepting = false;
    this.#run?.closeAdmission();
  }
  async close(): Promise<void> {
    this.closeAdmission();
    try { await this.#run?.close(); }
    finally { this.#run = undefined; }
  }
}

class PrivatePlacementRun {
  get retryIntervalMs(): number { return this.#options.retryIntervalMs; }
  readonly #dependencies: Dependencies;
  readonly #options: Options;
  readonly #retries = new Map<string, RetryEntry>();
  readonly #lanes = new Map<string, GraphLane>();
  readonly #waiters = new FinalizedPrivatePlacementWaitersV1();
  readonly #pendingResets: Set<string>;
  readonly #restored = new RestoredDeadlines();
  readonly #runner: NextTurnRecurringTaskV1;
  #arrivedDuringListing: Map<string, ContextGraphIdV1> | undefined;
  #wakeTimer: ReturnType<typeof setTimeout> | undefined;
  #pollAt = Infinity;
  get retryDelayMs(): number { return this.retryIntervalMs || 5_000; }

  constructor(dependencies: Dependencies, options: Options, pendingResets: Set<string>) {
    this.#dependencies = dependencies;
    this.#options = options;
    this.#pendingResets = pendingResets;
    this.#runner = new NextTurnRecurringTaskV1(new CoalescingRecurringTask({
      retryIntervalMs: 0, // The earliest repair deadline owns the only timer.
      runPass: async signal => {
        let failed = false;
        try { await this.#runPass(signal); }
        catch (error) { failed = true; throw error; }
        finally {
          options.timing().passEnded();
          options.fullCatalogs.passEnded();
          // Failed queue reads must not spin on an already-due waiter.
          this.#scheduleWake(failed);
        }
      },
      onError: error => this.#warn('catalog_private_repair_pass_failed', error),
      closingMessage: 'RFC-64 finalized-private placement repair closing',
    }));
  }

  get running(): boolean { return this.#runner.running; }
  get closed(): boolean { return this.#runner.closed; }
  requestPass(): boolean { return this.#runner.requestNextTurn(); }
  whenIdle(): Promise<void> { return this.#runner.whenIdle(); }

  #drain?: Promise<void>;

  #lane(id: string): GraphLane {
    let lane = this.#lanes.get(id);
    if (!lane) {
      lane = { id: id as ContextGraphIdV1, entries: new Set() };
      this.#lanes.set(id, lane);
    }
    return lane;
  }

  policyReady(id: string): void {
    if (this.closed || !this.#lanes.get(id)?.awaitingPolicy) return;
    // The previous due timer was consumed while waiting for policy. Give the
    // acceptance wake the same bounded listing retry as a restored deadline.
    this.#restored.observe(id, Date.now());
    this.requestPass();
  }

  /** A confirmed inactive edge may precede the very first authority read. */
  observeLaneAvailability(contextGraphId: string, authority: FinalizedPlacementAuthorityV1): void {
    const lane = this.#lane(contextGraphId);
    try {
      this.#commitLaneReset(lane, laneRevisionV1(authority));
    } catch (error) { this.#warn('catalog_private_repair_lane_reset_failed', error); }
  }

  request(repair: Rfc64FinalizedPrivatePlacementRepairV1, observer?: CatalogPlacementWaiterObserverV1): Rfc64FinalizedPrivatePlacementRepairRequestV1 {
    const key = finalizedPrivateRepairKeyV1(repair);
    this.#arrivedDuringListing?.set(key, repair.contextGraphId);
    if (this.closed) return refused(observer);
    let laneAccepts = false;
    let decision: FinalizedPlacementAdmissionDecisionV1;
    try {
      decision = resolveFinalizedPlacementAdmissionDecisionV1(repair, () => this.#readAuthority(repair.contextGraphId));
      if (isFinalizedPlacementWarmingV1(decision)) this.#lane(repair.contextGraphId).awaitingPolicy = true;
      if (decision.status === 'unavailable') throw decision.error;
      laneAccepts = decision.status === 'ready';
    }
    finally {
      // A refused durable marker still needs a bounded liveness pass.
      if (!laneAccepts && this.retryIntervalMs > 0) this.#scheduleWake(false);
    }
    if (!laneAccepts) {
      try { this.observeLaneAvailability(repair.contextGraphId, this.#readAuthority(repair.contextGraphId)); }
      catch (error) { this.#warn('catalog_private_repair_lane_reset_failed', error); }
      return refused(observer);
    }
    const waiter = this.#waiters.add(key, this.#options.timing().now(), observer);
    // Keep durable queue listing and repair work off the caller's stack.
    if (!this.requestPass()) { waiter.withdraw(); return refused(observer); }
    return Object.freeze({ accepted: true, whenAttempted: waiter.whenAttempted });
  }

  status(): Readonly<FinalizedPrivatePlacementQueueStatusV1> {
    return Object.freeze({ ...this.#options.timing().queueStatus(this.#waiters.summary(), this.running),
      failures: summarizePrivatePlacementFailuresV1([...this.#retries.values()].map(entry => entry.retry.snapshot())) });
  }

  /** Commit every reset before changing memory, generations or wakeups. */
  retryFailed(): number {
    if (this.closed) throw new Error('Private placement owner is closed');
    const resets: ResetPlan[] = [];
    for (const repair of this.#dependencies.listFinalizedPrivateRepairs()) {
      const reset = this.#prepareReset(repair, finalizedPrivateRepairKeyV1(repair));
      if (reset.state) resets.push(reset);
    }
    if (!resets.length) return 0;
    this.#commitResets(resets);
    this.requestPass();
    return resets.length;
  }

  closeAdmission(): void {
    if (this.#drain) return;
    clearTimeout(this.#wakeTimer);
    this.#wakeTimer = undefined;
    this.#drain = this.#runner.close().finally(() => this.#waiters.releaseAll());
    // close() observes the rejection after the inventory observers drain.
    void this.#drain.catch(() => {});
  }

  async close(): Promise<void> {
    this.closeAdmission();
    await this.#drain;
    // The placement owner retains these edges across runs. The public service may
    // already be detached, so unavailable authority leaves the reset owed.
    try {
      // A detached service has no usable revision. Carry the edge into
      // startup's full pass without scanning a potentially large backlog.
      const ready = new Set<string>();
      for (const id of this.#pendingResets) {
        if (laneRevisionV1(this.#readAuthority(id)) !== undefined) ready.add(id);
      }
      if (ready.size) {
        this.#applyPendingResets(ready, this.#dependencies.listFinalizedPrivateRepairs()
          .filter(repair => ready.has(repair.contextGraphId))
          .map(repair => ({ repair, key: finalizedPrivateRepairKeyV1(repair) })));
      }
    } catch (cause) {
      throw new DeferredCatalogResetV1('Private lane reset deferred until catalog restart', { cause });
    } finally {
      this.#retries.clear();
      this.#lanes.clear();
    }
  }

  #registerSnapshot(queued: readonly { repair: Rfc64FinalizedPrivatePlacementRepairV1; key: string }[],
    currentKeys = new Set(queued.map(row => row.key)), arrivingGraphs = new Set<string>()): void {
    for (const { repair, key } of queued) this.#entry(repair, key);
    for (const key of this.#retries.keys()) if (!currentKeys.has(key)) this.#forget(key, true);
    this.#restored.listed();
    for (const id of this.#pendingResets) {
      if (!this.#lanes.get(id)?.entries.size && !arrivingGraphs.has(id)) this.#pendingResets.delete(id);
    }
    for (const [graph, lane] of this.#lanes) {
      if (lane.entries.size === 0 && !arrivingGraphs.has(graph)) this.#lanes.delete(graph);
    }
  }

  #entry(repair: Rfc64FinalizedPrivatePlacementRepairV1, key = finalizedPrivateRepairKeyV1(repair)): RetryEntry {
    let entry = this.#retries.get(key);
    if (!entry) {
      entry = { key, repair, retry: new FinalizedPrivateRepairRetryV1(), failureHistoryRead: false, attempts: 0 };
      this.#retries.set(key, entry);
      const lane = this.#lane(repair.contextGraphId);
      lane.entries.add(entry);
    }
    return entry;
  }

  #forget(key: string, preserveLane = false): void {
    const entry = this.#retries.get(key);
    if (!entry) return;
    this.#retries.delete(key);
    const lane = this.#lanes.get(entry.repair.contextGraphId)!;
    lane.entries.delete(entry);
    if (!preserveLane && !lane.entries.size) this.#lanes.delete(lane.id);
  }

  #readAuthority(contextGraphId: string): FinalizedPlacementAuthorityV1 {
    return readFinalizedPlacementAuthorityV1(() => this.#dependencies.readFinalizedPlacementAuthority(contextGraphId));
  }

  #commitLaneReset(lane: GraphLane, revision: string | undefined): boolean {
    if (revision === undefined) return false;
    if (lane.revision !== undefined && lane.revision !== revision) this.#pendingResets.add(lane.id);
    // Initial discovery can yield before any siblings are registered. Remember
    // every observed edge, but defer its durable reset until the complete snapshot
    // is registered. Even an inactive/active round trip must retain the obligation.
    if (this.#arrivedDuringListing || lane.entries.size === 0 || !this.#pendingResets.has(lane.id)) {
      lane.revision = revision;
      return false;
    }
    // An obsolete deadline must not wake a lane whose reset is pending.
    this.#restored.reset(lane.id);
    this.#applyPendingResets([lane.id], lane.entries);
    // Publish the graph transition only after the complete durable batch commits.
    lane.revision = revision;
    return true;
  }

  #applyPendingResets(ids: Iterable<string>, siblings: Iterable<{ repair: Rfc64FinalizedPrivatePlacementRepairV1; key: string }>): void {
    const resets = Array.from(siblings, ({ repair, key }) => this.#prepareReset(repair, key));
    this.#commitResets(resets);
    for (const id of ids) this.#pendingResets.delete(id);
  }

  /** Unread evidence is not absence; a reset must resolve it before consuming its edge. */
  #prepareReset(repair: Rfc64FinalizedPrivatePlacementRepairV1, key: string): ResetPlan {
    const entry = this.#retries.get(key);
    const previous = entry?.failureHistoryRead ? entry.retry.snapshot()
      : this.#dependencies.readPrivateFailure(repair) ?? entry?.retry.snapshot();
    return { repair, key, state: previous ? resetPrivatePlacementFailureStateV1(previous) : null };
  }

  #restoreFailureHistory(entry: RetryEntry): boolean {
    if (entry.failureHistoryRead) return true;
    try {
      entry.retry.restore(this.#dependencies.readPrivateFailure(entry.repair), Date.now());
      entry.failureHistoryRead = true;
      return true;
    } catch { return false; } // Unread hints cannot park owed work or authorize overwriting old evidence.
  }

  /** Persist the prepared evidence before fencing any loaded scheduling generation. */
  #commitResets(resets: readonly ResetPlan[]): void {
    const writes = resets.filter((reset): reset is ResetPlan & Rfc64PrivatePlacementFailureWriteV1 => reset.state !== null);
    if (writes.length) this.#dependencies.writePrivateFailures(writes.map(({ repair, state }) => ({ repair, state })));
    // Lane resets also fence loaded entries that have not recorded a failure yet.
    for (const { key, state } of resets) {
      const entry = this.#retries.get(key);
      if (entry) { entry.retry.retryNow(state); entry.failureHistoryRead = true; }
    }
  }

  #releaseLaneWaiters(lane: GraphLane, inFlightKey?: string): void {
    // Waiters are few; a lane can hold thousands of parked siblings (GH#3134).
    for (const key of this.#waiters.keys()) {
      const entry = this.#retries.get(key);
      if (entry !== undefined && key !== inFlightKey && lane.entries.has(entry)) this.#waiters.release(key);
    }
  }

  /** One graph's authority, read once between awaits of a pass (GH#3134). */
  #graphRead(contextGraphId: string, pass: PassState): GraphRead {
    let read = pass.graphs.get(contextGraphId);
    if (read === undefined) {
      const authority = this.#readAuthority(contextGraphId);
      read = { authority, revision: laneRevisionV1(authority), blocked: false };
      pass.graphs.set(contextGraphId, read);
    }
    return read;
  }

  /** The marker's decision under `read`; one made under an available authority is kept while the lane revision stays. */
  #decision(entry: RetryEntry, repair: Rfc64FinalizedPrivatePlacementRepairV1, read: GraphRead): FinalizedPlacementAdmissionDecisionV1 {
    const { revision } = read;
    if (revision !== undefined && entry.decided?.revision === revision) return entry.decided.decision;
    const decision = resolveFinalizedPlacementAdmissionDecisionV1(repair, () => read.authority);
    entry.decided = revision === undefined ? undefined : Object.freeze({ revision, decision });
    return decision;
  }

  /** Graph authority resets commit before independently classifying marker compatibility. */
  #reconcileLane(entry: RetryEntry, repair: Rfc64FinalizedPrivatePlacementRepairV1, pass: PassState, inFlightKey?: string): LaneReconciliation {
    const contextGraphId = repair.contextGraphId;
    if (pass.blockedGraphs.has(contextGraphId)) return BLOCKED;
    const read = this.#graphRead(contextGraphId, pass);
    if (read.blocked) return BLOCKED;
    const lane = this.#lanes.get(contextGraphId)!;
    lane.awaitingPolicy = read.authority.status === 'unavailable';
    if (lane.awaitingPolicy && this.#pendingResets.has(lane.id)) {
      this.#restored.reset(lane.id);
      this.#releaseLaneWaiters(lane, inFlightKey);
      // Until the next await nothing reads differently or adds a waiter.
      read.blocked = true;
      return BLOCKED;
    }
    try {
      const resetCommitted = this.#commitLaneReset(lane, read.revision);
      return { kind: 'decision', decision: this.#decision(entry, repair, read), resetCommitted };
    } catch (error) {
      pass.blockedGraphs.add(contextGraphId);
      this.#releaseLaneWaiters(lane, inFlightKey);
      this.#warn('catalog_private_repair_lane_reset_failed', error);
      return BLOCKED;
    }
  }

  async #loadSnapshot(signal: AbortSignal) {
    const repairs = await this.#dependencies.listFinalizedPrivateRepairsAsync(signal);
    const checkpoint = createMainThreadTimeSlice({ sliceMs: 8, maxIterations: 32 });
    const queued: Array<{ repair: Rfc64FinalizedPrivatePlacementRepairV1; key: string }> = [];
    const currentKeys = new Set<string>();
    for (const repair of repairs) {
      if (signal.aborted) return;
      const key = finalizedPrivateRepairKeyV1(repair);
      queued.push({ repair, key });
      currentKeys.add(key);
      const pause = checkpoint();
      if (pause) await pause;
    }
    if (signal.aborted) return;
    return { queued, currentKeys, checkpoint };
  }

  async #runPass(signal: AbortSignal): Promise<void> {
    if (this.closed) return;
    const timing = this.#options.timing();
    const arrivedDuringListing = new Map<string, ContextGraphIdV1>();
    this.#arrivedDuringListing = arrivedDuringListing;
    timing.passReading();
    let snapshot;
    try {
      snapshot = await this.#loadSnapshot(signal);
    } catch (error) {
      const now = Date.now();
      this.#restored.listingFailed(now, now + this.retryDelayMs, this.retryIntervalMs > 0);
      throw error;
    } finally {
      this.#arrivedDuringListing = undefined;
    }
    if (!snapshot || signal.aborted) return;
    const { queued, currentKeys, checkpoint } = snapshot;
    timing.passStarted(currentKeys);
    for (const key of arrivedDuringListing.keys()) timing.owed(key);
    // Establish every queued sibling before the first awaited placement. A lane
    // notification during that attempt must also reset later parked siblings.
    this.#registerSnapshot(queued, currentKeys, new Set<string>(arrivedDuringListing.values()));
    for (const key of this.#waiters.keys()) if (!currentKeys.has(key) && !arrivedDuringListing.has(key)) this.#waiters.release(key);
    this.#options.fullCatalogs.passStarted(currentKeys);
    const pass: PassState = { blockedGraphs: new Set(), graphs: new Map() };
    // A parked marker needs no await of its own: a graph's authority is read once between two
    // awaits, the checkpoint's turns and the attempts (GH#3134).
    for (const { repair, key } of queued) {
      const pause = checkpoint();
      if (pause) { await pause; pass.graphs.clear(); }
      if (signal.aborted) return;
      const entry = this.#entry(repair, key);
      // Read durable hints inside the sliced loop. Lane resets still read any
      // not-yet-restored sibling before committing the complete reset batch.
      this.#restoreFailureHistory(entry);
      const lane = this.#reconcileLane(entry, repair, pass);
      if (lane.kind === 'blocked') continue;
      // Capacity still owns admission and wakeups, even after a durable scheduling reset.
      if (this.#options.fullCatalogs.park(key, repair, lane.decision.capacityScope)) { this.#waiters.release(key); continue; }
      const scheduling = entry.retry.schedule(Date.now(), isFinalizedPlacementWarmingV1(lane.decision));
      if (scheduling.kind === 'defer') { this.#waiters.release(key); continue; }
      if (scheduling.kind === 'cooldown') {
        this.#restored.observe(repair.contextGraphId, scheduling.unattendedWakeAtMs);
        timing.cooldownSkipped(); this.#waiters.cooldownSkipped(key); continue;
      }
      const attemptGeneration = entry.retry.generation;
      const placement = timing.admit(key);
      let refused = false;
      try {
        if (lane.decision.status === 'inactive') throw new CatalogRepairLaneInactiveErrorV1();
        if (lane.decision.status === 'unavailable') throw lane.decision.error;
        const admission = withDefaultStoreWorkPriority('background', () =>
          this.#dependencies.repairFinalizedPrivatePlacement(repair, placement.attempt));
        if (admission.kind === 'refused') { refused = true; continue; }
        await admission.completion;
        placement.end('completed');
        this.#forget(key);
      } catch (error) {
        entry.attempts += 1;
        placement.end('failed');
        // The attempt may have awaited: its outcome is judged on the lane as it reads now.
        pass.graphs.clear();
        const { kind } = catalogRepairDiagnosticV1(error);
        const afterAttempt = this.#reconcileLane(entry, repair, pass, key);
        if (afterAttempt.kind === 'blocked') continue;
        if (afterAttempt.resetCommitted) this.#runner.request();
        if (error instanceof SwmCatalogAuthorityNotReady) {
          // A policy refresh began while the placement waited its turn. Nothing failed: the marker
          // stays due and its history stays as it is. Acceptance wakes it, or it already came.
          if (!isFinalizedPlacementWarmingV1(afterAttempt.decision)) this.#runner.request();
          continue;
        }
        if (attemptGeneration !== entry.retry.generation) continue;
        const historyRead = this.#restoreFailureHistory(entry);
        const capacityOwned = this.#options.fullCatalogs.placementRefused(key, repair, error, afterAttempt.decision.capacityScope);
        const recorded = capacityOwned
          ? entry.retry.recordCapacityFailure(attemptGeneration, Date.now())
          : entry.retry.fail(attemptGeneration, Date.now(), this.#options.retryIntervalMs, kind);
        if (recorded) {
          try {
            if (!historyRead) throw new Error('Private placement failure history is unread');
            this.#dependencies.writePrivateFailures([{ repair, state: entry.retry.snapshot()! }]);
          }
          catch { this.#warnFailure(new CatalogRepairConditionErrorV1('persistence_unavailable',
            'Private placement failure history could not persist; owed work is retained'), entry); }
        }
        if (!capacityOwned) this.#warnFailure(error, entry);
      } finally { pass.graphs.clear(); this.#waiters.release(key, refused ? undefined : placement); }
    }
  }

  #scheduleWake(failed: boolean): void {
    clearTimeout(this.#wakeTimer); this.#wakeTimer = undefined;
    if (this.closed) return;
    const now = Date.now();
    const retryAt = now + this.retryDelayMs;
    if (this.retryIntervalMs > 0 && (this.#pollAt <= now || !Number.isFinite(this.#pollAt))) this.#pollAt = retryAt;
    let earliest = Math.min(this.#pollAt, this.#restored.earliest());
    for (const key of this.#waiters.keys()) {
      const due = this.#retries.get(key)?.retry.nextAttemptAtMs ?? now;
      earliest = Math.min(earliest, failed ? Math.max(retryAt, due) : due);
    }
    if (!Number.isFinite(earliest)) return;
    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = undefined;
      if (!this.closed) this.#runner.request();
    }, Math.min(2_147_483_647, Math.max(0, earliest - Date.now())));
    this.#wakeTimer.unref?.();
  }

  #warn(event: string, error: unknown): void {
    try { this.#dependencies.warn(this.#options.ctx, JSON.stringify({ event, diagnostic: catalogRepairDiagnosticV1(error) })); }
    catch { /* Diagnostics cannot alter lifecycle behavior. */ }
  }

  #warnFailure(error: unknown, entry: RetryEntry): void {
    try { this.#dependencies.warn(createOperationContext('system'), JSON.stringify({ event: 'catalog_private_repair_failed',
      diagnostic: catalogRepairDiagnosticV1(error), attempt: entry.attempts,
      consecutiveFailures: entry.retry.consecutiveFailures, nextAttemptAtMs: entry.retry.nextAttemptAtMs })); }
    catch { /* Diagnostics cannot alter repair state or waiter settlement. */ }
  }
}

function laneRevisionV1(authority: FinalizedPlacementAuthorityV1): string | undefined {
  const hint = finalizedPlacementAuthorityObservationV1(authority);
  return hint.kind === 'unavailable' ? undefined : JSON.stringify(hint);
}
