import type { PrivatePlacementFailureStateV1 } from './rfc64/private-placement-failure-state-v1.js';
import { FinalizedPrivatePlacementOwnerV1, type PrivatePlacementAttemptV1, type Rfc64FinalizedPrivatePlacementRepairRequestV1 } from './internal/finalized-private-placement-owner.js';
export type { Rfc64FinalizedPrivatePlacementRepairRequestV1 } from './internal/finalized-private-placement-owner.js';
// SPDX-License-Identifier: Apache-2.0
import { SwmCatalogAuthorityNotReady } from './internal/swm-inventory-write.js';
import { discoverDurableCatalogRepairsV1, newPendingRepairV1 } from './rfc64/catalog-projection-discovery-v1.js';

/** Restart-safe local SWM-inventory to catalog projection supervisor. */

import {
  assertCanonicalEvmAddress,
  assertContextGraphIdV1,
  createOperationContext,
  type CanonicalGraphScopedAuthorSealV1,
  type ContextGraphIdV1,
  type Digest32V1,
  type EvmAddressV1,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { withDefaultStoreWorkPriority } from '@origintrail-official/dkg-storage';

import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import type { Rfc64CatalogBootstrapPartitionV1 } from
  './dkg-agent-rfc64-catalog-bootstrap.js';
import { mapWithConcurrency } from './map-with-concurrency.js';
import type { Rfc64CatalogWorkloadOwnerV1 } from './rfc64/catalog-runtime-v1.js';
import { CoalescingRecurringTask } from './coalescing-recurring-task.js';
import type { Rfc64FinalizedPrivatePlacementRepairV1, Rfc64PrivatePlacementFailureWriteV1 } from
  './rfc64/finalized-private-placement-repair-store-v1.js';
import {
  catalogRepairDiagnosticV1,
  catalogRepairErrorSummaryV1,
  CatalogRepairLaneInactiveErrorV1,
  type CatalogRepairDiagnosticV1,
} from './rfc64/catalog-repair-diagnostics-v1.js';
import { CatalogRepairRetryV1, type CatalogRepairObservationV1 } from './rfc64/catalog-repair-retry-v1.js';
import {
  FullCatalogParkingV1,
  type AuthorCatalogCapacityStatusV1,
  type FullCatalogParkingDependenciesV1,
} from './internal/full-catalog-parking.js';
import {
  catalogPlacementTimingV1,
  type CatalogPlacementTimingV1,
  type CatalogPlacementWaiterObserverV1,
  type FinalizedPrivatePlacementQueueStatusV1,
} from './internal/catalog-placement-timing.js';
import type { FinalizedPlacementAuthorityV1 } from './internal/finalized-placement-decision.js';
import { retainOwedPlacementSealV1 } from './internal/owed-placement-seals.js';
import type { FinalizedRowHealCountsV1 } from './internal/finalized-row-heal.js';
import { nextUnlistableRecheckV1, type UnlistableRecheckV1 } from './internal/unlistable-shares.js';

// Match the default background store lane; repair fanout must not flood its queue.
const MAX_CONCURRENT_REPAIRS_V1 = 1;
export const DEFAULT_PROJECTION_RETRY_INTERVAL_MS_V1 = 5_000;

export type Rfc64PublicCatalogAuthorRepairOutcomeV1 =
  | 'pending'
  | 'reconciled'
  | 'no-inventory'
  | 'failed';

export interface Rfc64PublicCatalogAuthorRepairStatusV1 {
  readonly contextGraphId: ContextGraphIdV1;
  readonly authorAddress: EvmAddressV1;
  readonly outcome: Rfc64PublicCatalogAuthorRepairOutcomeV1;
  readonly attempts: number;
  readonly inventoryHeadObjectDigest: Digest32V1 | null;
  readonly catalogVersion: string | null;
  readonly inventoryRowCount: string | null;
  readonly lastError: string | null;
  readonly updatedAtMs: number | null;
  readonly diagnostic: Readonly<CatalogRepairDiagnosticV1> | null;
  readonly consecutiveFailures: number;
  readonly nextAttemptAtMs: number | null;
}

export interface Rfc64SwmCatalogProjectionSupervisorStatusV1 {
  readonly running: boolean;
  readonly pass: number;
  readonly retryIntervalMs: number;
  readonly lastPassStartedAtMs: number | null;
  readonly lastPassCompletedAtMs: number | null;
  readonly repairs: readonly Rfc64PublicCatalogAuthorRepairStatusV1[];
  /** GH#3081 — aggregate finalized-private queue evidence; observation only. */
  readonly finalizedPrivatePlacement: Readonly<FinalizedPrivatePlacementQueueStatusV1>;
  /** GH#3134 — aggregate: author catalogs at their row cap and the placements parked for them. */
  readonly authorCatalogCapacity?: Readonly<AuthorCatalogCapacityStatusV1>;
  /** GH#3134 — the sweeps of finalized assets' inventory rows, once the node has run one. */
  readonly finalizedRowHeal?: Readonly<FinalizedRowHealCountsV1>;
}

export interface MutableAuthorRepairStatusV1 {
  readonly contextGraphId: ContextGraphIdV1;
  readonly authorAddress: EvmAddressV1;
  outcome: Rfc64PublicCatalogAuthorRepairOutcomeV1;
  attempts: number;
  inventoryHeadObjectDigest: Digest32V1 | null;
  catalogVersion: string | null;
  inventoryRowCount: string | null;
  lastError: string | null;
  updatedAtMs: number | null;
  dirty: boolean;
  pendingMutationRequest: boolean;
  /** Set while the last list left shares out that can't be listed as they are. */
  unlistableRecheck?: UnlistableRecheckV1;
  diagnostic: Readonly<CatalogRepairDiagnosticV1> | null;
  readonly retry: CatalogRepairRetryV1;
}

interface ProjectionSupervisorStateV1 {
  readonly retryIntervalMs?: number;
  readonly repairs: MutableAuthorRepairStatusV1[];
  readonly runner: CoalescingRecurringTask;
  publicMutationTimer: ReturnType<typeof setTimeout> | undefined;
  pass: number;
  lastPassStartedAtMs: number | null;
  lastPassCompletedAtMs: number | null;
}

type ProjectionReconciliationV1 = Awaited<ReturnType<
  DKGAgent['reconcileRfc64PublicCatalogFromSwmInventoryV1']
>>;

interface ProjectionOwnerDependenciesV1 {
  readonly readPrivateFailure: (repair: Rfc64FinalizedPrivatePlacementRepairV1) => PrivatePlacementFailureStateV1 | null;
  readonly writePrivateFailures: (entries: readonly Rfc64PrivatePlacementFailureWriteV1[]) => void;
  readonly resolvePartition: () => Rfc64CatalogBootstrapPartitionV1 | undefined;
  readonly listDurableInventoryScopes: () => readonly Readonly<{ contextGraphId: ContextGraphIdV1; authorAddress: EvmAddressV1 }>[];
  readonly listLocalAuthorAddresses: () => readonly EvmAddressV1[];
  readonly acceptsPublicRootLane: (contextGraphId: ContextGraphIdV1) => boolean;
  readonly readFinalizedPlacementAuthority: (contextGraphId: string) => FinalizedPlacementAuthorityV1;
  /** GH#3134 — the sweep counts of finalized assets' inventory rows, once the node has run a sweep. */
  readonly readFinalizedRowHealCounts?: () => FinalizedRowHealCountsV1 | undefined;
  readonly readRepairObservation: (
    contextGraphId: ContextGraphIdV1, authorAddress: EvmAddressV1,
  ) => CatalogRepairObservationV1;
  readonly listFinalizedPrivateRepairsAsync: (signal: AbortSignal) => Promise<readonly Rfc64FinalizedPrivatePlacementRepairV1[]>;
  readonly listFinalizedPrivateRepairs: () => readonly Readonly<
    Rfc64FinalizedPrivatePlacementRepairV1
  >[];
  /** `placement` is the admitted attempt's recorder (GH#3081, observation only). */
  readonly repairFinalizedPrivatePlacement: PrivatePlacementAttemptV1;
  readonly reconcile: (params: Readonly<{
    readonly contextGraphId: ContextGraphIdV1;
    readonly authorAddress: EvmAddressV1;
    readonly signal: AbortSignal;
  }>) => Promise<ProjectionReconciliationV1>;
  /** GH#3134 — one author catalog scope's applied-head row; frees the placements parked on a full catalog. */
  readonly readAppliedCatalogHead?: FullCatalogParkingDependenciesV1['readAppliedCatalogHead'];
  readonly warn: (ctx: OperationContext, message: string) => void;
  /** GH#3081 — the placement timing to record into, resolved at each use; the owner's own by default. */
  readonly placementTiming?: () => CatalogPlacementTimingV1;
}

/** Feature-local owner for projection admission, mutable repair state, and its runner. */
export class Rfc64SwmCatalogProjectionOwnerV1 implements Rfc64CatalogWorkloadOwnerV1 {
  readonly #dependencies: ProjectionOwnerDependenciesV1;
  readonly #fullCatalogs: FullCatalogParkingV1;
  #state: ProjectionSupervisorStateV1 | undefined;
  readonly #privatePlacement: FinalizedPrivatePlacementOwnerV1;
  #phase: 'open' | 'draining-observers' | 'closing' | 'closed' = 'open';

  get #publicClosed(): boolean {
    return this.#phase === 'closing' || this.#phase === 'closed';
  }
  #discoveryPending = false;

  constructor(dependencies: ProjectionOwnerDependenciesV1) {
    this.#dependencies = dependencies;
    const timing = dependencies.placementTiming ?? (() => catalogPlacementTimingV1(this));
    this.#fullCatalogs = new FullCatalogParkingV1(dependencies);
    this.#privatePlacement = new FinalizedPrivatePlacementOwnerV1(dependencies,
      { timing, fullCatalogs: this.#fullCatalogs },
      () => dependencies.resolvePartition()?.retryIntervalMs ?? DEFAULT_PROJECTION_RETRY_INTERVAL_MS_V1);
  }

  authoringActive(id: string): boolean { return this.#privatePlacement.authoringActive(id); }
  policyReady(id: string): void { this.#privatePlacement.policyReady(id); }

  observeLaneAvailability(contextGraphId: string, wasAuthoring = false): void {
    // An already admitted attempt can still persist a failure during close.
    this.#privatePlacement.observeLaneAvailability(contextGraphId, wasAuthoring);
    if (this.#publicClosed) return;
    for (const repair of this.#state?.repairs ?? []) {
      if (repair.contextGraphId !== contextGraphId) continue;
      try {
        if (!this.#dependencies.acceptsPublicRootLane(repair.contextGraphId)) {
          repair.retry.observe({ kind: 'inactive' });
        }
      } catch { /* Scheduling hints must not reject a subscription transition. */ }
    }
  }

  start(ctx: OperationContext): void {
    if (this.#phase === 'closing' || this.#phase === 'draining-observers') {
      throw new Error('RFC-64 projection is closing. Retry startup after retirement.');
    }
    this.#closing = undefined;
    this.#phase = 'open';
    this.#privatePlacement.start();
    this.refresh(ctx);
  }

  refresh(ctx: OperationContext): void {
    if (this.#publicClosed) return;
    const partition = this.#dependencies.resolvePartition();
    const localAuthors = this.#dependencies.listLocalAuthorAddresses();
    const repairs: MutableAuthorRepairStatusV1[] = [];
    const candidates = (partition?.track2Policies ?? [])
      .filter(({ policyEnvelope }) => this.#dependencies.acceptsPublicRootLane(policyEnvelope.payload.contextGraphId as ContextGraphIdV1)).flatMap(({ policyEnvelope }) =>
      localAuthors.map(authorAddress => ({ contextGraphId: policyEnvelope.payload.contextGraphId as ContextGraphIdV1, authorAddress })));
    discoverDurableCatalogRepairsV1(() => candidates, repairs, newPendingRepairV1, error => { throw error; });
    this.#discoverDurableRepairs(repairs, ctx);
    // Discover even an empty private queue in the background, never by decoding
    // its durable markers on the startup caller's stack.
    const retryIntervalMs = partition?.retryIntervalMs ?? DEFAULT_PROJECTION_RETRY_INTERVAL_MS_V1;
    this.#privatePlacement.refresh(ctx, retryIntervalMs);
    const existing = this.#state;
    if (existing !== undefined) {
      if (existing.runner.closed) return;
      let publicRepairRequested = false;
      for (const repair of repairs) {
        const current = existing.repairs.find((candidate) => (
          candidate.contextGraphId === repair.contextGraphId
          && candidate.authorAddress === repair.authorAddress
        ));
        if (current === undefined) {
          existing.repairs.push(repair);
          publicRepairRequested = true;
        }
      }
      for (const current of existing.repairs) {
        const changed = this.#observeRevision(current.retry, current.contextGraphId, current.authorAddress);
        if (changed) {
          current.pendingMutationRequest = true;
          current.dirty = true;
          publicRepairRequested = true;
        }
        if ((changed || current.outcome === 'failed') && current.retry.eligible(Date.now())) {
          current.dirty = true;
          publicRepairRequested = true;
        }
      }
      if (publicRepairRequested) existing.runner.request();
      return;
    }
    this.#state = this.#createState(retryIntervalMs, repairs, ctx);
    if (repairs.length > 0 || this.#discoveryPending) this.#state.runner.request();
  }

  request(params: Readonly<{
    readonly contextGraphId: ContextGraphIdV1;
    readonly authorAddress: EvmAddressV1;
    readonly ctx: OperationContext;
  }>): boolean {
    if (this.#publicClosed) return false;
    if (!this.#dependencies.acceptsPublicRootLane(params.contextGraphId)) {
      this.#state?.repairs.find((repair) => repair.contextGraphId === params.contextGraphId
        && repair.authorAddress === params.authorAddress)?.retry.observe({ kind: 'inactive' });
      return false;
    }
    const state = this.#ensureState(params.ctx);
    if (state.runner.closed) return false;
    let repair = state.repairs.find(
      (candidate) => candidate.contextGraphId === params.contextGraphId
        && candidate.authorAddress === params.authorAddress,
    );
    if (repair === undefined) {
      repair = newPendingRepairV1(params.contextGraphId, params.authorAddress);
      state.repairs.push(repair);
    }
    const changed = this.#observeRevision(repair.retry, repair.contextGraphId, repair.authorAddress);
    if (changed === undefined || changed) {
      repair.pendingMutationRequest = true;
      repair.dirty = true;
    }
    if (!repair.retry.eligible(Date.now())) {
      // A cheap pass arms the pending mutation's deadline without admitting
      // canonical store work before the unchanged failure cooldown expires.
      if (repair.pendingMutationRequest) state.runner.request();
      return true;
    }
    repair.dirty = true;
    return state.runner.request();
  }

  /** Enqueue one already-durable chain-confirmed private placement; accepted or not, its marker is owed. */
  requestFinalizedPrivate(params: Readonly<{
    readonly repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>;
    readonly ctx: OperationContext;
    /** GH#3081 — told about this waiter's cooldown skips and the attempt that releases it. */
    readonly observer?: CatalogPlacementWaiterObserverV1;
  }>): Rfc64FinalizedPrivatePlacementRepairRequestV1 {
    return this.#privatePlacement.request(params.ctx, params.repair, params.observer);
  }

  #ensureState(ctx: OperationContext): ProjectionSupervisorStateV1 {
    if (this.#state !== undefined) return this.#state;
    const retryIntervalMs = this.#dependencies.resolvePartition()?.retryIntervalMs ?? DEFAULT_PROJECTION_RETRY_INTERVAL_MS_V1;
    return this.#state = this.#createState(retryIntervalMs, [], ctx);
  }

  status(): Readonly<Rfc64SwmCatalogProjectionSupervisorStatusV1> | null {
    const state = this.#state;
    if (!state && this.#privatePlacement.retryIntervalMs === undefined) return null;
    const repairs = state?.repairs ?? [];
    return Object.freeze({
      running: !!state?.runner.running || this.#privatePlacement.running,
      pass: state?.pass ?? 0,
      retryIntervalMs: state?.retryIntervalMs ?? this.#privatePlacement.retryIntervalMs ?? 0,
      lastPassStartedAtMs: state?.lastPassStartedAtMs ?? null,
      lastPassCompletedAtMs: state?.lastPassCompletedAtMs ?? null,
      repairs: Object.freeze(repairs.map(({
        dirty: _dirty, pendingMutationRequest: _pendingMutationRequest, unlistableRecheck: _unlistableRecheck, retry, ...repair
      }) => (
        Object.freeze({ ...repair, consecutiveFailures: retry.consecutiveFailures,
          nextAttemptAtMs: retry.nextAttemptAtMs })
      ))),
      finalizedPrivatePlacement: this.#privatePlacement.status(),
      authorCatalogCapacity: this.#fullCatalogs.status(repairs),
      finalizedRowHeal: this.#dependencies.readFinalizedRowHealCounts?.(),
    });
  }

  /** Operator action: retain every obligation, clear only scheduling hints for still-owed failed rows. */
  retryFailedPrivate(ctx: OperationContext): number {
    return this.#privatePlacement.retryFailed(ctx);
  }

  async whenIdle(): Promise<void> {
    await Promise.all([this.#state?.runner.whenIdle(), this.#privatePlacement.whenIdle()]);
  }

  closeAdmission(): void {
    // Already admitted observers can still owe a public projection during their drain.
    if (this.#phase !== 'open') return;
    this.#phase = 'draining-observers';
    this.#privatePlacement.closeAdmission();
  }

  #closing?: Promise<void>;

  close(): Promise<void> {
    return this.#closing ??= this.#retire();
  }

  async #retire(): Promise<void> {
    this.closeAdmission();
    this.#phase = 'closing';
    const state = this.#state;
    if (state) {
      clearTimeout(state.publicMutationTimer);
      state.publicMutationTimer = undefined;
    }
    try {
      const drains = await Promise.allSettled([state?.runner.close(), this.#privatePlacement.close()]);
      for (const result of drains) if (result.status === 'rejected') throw result.reason;
    } finally {
      this.#state = undefined;
      this.#phase = 'closed';
    }
  }

  #discoverDurableRepairs(repairs: MutableAuthorRepairStatusV1[], ctx: OperationContext): void {
    this.#discoveryPending = !discoverDurableCatalogRepairsV1(
      this.#dependencies.listDurableInventoryScopes, repairs, newPendingRepairV1,
      error => this.#dependencies.warn(ctx, JSON.stringify({ event: 'catalog_inventory_discovery_failed', diagnostic: catalogRepairDiagnosticV1(error) })),
    );
  }

  #createState(
    retryIntervalMs: number | undefined,
    repairs: MutableAuthorRepairStatusV1[],
    ctx: OperationContext,
  ): ProjectionSupervisorStateV1 {
    let state!: ProjectionSupervisorStateV1;
    const runner = new CoalescingRecurringTask({
      retryIntervalMs,
      runPass: async (signal) => {
        try {
          await this.#runPass(state, signal);
        } finally {
          this.#schedulePublicMutationWake(state);
        }
      },
      onError: (error) => {
        this.#dependencies.warn(
          ctx,
          JSON.stringify({ event: 'catalog_repair_pass_failed', diagnostic: catalogRepairDiagnosticV1(error) }),
        );
      },
      beforePeriodicPass: () => {
        if (this.#discoveryPending) this.#discoverDurableRepairs(state.repairs, ctx);
        // Live inventory mutations already dirty their exact scope. The timer
        // is the bounded liveness path for failures, not a reason to rebuild
        // every healthy catalog from its complete inventory every five seconds.
        for (const repair of state.repairs) {
          if (repair.outcome !== 'failed' && !this.#unlistableRecheckDue(repair)) continue;
          this.#observeRevision(repair.retry, repair.contextGraphId, repair.authorAddress);
          if (repair.retry.eligible(Date.now())) repair.dirty = true;
        }
      },
      closingMessage: 'RFC-64 SWM catalog projection closing',
    });
    state = {
      retryIntervalMs,
      repairs,
      runner,
      publicMutationTimer: undefined,
      pass: 0,
      lastPassStartedAtMs: null,
      lastPassCompletedAtMs: null,
    };
    return state;
  }

  /** A list that left shares out or waiting is tried again from time to time, while the node keeps lists for the graph. */
  #unlistableRecheckDue({ unlistableRecheck, contextGraphId }: MutableAuthorRepairStatusV1): boolean {
    if (unlistableRecheck === undefined || Date.now() < unlistableRecheck.atMs) return false;
    try { return this.#dependencies.acceptsPublicRootLane(contextGraphId); } catch { return false; }
  }

  async #runPass(state: ProjectionSupervisorStateV1, signal: AbortSignal): Promise<void> {
    const pending = state.repairs.filter((repair) => repair.dirty && repair.retry.eligible(Date.now()));
    if (pending.length === 0) return;
    for (const repair of pending) repair.dirty = false;
    state.pass += 1;
    state.lastPassStartedAtMs = Date.now();
    try {
      await mapWithConcurrency(pending, MAX_CONCURRENT_REPAIRS_V1, async (repair) => {
        if (signal.aborted) return;
        await this.#reconcile(repair, state.retryIntervalMs, signal);
      });
    } finally {
      state.lastPassCompletedAtMs = Date.now();
    }
  }

  /** Retain changed or unknown explicit mutations through cooldown, even in one-pass mode. */
  #schedulePublicMutationWake(state: ProjectionSupervisorStateV1): void {
    clearTimeout(state.publicMutationTimer);
    state.publicMutationTimer = undefined;
    if (this.#state !== state || this.#publicClosed || state.runner.closed) return;
    let earliest = Infinity;
    for (const repair of state.repairs) {
      if (repair.pendingMutationRequest) {
        earliest = Math.min(earliest, repair.retry.nextAttemptAtMs ?? Date.now());
      }
    }
    if (!Number.isFinite(earliest)) return;
    state.publicMutationTimer = setTimeout(() => {
      state.publicMutationTimer = undefined;
      if (this.#state !== state || this.#publicClosed || state.runner.closed) return;
      for (const repair of state.repairs) {
        if (repair.pendingMutationRequest) repair.dirty = true;
      }
      state.runner.request();
    }, Math.min(2_147_483_647, Math.max(0, earliest - Date.now())));
    state.publicMutationTimer.unref?.();
  }

  #observeRevision(
    retry: CatalogRepairRetryV1,
    contextGraphId: ContextGraphIdV1,
    authorAddress: EvmAddressV1,
  ): boolean | undefined {
    try {
      const observation = this.#dependencies.readRepairObservation(contextGraphId, authorAddress);
      return observation.kind === 'unavailable' ? undefined : retry.observe(observation);
    } catch (error) {
      if (error instanceof SwmCatalogAuthorityNotReady) return retry.observe({ kind: 'inactive' });
      // Unknown hint failures cannot reset cooldown; only typed lane absence can.
      return undefined;
    }
  }

  #warnFailure(event: string, error: unknown, attempt: number, retry: Pick<CatalogRepairRetryV1, 'consecutiveFailures' | 'nextAttemptAtMs'>): void {
    try {
      this.#dependencies.warn(createOperationContext('system'), JSON.stringify({
        event, diagnostic: catalogRepairDiagnosticV1(error), attempt,
        consecutiveFailures: retry.consecutiveFailures, nextAttemptAtMs: retry.nextAttemptAtMs,
      }));
    } catch { /* Diagnostics must not alter repair state or waiter settlement. */ }
  }

  async #reconcile(
    repair: MutableAuthorRepairStatusV1,
    retryIntervalMs: number | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    // Consume only at actual admission. A newer mutation received
    // during this attempt must survive both its success and failure paths.
    repair.pendingMutationRequest = false;
    this.#observeRevision(repair.retry, repair.contextGraphId, repair.authorAddress);
    const attemptGeneration = repair.retry.generation;
    repair.attempts += 1;
    try {
      if (!this.#dependencies.acceptsPublicRootLane(repair.contextGraphId)) {
        throw new CatalogRepairLaneInactiveErrorV1();
      }
      const reconciliation = await withDefaultStoreWorkPriority('background', () => this.#dependencies.reconcile({
        contextGraphId: repair.contextGraphId,
        authorAddress: repair.authorAddress,
        signal,
      }));
      if (signal.aborted) return;
      repair.retry.reset();
      repair.diagnostic = null;
      this.#fullCatalogs.projectionDone(repair, reconciliation?.targetAssetCount ?? 0, reconciliation?.waitingShares ?? 0, reconciliation?.waitingForBytes);
      repair.unlistableRecheck = nextUnlistableRecheckV1(repair.unlistableRecheck,
        reconciliation?.inventoryHeadObjectDigest ?? '', (reconciliation?.unlistableShares ?? 0) + (reconciliation?.waitingShares ?? 0));
      if (reconciliation === null) {
        Object.assign(repair, {
          outcome: 'no-inventory',
          inventoryHeadObjectDigest: null,
          catalogVersion: null,
          inventoryRowCount: null,
          lastError: null,
          updatedAtMs: Date.now(),
        });
        return;
      }
      Object.assign(repair, {
        outcome: 'reconciled',
        inventoryHeadObjectDigest: reconciliation.inventoryHeadObjectDigest,
        catalogVersion: reconciliation.appliedHead?.catalogVersion ?? null,
        inventoryRowCount:
          reconciliation.appliedHead?.inventoryRowCount
          ?? String(reconciliation.targetAssetCount),
        lastError: null,
        updatedAtMs: Date.now(),
      });
    } catch (error) {
      if (signal.aborted) return;
      const changed = this.#observeRevision(repair.retry, repair.contextGraphId, repair.authorAddress);
      if (changed) repair.pendingMutationRequest = true;
      if (repair.retry.fail(attemptGeneration, Date.now(), retryIntervalMs, catalogRepairDiagnosticV1(error).kind)) {
        // Duplicate same-head wakes received while this attempt was active do
        // not get to bypass the newly established failure deadline.
        repair.dirty = repair.pendingMutationRequest;
      } else {
        repair.dirty = true;
        // A head may change without an explicit notification while draining.
        if (changed) this.#state?.runner.request();
      }
      Object.assign(repair, {
        outcome: 'failed',
        inventoryHeadObjectDigest: null,
        catalogVersion: null,
        inventoryRowCount: null,
        lastError: catalogRepairErrorSummaryV1(error),
        diagnostic: catalogRepairDiagnosticV1(error),
        updatedAtMs: Date.now(),
      });
      if (!this.#fullCatalogs.projectionRefused(repair, error)) this.#warnFailure('catalog_repair_failed', error, repair.attempts, repair.retry);
    }
  }
}

const projectionOwnersV1 = new WeakMap<DKGAgent, Rfc64SwmCatalogProjectionOwnerV1>();

export function bindRfc64SwmCatalogProjectionOwnerV1(
  agent: DKGAgent,
  owner: Rfc64SwmCatalogProjectionOwnerV1,
): Rfc64SwmCatalogProjectionOwnerV1 {
  if (projectionOwnersV1.has(agent)) {
    throw new Error('RFC-64 SWM catalog projection owner is already bound');
  }
  projectionOwnersV1.set(agent, owner);
  return owner;
}

function projectionOwnerV1(agent: DKGAgent): Rfc64SwmCatalogProjectionOwnerV1 {
  const owner = projectionOwnersV1.get(agent);
  if (owner === undefined) throw new Error('RFC-64 SWM catalog projection owner is not bound');
  return owner;
}

export class Rfc64SwmCatalogProjectionSupervisorMethods extends DKGAgentBase {
  isRfc64PrivatePlacementAuthoringActiveV1(this: DKGAgent, id: string): boolean {
    return projectionOwnersV1.get(this)?.authoringActive(id) ?? false;
  }

  observeRfc64SwmCatalogProjectionLaneAvailabilityV1(
    this: DKGAgent,
    contextGraphId: string, wasAuthoring = false,
  ): void {
    // Subscription selection can be initialized before the workload is bound.
    projectionOwnersV1.get(this)?.observeLaneAvailability(contextGraphId, wasAuthoring);
  }

  notifyRfc64PrivatePlacementPolicyReadyV1(this: DKGAgent, id: string): void {
    projectionOwnersV1.get(this)?.policyReady(id);
  }

  /** Activation can request discovery but cannot reopen a stopped supervisor. */
  refreshRfc64SwmCatalogProjectionSupervisorV1(this: DKGAgent, ctx: OperationContext): void {
    projectionOwnerV1(this).refresh(ctx);
  }

  /** Explicit startup, including a completed standalone close/restart. */
  startRfc64SwmCatalogProjectionSupervisorV1(
    this: DKGAgent,
    ctx: OperationContext,
  ): void {
    projectionOwnerV1(this).start(ctx);
  }

  /**
   * Enqueue one already-admitted local author scope without waiting for catalog
   * signing, storage, or peer fan-out. Repeated requests coalesce onto the
   * latest durable inventory snapshot owned by this supervisor.
   */
  requestRfc64SwmCatalogProjectionV1(
    this: DKGAgent,
    params: Readonly<{
      readonly contextGraphId: ContextGraphIdV1;
      readonly authorAddress: EvmAddressV1;
      readonly ctx?: OperationContext;
    }>,
  ): boolean {
    assertContextGraphIdV1(params.contextGraphId, 'SWM catalog projection contextGraphId');
    const authorAddress = params.authorAddress.toLowerCase() as EvmAddressV1;
    assertCanonicalEvmAddress(authorAddress, 'SWM catalog projection authorAddress');
    return projectionOwnerV1(this).request({
      contextGraphId: params.contextGraphId,
      authorAddress,
      ctx: params.ctx ?? createOperationContext('system'),
    });
  }

  requestRfc64FinalizedPrivateCatalogPlacementRepairV1(
    this: DKGAgent,
    params: Readonly<{
      readonly repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>;
      readonly ctx?: OperationContext;
    }>,
    observer?: CatalogPlacementWaiterObserverV1,
  ): Rfc64FinalizedPrivatePlacementRepairRequestV1 {
    return projectionOwnerV1(this).requestFinalizedPrivate({
      repair: params.repair, observer,
      ctx: params.ctx ?? createOperationContext('system'),
    });
  }

  /** The same request with an observer of its waiter. `seal`, the seal the marker names, is kept for the placement. */
  protected requestObservedRfc64FinalizedPrivateCatalogPlacementRepairV1(
    this: DKGAgent,
    params: Readonly<{ readonly repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>; readonly seal: Readonly<CanonicalGraphScopedAuthorSealV1>; readonly ctx: OperationContext }>,
    observer: CatalogPlacementWaiterObserverV1,
  ): Rfc64FinalizedPrivatePlacementRepairRequestV1 {
    retainOwedPlacementSealV1(this, params.repair.sealDigest, params.seal);
    return projectionOwnerV1(this).requestFinalizedPrivate({ repair: params.repair, ctx: params.ctx, observer });
  }

  retryRfc64FailedPrivatePlacementsV1(this: DKGAgent): number {
    return projectionOwnerV1(this).retryFailedPrivate(createOperationContext('system'));
  }

  readRfc64SwmCatalogProjectionSupervisorStatusV1(
    this: DKGAgent,
  ): Readonly<Rfc64SwmCatalogProjectionSupervisorStatusV1> | null {
    return projectionOwnerV1(this).status();
  }

  async whenRfc64SwmCatalogProjectionSupervisorIdleV1(this: DKGAgent): Promise<void> {
    await projectionOwnerV1(this).whenIdle();
  }

  async closeRfc64SwmCatalogProjectionSupervisorV1(this: DKGAgent): Promise<void> {
    await projectionOwnerV1(this).close();
  }

}
