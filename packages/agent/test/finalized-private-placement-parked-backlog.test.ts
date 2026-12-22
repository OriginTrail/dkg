/**
 * GH#3134 — what a supervisor pass costs while its markers wait on a full author catalog. A pass
 * keeps each listed marker's key and decision from pass to pass, reads a graph's authority once
 * between two awaits, and hands the event loop back every few milliseconds of work. It keeps
 * every durable obligation, lane reset and capacity rule it had.
 */
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { Rfc64SwmCatalogProjectionMethods } from '../src/dkg-agent-rfc64-swm-catalog-projection.js';
import { finalizeRfc64AuthorityAcceptanceV1, Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import { bindRfc64SwmCatalogProjectionOwnerV1, Rfc64SwmCatalogProjectionSupervisorMethods } from '../src/dkg-agent-rfc64-swm-catalog-projection-supervisor.js';
import { admittedPlacement } from './support/admitted-placement.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOperationContext, type ContextGraphIdV1 } from '@origintrail-official/dkg-core';

import { createRfc64RolloutAgentHarness, rfc64RolloutActivation, RFC64_ROLLOUT_AUTHOR,
  RFC64_ROLLOUT_CONTEXT_GRAPH_ID } from './_helpers/rfc64-rollout-agent-harness.js';
import { SwmCatalogAuthorityNotReady } from '../src/internal/swm-inventory-write.js';
import { Rfc64CatalogRuntimeV1 } from '../src/rfc64/catalog-runtime-v1.js';
import { CatalogRepairConditionErrorV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';
import { CatalogPlacementTimingV1 } from '../src/internal/catalog-placement-timing.js';
import { FinalizedPrivatePlacementOwnerV1 } from '../src/internal/finalized-private-placement-owner.js';
import { FullCatalogParkingV1 } from '../src/internal/full-catalog-parking.js';
import type { PrivatePlacementFailureStateV1 } from '../src/rfc64/private-placement-failure-state-v1.js';
import {
  BACKLOG_AUTHOR, BACKLOG_GRAPH,
  backlogV1,
  catalogScopeDigestV1,
  ctx,
  parkedBacklogNodeV1,
  scopeBaseV1,
  v1MarkerV1,
  v2MarkerV1,
  type Marker,
} from './support/parked-private-backlog-fixture.js';

const owners: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(owners.splice(0).map((owner) => owner.close())); });

function node(...args: Parameters<typeof parkedBacklogNodeV1>) {
  const created = parkedBacklogNodeV1(...args);
  owners.push(created.owner);
  return created;
}

function receiver(n: ReturnType<typeof node>) {
  const supervisor = Rfc64SwmCatalogProjectionSupervisorMethods.prototype;
  const host = {
    observeRfc64SwmCatalogProjectionLaneAvailabilityV1: supervisor.observeRfc64SwmCatalogProjectionLaneAvailabilityV1,
    projectRfc64CatalogSubscriptionTransitionV1: (_id: string, t: { nextSubscribed: boolean }) => ({
      receiverChanged: true, recoveryChanged: false, nextReceiverActive: t.nextSubscribed,
    }),
    clearRfc64CatalogOperationalTargetsV1() {}, invalidateRfc64PublicCatalogBootstrapPassV1() {},
    queueSharedMemoryGossipSubscription() {},
  } as unknown as import('../src/dkg-agent.js').DKGAgent;
  bindRfc64SwmCatalogProjectionOwnerV1(host, n.owner);
  return (subscribed: boolean, authoring = subscribed) => {
    const wasAuthoring = supervisor.isRfc64PrivatePlacementAuthoringActiveV1.call(host, BACKLOG_GRAPH);
    n.state.active = authoring;
    LifecycleSyncMethods.prototype.handleRfc64CatalogReceiverSelectionTransitionV1.call(host, BACKLOG_GRAPH, {
      kind: 'subscription', previousSubscribed: !subscribed, nextSubscribed: subscribed, wasAuthoring,
    });
  };
}

function selectionHost(n: ReturnType<typeof node>, explicit: boolean) {
  const catalog = Rfc64CatalogMethods.prototype;
  const supervisor = Rfc64SwmCatalogProjectionSupervisorMethods.prototype;
  const subscriptions = new Map([[BACKLOG_GRAPH, { subscribed: true }]]);
  const graph = BACKLOG_GRAPH;
  const host = {
    config: { networkIdentity: { chainId: 'otp:20430' }, rfc64CatalogExecutionPlan: {
      selectedAuthority: explicit ? { [graph]: { selected: true } } : {}, contextGraphModes: {},
      responsibilityDefaultMode: 'catalog', killSwitchActive: false,
    } },
    node: { libp2p: { getConnections: () => [] } },
    subscribedContextGraphs: subscriptions, contextGraphBindingState: { delete() {} },
    forceClearVmReconcileStateForContextGraph() {}, invalidateListContextGraphsCache() {},
    scheduleRfc64CatalogResponsibilityReconciliationV1() {}, requestRfc64OwedShareInventoryDrainV1() {},
    clearRfc64CatalogOperationalTargetsV1() {}, invalidateRfc64PublicCatalogBootstrapPassV1() {},
    queueSharedMemoryGossipSubscription() {}, requestRfc64CatalogBootstrapPassV1() {},
    isRfc64PrivatePlacementAuthoringActiveV1: supervisor.isRfc64PrivatePlacementAuthoringActiveV1,
    observeRfc64SwmCatalogProjectionLaneAvailabilityV1: supervisor.observeRfc64SwmCatalogProjectionLaneAvailabilityV1,
    notifyRfc64PrivatePlacementPolicyReadyV1: supervisor.notifyRfc64PrivatePlacementPolicyReadyV1,
    handleRfc64CatalogReceiverSelectionTransitionV1: LifecycleSyncMethods.prototype.handleRfc64CatalogReceiverSelectionTransitionV1,
    projectRfc64CatalogSubscriptionTransitionV1: (_: string, t: { nextSubscribed: boolean }) => ({
      receiverChanged: true, recoveryChanged: false, nextReceiverActive: t.nextSubscribed,
    }),
    resolveRfc64CatalogReceiverAuthorityV1: catalog.resolveRfc64ResponsibilityAuthorityWithRefreshFenceV1,
  } as unknown as import('../src/dkg-agent.js').DKGAgent;
  bindRfc64SwmCatalogProjectionOwnerV1(host, n.owner);
  const commit = (reason: 'private-membership' | null) =>
    catalog['commitRfc64CatalogResponsibilityV1'].call(host, graph, reason);
  const authority = () => catalog.resolveRfc64ResponsibilityAuthorityWithRefreshFenceV1.call(host, graph);
  const current = n.calls.authority.getMockImplementation()!;
  if (!explicit) commit('private-membership');
  n.calls.authority.mockImplementation(id => {
    n.state.active = explicit ? subscriptions.has(graph) : authority().selected;
    return current(id);
  });
  return {
    host, authority, commit,
    remove: () => explicit ? LifecycleSyncMethods.prototype.deleteContextGraphSubscription.call(host, graph) : commit(null),
    restore: () => explicit ? subscriptions.set(graph, { subscribed: true }) : commit('private-membership'),
  };
}

function acceptComposed(host: import('../src/dkg-agent.js').DKGAgent) {
  finalizeRfc64AuthorityAcceptanceV1(host, BACKLOG_GRAPH, {
    state: 'accepted', retainsAcceptedAuthorityDuringRefresh: false, source: null,
    policyDigest: null, policyEra: null, reason: null, updatedAtMs: Date.now(),
  });
}

/** A timer set inside the pass, at its first applied-head read: how late it fires. */
function timerDuringPass(n: ReturnType<typeof node>): { delayMs: () => number } {
  let armedAt: number | undefined;
  let firedAt: number | undefined;
  n.state.onHeadRead = () => {
    if (armedAt !== undefined) return;
    armedAt = performance.now();
    setTimeout(() => { firedAt = performance.now(); }, 0);
  };
  return { delayMs: () => (firedAt === undefined || armedAt === undefined ? Number.POSITIVE_INFINITY : firedAt - armedAt) };
}

describe('a supervisor pass over a parked backlog', () => {
  it('cancels a scheduled listing and keeps private admission fenced through activation', async () => {
    const n = node(backlogV1(1));
    n.full.clear();
    let release!: () => void;
    const draining = new Promise<void>(resolve => { release = resolve; });
    const noop = async () => {};
    const owner = { start() {}, close: noop, whenIdle: noop };
    const runtime = new Rfc64CatalogRuntimeV1({
      workloads: [owner, n.owner],
      publicCatalog: { ...owner, closeReceiverAdmission: noop },
      inventoryObservers: { open() {}, close: () => draining },
      mutationPersistence: { open() {}, close: noop },
    });
    runtime.start(ctx);
    const stopping = runtime.close();
    n.owner.refresh(ctx);
    expect(n.owner.request({ contextGraphId: BACKLOG_GRAPH, authorAddress: BACKLOG_AUTHOR, ctx })).toBe(true);
    expect(n.owner.requestFinalizedPrivate({ repair: n.state.markers[0]!, ctx }).accepted).toBe(false);
    await n.owner.whenIdle();
    expect(n.state.listings).toBe(0);
    expect(n.calls.place).not.toHaveBeenCalled();
    release();
    await stopping;
    n.owner.refresh(ctx);
    expect(n.owner.requestFinalizedPrivate({ repair: n.state.markers[0]!, ctx }).accepted).toBe(false);
    runtime.start(ctx);
    await runtime.whenIdle();
    expect(n.calls.place).toHaveBeenCalledOnce();
    await runtime.close();
  });

  it('rejects aggregate startup overlapping a standalone close and permits a later start', async () => {
    const n = node(backlogV1(1), { full: [] });
    const noop = async () => {};
    const runtime = new Rfc64CatalogRuntimeV1({
      workloads: [n.owner], inventoryObservers: { open() {}, close: noop },
      mutationPersistence: { open() {}, close: noop },
      publicCatalog: { start() {}, close: noop, whenIdle: noop, closeReceiverAdmission: noop },
    });
    const closing = n.owner.close();
    expect(() => runtime.start(ctx)).toThrow(/projection is closing/);
    await Promise.all([closing, runtime.close()]);
    runtime.start(ctx);
    await runtime.whenIdle();
    expect(n.calls.place).toHaveBeenCalledOnce();
    await runtime.close();
  });

  it('preserves the durable failure when an already excluded author loses receiver selection', async () => {
    const n = node(backlogV1(1));
    n.full.clear();
    n.state.active = false;
    const key = n.state.markers[0]!.kaUal;
    const saved = { kind: 'signer_mismatch' as const, consecutiveFailures: 3, sameKindFailures: 3,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: null, parked: true };
    n.failures.set(key, saved);
    await n.pass();
    const select = receiver(n);
    select(false);
    select(true, false);
    await n.pass();
    expect(n.calls.failureWrites).not.toHaveBeenCalled();
    expect(n.failures.get(key)).toEqual(saved);
    expect(n.calls.place).not.toHaveBeenCalled();
  });

  it('retains an active compatibility lane when only receiver selection ends', async () => {
    const n = node(backlogV1(1));
    n.full.clear();
    const key = n.state.markers[0]!.kaUal;
    const saved = { kind: 'signer_mismatch' as const, consecutiveFailures: 3, sameKindFailures: 3,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: null, parked: true };
    n.failures.set(key, saved);
    await n.pass();
    n.owner.observeLaneAvailability(BACKLOG_GRAPH, true);
    await n.pass();
    expect(n.calls.place).not.toHaveBeenCalled();
    expect(n.failures.get(key)).toEqual(saved);
    expect(n.calls.failureWrites).not.toHaveBeenCalled();
    n.state.active = false;
    n.owner.observeLaneAvailability(BACKLOG_GRAPH, true);
    n.state.active = true;
    await n.pass();
    expect(n.calls.place).toHaveBeenCalledOnce();
    await n.owner.close();
  });

  it.each([true, false].flatMap(scanned => [true, false].map(explicit => ({ scanned, explicit }))))(
    'retains an inactive edge during observer drain (scanned=$scanned, explicit=$explicit)', async ({ scanned, explicit }) => {
    const n = node(backlogV1(1));
    n.full.clear();
    const key = n.state.markers[0]!.kaUal;
    n.failures.set(key, { kind: 'signer_mismatch', consecutiveFailures: 3, sameKindFailures: 3,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: null, parked: true });
    let release!: () => void;
    const drain = new Promise<void>(resolve => { release = resolve; });
    const noop = async () => {};
    const runtime = new Rfc64CatalogRuntimeV1({
      workloads: [n.owner], inventoryObservers: { open() {}, close: () => drain },
      mutationPersistence: { open() {}, close: noop },
      publicCatalog: { start() {}, close: noop, whenIdle: noop, closeReceiverAdmission: noop },
    });
    const selected = selectionHost(n, explicit);
    runtime.start(ctx);
    if (scanned) await runtime.whenIdle();
    expect(n.calls.place).not.toHaveBeenCalled();
    const stopping = runtime.close();
    try {
      await n.owner.whenIdle();
      selected.remove();
      if (!scanned) expect(n.state.listings).toBe(0);
      selected.restore();
      n.owner.refresh(ctx);
      await n.owner.whenIdle();
      expect(n.calls.place).not.toHaveBeenCalled();
      expect(n.state.markers).toHaveLength(1);
    } finally {
      release();
      await stopping;
    }
    expect(n.calls.place).not.toHaveBeenCalled();
    expect(n.state.markers).toHaveLength(1);
    runtime.start(ctx);
    await runtime.whenIdle();
    expect(n.calls.place).toHaveBeenCalledOnce();
    expect(n.state.markers).toHaveLength(0);
    await runtime.close();
  });

  it.each([false, true])('resumes a restored cooldown once without polling (failed listing=%s)', async failRead => {
    vi.useFakeTimers();
    try {
      const n = node(backlogV1(1));
      n.full.clear();
      const key = n.state.markers[0]!.kaUal;
      n.calls.place.mockImplementationOnce(async () => {
        n.owner.closeAdmission();
        throw new Error('temporary transport failure');
      });
      await n.pass();
      await n.owner.close();
      const saved = n.failures.get(key);
      expect(saved).toMatchObject({ consecutiveFailures: 1, parked: false, nextAttemptAtMs: Date.now() + 5_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      await n.pass();
      await vi.advanceTimersByTimeAsync(3_999);
      expect(n.calls.place).toHaveBeenCalledOnce();
      expect(n.failures.get(key)).toEqual(saved);
      const listings = n.state.listings;
      if (failRead) n.calls.list.mockRejectedValueOnce(new Error('temporary queue failure'));
      await vi.advanceTimersByTimeAsync(1);
      await n.owner.whenIdle();
      expect(n.state.listings).toBe(listings + 1);
      if (failRead) {
        expect(n.calls.place).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(n.state.listings).toBe(listings + 1);
        await vi.advanceTimersByTimeAsync(1);
      }
      await n.owner.whenIdle();
      expect(n.calls.place).toHaveBeenCalledTimes(2);
      expect(n.state.markers).toHaveLength(0);
      const settled = n.state.listings;
      expect(settled).toBe(listings + (failRead ? 2 : 1));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(n.state.listings).toBe(settled);
      expect(n.calls.place).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a later restored deadline on the same graph after the first listing retry is spent', async () => {
    vi.useFakeTimers();
    try {
      const n = node(backlogV1(2));
      n.full.clear();
      for (const [i, marker] of n.state.markers.entries()) {
        expect(marker.contextGraphId).toBe(BACKLOG_GRAPH);
        n.failures.set(marker.kaUal, { kind: 'unknown', consecutiveFailures: 1, sameKindFailures: 1,
          firstFailedAtMs: Date.now(), lastFailedAtMs: Date.now(),
          nextAttemptAtMs: Date.now() + (i === 0 ? 5_000 : 15_000), parked: false });
      }
      await n.pass();
      n.calls.list.mockRejectedValueOnce(new Error('listing failed')).mockRejectedValueOnce(new Error('retry failed'));
      for (let i = 0; i < 2; i++) {
        await vi.advanceTimersByTimeAsync(5_000);
        await n.owner.whenIdle();
      }
      expect(n.state.listings).toBe(3);
      expect(n.calls.place).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      await n.owner.whenIdle();
      expect(n.state.listings).toBe(4);
      expect(n.calls.place).toHaveBeenCalledTimes(2);
      expect(n.state.markers).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('keeps a marker due across the release-native refresh fence (restored=%s)', async restored => {
    vi.useFakeTimers();
    try {
      const n = node(backlogV1(1), { full: [] });
      const { host, authority, remove } = selectionHost(n, false);
      const key = n.state.markers[0]!.kaUal;
      const saved = { kind: 'unknown' as const, consecutiveFailures: 1, sameKindFailures: 1,
        firstFailedAtMs: Date.now(), lastFailedAtMs: Date.now(), nextAttemptAtMs: Date.now() + 5_000, parked: false };
      if (restored) n.failures.set(key, saved);
      Object.assign(host, { rfc64PublicCatalogServiceV1: {
        acceptedPolicySnapshot: () => ({ policy: { ...scopeBaseV1(BACKLOG_GRAPH), accessPolicy: 1, source: { kind: 'finalized-chain' } } }),
        deactivateReceiverContextGraph() {},
      } });
      const projection = Rfc64SwmCatalogProjectionMethods.prototype;
      Object.assign(host, { resolveRfc64CatalogAuthoringLaneDecisionV1: projection['resolveRfc64CatalogAuthoringLaneDecisionV1'] });
      const resolveLane = () => projection['resolveRfc64FinalizedPlacementAuthorityV1'].call(host, BACKLOG_GRAPH);
      expect(projection['resolveRfc64CatalogAuthoringLaneV1'].call(host, BACKLOG_GRAPH, null)).toBeNull();
      expect(resolveLane().status).toBe('unavailable');
      n.calls.authority.mockImplementation(resolveLane);
      expect(authority()).toMatchObject({ suspensionReason: 'authority-refresh' });
      await n.pass();
      await vi.advanceTimersByTimeAsync(6_000);
      await n.owner.whenIdle();
      expect(n.failures.get(key)).toEqual(restored ? saved : undefined);
      expect(n.calls.place).not.toHaveBeenCalled();
      acceptComposed(host);
      expect(authority().authoringAllowed).toBe(true);
      await n.owner.whenIdle();
      expect(n.calls.place).toHaveBeenCalledOnce();
      remove();
      expect(resolveLane().status).toBe('inactive');
      await n.owner.close();
    } finally { vi.useRealTimers(); }
  });

  it('wakes a restored placement only once the real authority composition accepts policy', async () => {
    const harness = createRfc64RolloutAgentHarness();
    const n = node(backlogV1(1), { full: [] });
    const key = n.state.markers[0]!.kaUal;
    try {
      const edge = await harness.startAgent({ name: 'private-repair-authority-refresh' });
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      vi.spyOn(edge, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(true);
      vi.spyOn(edge, 'getContextGraphOwner').mockImplementation(async () => {
        started.resolve();
        await gate.promise;
        return `did:dkg:agent:${RFC64_ROLLOUT_AUTHOR}`;
      });
      vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');
      n.state.unavailable = new SwmCatalogAuthorityNotReady('policy-not-accepted');
      // Route the production notification to this test's repair store.
      vi.spyOn(edge, 'notifyRfc64PrivatePlacementPolicyReadyV1').mockImplementation(id => {
        if (id === BACKLOG_GRAPH) { n.state.unavailable = undefined; n.owner.policyReady(id); }
      });
      const pending = edge.reconcileRfc64CatalogAccessAuthorityV1(BACKLOG_GRAPH);
      await Promise.race([started.promise, pending]);
      const now = Date.now();
      n.failures.set(key, { kind: 'unknown', consecutiveFailures: 1, sameKindFailures: 1,
        firstFailedAtMs: now - 1, lastFailedAtMs: now, nextAttemptAtMs: now + 100, parked: false });
      try {
        await n.pass();
        await vi.waitFor(() => expect(n.state.listings).toBeGreaterThanOrEqual(2));
        await n.owner.whenIdle();
        expect(n.calls.place).not.toHaveBeenCalled();
      } finally { gate.resolve(); }
      await expect(pending).resolves.not.toBeNull();
      await n.owner.whenIdle();
      expect(n.calls.place).toHaveBeenCalledOnce();
    } finally { await n.owner.close(); await harness.cleanup(); }
  }, 30_000);

  it('observes ordinary unsubscribe and resubscribe during drain before the first repair scan', async () => {
    const harness = createRfc64RolloutAgentHarness();
    const id = RFC64_ROLLOUT_CONTEXT_GRAPH_ID;
    const n = node([v1MarkerV1(1, id)], { full: [] });
    const key = n.state.markers[0]!.kaUal;
    n.failures.set(key, { kind: 'signer_mismatch', consecutiveFailures: 3, sameKindFailures: 3,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: null, parked: true });
    const gate = Promise.withResolvers<void>();
    const noop = async () => {};
    const runtime = new Rfc64CatalogRuntimeV1({
      workloads: [n.owner], inventoryObservers: { open() {}, close: () => gate.promise },
      mutationPersistence: { open() {}, close: noop },
      publicCatalog: { start() {}, close: noop, whenIdle: noop, closeReceiverAdmission: noop },
    });
    try {
      const edge = await harness.startAgent({ name: 'ordinary-subscription-drain', activation: rfc64RolloutActivation('catalog') });
      const subscriptions = (edge as any).subscribedContextGraphs;
      const read = n.calls.authority.getMockImplementation()!;
      n.calls.authority.mockImplementation(graph => {
        n.state.active = subscriptions.get(graph)?.subscribed === true;
        return read(graph);
      });
      vi.spyOn(edge, 'isRfc64PrivatePlacementAuthoringActiveV1').mockImplementation(graph => n.owner.authoringActive(graph));
      vi.spyOn(edge, 'observeRfc64SwmCatalogProjectionLaneAvailabilityV1').mockImplementation(
        (graph, was) => n.owner.observeLaneAvailability(graph, was));
      runtime.start(ctx);
      const stopping = runtime.close();
      edge.unsubscribeFromContextGraph(id);
      edge.subscribeToContextGraph(id);
      expect(n.state.listings).toBe(0);
      gate.resolve();
      await stopping;
      runtime.start(ctx);
      await runtime.whenIdle();
      expect(n.calls.place).toHaveBeenCalledOnce();
      expect(n.state.markers).toHaveLength(0);
    } finally { gate.resolve(); await runtime.close(); await harness.cleanup(); }
  }, 30_000);

  it.each(['direct', 'transient'])('resumes a restored repair on %s policy acceptance', async path => {
    vi.useFakeTimers();
    try {
      const n = node(backlogV1(1));
      n.full.clear();
      const key = n.state.markers[0]!.kaUal;
      const saved = { kind: 'unknown' as const, consecutiveFailures: 1, sameKindFailures: 1,
        firstFailedAtMs: Date.now(), lastFailedAtMs: Date.now(), nextAttemptAtMs: Date.now() + 5_000, parked: false };
      n.failures.set(key, saved);
      await n.pass();
      const observer = { cooldownSkipped: vi.fn(), released: vi.fn() };
      const waiter = n.owner.requestFinalizedPrivate({ ctx, repair: n.state.markers[0]!, observer });
      expect(waiter.accepted).toBe(true);
      n.state.unavailable = new SwmCatalogAuthorityNotReady('policy-not-accepted');
      await vi.advanceTimersByTimeAsync(6_000);
      await waiter.whenAttempted;
      expect(observer.released).toHaveBeenCalledTimes(1);
      expect(observer.released.mock.calls[0]?.[0]?.record).toBeUndefined();
      await n.owner.whenIdle();
      // Initial listing, waiter admission, and one restored deadline.
      expect(n.state.listings).toBe(3);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(n.state.listings).toBe(3);
      expect(n.calls.place).not.toHaveBeenCalled();
      expect(n.failures.get(key)).toEqual(saved);
      n.calls.place.mockRejectedValueOnce(new Error('temporary placement failure'));
      const host = {
        requireRfc64PublicCatalogServiceV1: () => ({ acceptedPolicySnapshot: () => null, acceptPolicySnapshot: () => ({}) }),
        notifyRfc64PrivatePlacementPolicyReadyV1: Rfc64SwmCatalogProjectionSupervisorMethods.prototype.notifyRfc64PrivatePlacementPolicyReadyV1,
      } as unknown as import('../src/dkg-agent.js').DKGAgent;
      bindRfc64SwmCatalogProjectionOwnerV1(host, n.owner);
      if (path === 'transient') n.calls.list.mockRejectedValueOnce(new Error('transient read'));
      n.state.unavailable = undefined;
      Rfc64CatalogMethods.prototype.acceptRfc64CatalogAccessSnapshotV1.call(host, {
        policy: { contextGraphId: BACKLOG_GRAPH, networkId: 'test' },
      } as never);
      await n.owner.whenIdle();
      if (path === 'transient') {
        expect(n.calls.place).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5_001);
        await n.owner.whenIdle();
      }
      expect(n.calls.place).toHaveBeenCalledOnce();
      expect(n.failures.get(key)?.consecutiveFailures).toBe(2);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(n.calls.list).toHaveBeenCalledTimes(path === 'transient' ? 5 : 4);
      await n.owner.close();
      host.notifyRfc64PrivatePlacementPolicyReadyV1(BACKLOG_GRAPH);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(n.calls.list).toHaveBeenCalledTimes(path === 'transient' ? 5 : 4);
    } finally { vi.useRealTimers(); }
  });

  it('parks a restored marker when accepted policy confirms its third conflict', async () => {
    vi.useFakeTimers();
    try {
      const n = node(backlogV1(1));
      n.full.clear();
      n.state.era = '2';
      const key = n.state.markers[0]!.kaUal;
      n.failures.set(key, { kind: 'policy_conflict', consecutiveFailures: 2, sameKindFailures: 2,
        firstFailedAtMs: Date.now(), lastFailedAtMs: Date.now(), nextAttemptAtMs: Date.now() + 5_000, parked: false });
      await n.pass();
      expect(n.calls.failureWrites).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      await n.owner.whenIdle();
      expect(n.failures.get(key)).toMatchObject({ kind: 'policy_conflict', sameKindFailures: 3,
        consecutiveFailures: 3, parked: true, nextAttemptAtMs: null });
      expect(n.calls.place).not.toHaveBeenCalled();
      await n.owner.close();
    } finally { vi.useRealTimers(); }
  });

  it('leaves a fresh failure on the configured zero polling interval', async () => {
    vi.useFakeTimers();
    try {
      const n = node(backlogV1(1));
      n.full.clear();
      n.calls.place.mockRejectedValueOnce(new Error('temporary placement failure'));
      await n.pass();
      expect(n.state.markers).toHaveLength(1);
      n.owner.refresh(ctx);
      await n.owner.whenIdle();
      expect(n.state.listings).toBe(2);
      expect(n.calls.place).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(n.state.listings).toBe(2);
      expect(n.calls.place).toHaveBeenCalledOnce();
      await n.owner.close();
    } finally { vi.useRealTimers(); }
  });

  it('persists a deterministic failure crossing the shutdown fence and stays parked on restart', async () => {
    const n = node(backlogV1(1));
    n.full.clear();
    const key = n.state.markers[0]!.kaUal;
    n.failures.set(key, { kind: 'signer_mismatch', consecutiveFailures: 2,
      sameKindFailures: 2, firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: 3_000, parked: false });
    n.calls.place.mockImplementationOnce(async () => {
      n.owner.closeAdmission();
      throw new CatalogRepairConditionErrorV1('signer_mismatch', 'wrong signer');
    });
    await n.pass();
    await n.owner.close();
    expect(n.failures.get(key)).toMatchObject({ kind: 'signer_mismatch', parked: true });
    await n.pass();
    expect(n.calls.place).toHaveBeenCalledOnce();
  });

  it('wakes a cooling public repair during the inventory drain', async () => {
    vi.useFakeTimers();
    const n = node([]);
    let release!: () => void;
    const draining = new Promise<void>(resolve => { release = resolve; });
    const noop = async () => {};
    const runtime = new Rfc64CatalogRuntimeV1({
      workloads: [n.owner],
      publicCatalog: { start() {}, close: noop, whenIdle: noop, closeReceiverAdmission: noop },
      inventoryObservers: { open() {}, close: () => draining },
      mutationPersistence: { open() {}, close: noop },
    });
    const request = () => n.owner.request({ contextGraphId: BACKLOG_GRAPH, authorAddress: BACKLOG_AUTHOR, ctx });
    try {
      runtime.start(ctx);
      n.calls.reconcile.mockRejectedValueOnce(new Error('transient'));
      expect(request()).toBe(true);
      await n.owner.whenIdle();
      const stop = runtime.close();
      expect(request()).toBe(true);
      await n.owner.whenIdle();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(n.calls.reconcile).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await n.owner.whenIdle();
      expect(n.calls.reconcile).toHaveBeenCalledTimes(2);
      release();
      await stop;
    } finally {
      release();
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it.each([3_500, 10_000])('parks a mixed V1/V2 backlog of %i markers on one refused attempt, then passes over it without work', async (size) => {
    const n = node(backlogV1(size));
    expect(n.state.markers.filter((marker) => marker.version === 2).length).toBe(Math.round((size * 128) / 3534));
    await n.pass();
    expect(n.state.attempts).toHaveLength(1);
    expect(n.calls.failureReads).toHaveBeenCalledTimes(size);
    expect(n.calls.failureWrites).toHaveBeenCalledTimes(1);
    expect(n.capacity()).toEqual({ parkedPlacements: size, scopesAtCap: 1 });

    for (const ask of [() => n.pass(), () => n.request(n.state.markers[size - 1]!)]) {
      n.clear();
      await ask();
      expect(n.state.attempts).toEqual([]);
      expect(n.calls.failureReads).not.toHaveBeenCalled();
      expect(n.calls.failureWrites).not.toHaveBeenCalled();
      expect(n.calls.head).toHaveBeenCalledTimes(1);
      // Once between two awaits of the pass (a slice is at most 32 markers), not once a marker.
      expect(n.calls.authority.mock.calls.length).toBeLessThan(size / 16);
    }
    expect(n.state.markers).toHaveLength(size);
    expect(n.capacity()).toEqual({ parkedPlacements: size, scopesAtCap: 1 });
    expect(n.owner.status()?.finalizedPrivatePlacement).toMatchObject({ depth: size, pending: size, waiters: 0 });
  });

  it('lets a timer set during a pass over 10,000 parked markers fire within a few milliseconds, with no repair or store call', async () => {
    const n = node(backlogV1(10_000));
    await n.pass();
    n.clear();
    const timer = timerDuringPass(n);
    await n.request(n.state.markers[0]!);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(timer.delayMs()).toBeLessThan(50);
    expect(n.state.attempts).toEqual([]);
    expect(n.calls.place).not.toHaveBeenCalled();
    expect(n.calls.failureReads).not.toHaveBeenCalled();
    expect(n.calls.failureWrites).not.toHaveBeenCalled();
    expect(n.calls.head).toHaveBeenCalledTimes(1);
  });

  it('parks the markers a growing backlog adds without an attempt of their own', async () => {
    const n = node(backlogV1(3_500));
    await n.pass();
    expect(n.state.attempts).toHaveLength(1);
    for (let first = 3_501; first <= 10_000; first += 650) {
      const added = backlogV1(650, first);
      n.state.markers = [...n.state.markers, ...added];
      n.clear();
      await n.pass();
      expect(n.state.attempts).toEqual([]);
      // Each new marker's history is read once, when the pass first lists it.
      expect(n.calls.failureReads).toHaveBeenCalledTimes(added.length);
      expect(n.calls.failureWrites).not.toHaveBeenCalled();
      expect(n.calls.head).toHaveBeenCalledTimes(1);
      expect(n.capacity()).toEqual({ parkedPlacements: n.state.markers.length, scopesAtCap: 1 });
    }
    expect(n.state.markers).toHaveLength(10_000);
  });

  it('keeps a sparse backlog over many full scopes parked, one attempt a scope, while other graphs place', async () => {
    const graphs = Array.from({ length: 24 }, (_value, index) => `sparse-${index}` as ContextGraphIdV1);
    const healthy = 'sparse-healthy' as ContextGraphIdV1;
    const markers = [
      ...graphs.flatMap((graph, index) => backlogV1(40, 1 + index * 100, graph)),
      ...backlogV1(10, 50_000, healthy),
    ].sort((a, b) => a.kaUal.localeCompare(b.kaUal) || a.contextGraphId.localeCompare(b.contextGraphId));
    const n = node(markers, { full: graphs.map((graph) => catalogScopeDigestV1(graph)) });
    await n.pass();
    expect(n.state.attempts.filter((marker) => marker.contextGraphId !== healthy)).toHaveLength(graphs.length);
    expect(n.state.markers.filter((marker) => marker.contextGraphId === healthy)).toEqual([]);
    expect(n.capacity()).toEqual({ parkedPlacements: graphs.length * 40, scopesAtCap: graphs.length });
    n.clear();
    await n.pass();
    expect(n.state.attempts).toEqual([]);
    expect(n.calls.head).toHaveBeenCalledTimes(graphs.length);
    expect(n.calls.authority.mock.calls.length).toBeLessThan(markers.length);
  });

  it('moves V2 markers to a new policy scope while V1 markers keep their own, after passes that kept their decisions', async () => {
    const markers = [...backlogV1(100), ...Array.from({ length: 20 }, (_value, index) => v2MarkerV1(20_000 + index))];
    const v2Count = markers.filter((marker) => marker.version === 2).length;
    const n = node(markers);
    await n.pass();
    await n.pass();
    expect(n.state.attempts).toHaveLength(1);
    expect(n.capacity()?.parkedPlacements).toBe(markers.length);
    // A policy transition: the graph's authority names era 2, whose catalog has room.
    n.state.era = '2';
    n.clear();
    await n.pass();
    expect(n.state.attempts.map((marker) => marker.version)).toEqual(Array(v2Count).fill(2));
    expect(n.state.markers.every((marker) => marker.version === 1)).toBe(true);
    // A V1 marker stays pinned to its confirmation-time scope, which is still full.
    expect(n.capacity()).toEqual({ parkedPlacements: n.state.markers.length, scopesAtCap: 1 });
  });

  it('attempts the parked markers again once the applied head shows a free row', async () => {
    const n = node(backlogV1(500));
    await n.pass();
    await n.pass();
    expect(n.state.attempts).toHaveLength(1);
    n.full.clear();
    n.clear();
    await n.pass();
    expect(n.state.attempts).toHaveLength(500);
    expect(n.state.markers).toEqual([]);
  });

  it('resets every parked sibling once when the lane changes between passes', async () => {
    const parked: PrivatePlacementFailureStateV1 = { kind: 'signer_mismatch', consecutiveFailures: 3,
      sameKindFailures: 3, firstFailedAtMs: 1_000, lastFailedAtMs: 16_000, nextAttemptAtMs: null, parked: true };
    const n = node(backlogV1(300), { full: [] });
    for (const marker of n.state.markers) n.failures.set(marker.kaUal, parked);
    await n.pass();
    expect(n.state.attempts).toEqual([]);
    n.state.active = false;
    n.clear();
    await n.pass();
    // One batch for the whole lane, then every marker is attempted under the inactive lane.
    expect(n.calls.failureWrites.mock.calls[0]?.[0]).toHaveLength(300);
    expect(n.state.attempts).toEqual([]);
    expect([...n.failures.values()].every((state) => state.kind === 'lane_inactive' && !state.parked)).toBe(true);
    n.state.active = true;
    n.clear();
    await n.pass();
    expect(n.calls.failureWrites.mock.calls[0]?.[0]).toHaveLength(300);
    expect(n.state.markers).toEqual([]);
  });

  it('decides the marker after a placement on the lane as it reads after that placement', async () => {
    const n = node(backlogV1(3), { full: [] });
    n.calls.place.mockImplementationOnce(async (repair: Marker) => {
      n.state.attempts.push(repair);
      n.state.markers = n.state.markers.filter((candidate) => candidate !== repair);
      // The lane becomes inactive while this placement is in flight; nothing announces it.
      n.state.active = false;
    });
    await n.pass();
    expect(n.state.attempts).toHaveLength(1);
    expect(n.state.markers).toHaveLength(2);
    expect([...n.failures.values()].map((state) => state.kind)).toEqual(['lane_inactive', 'lane_inactive']);
  });

  it('releases the waiters of a lane whose reset waits on an unavailable authority once, not once a sibling', async () => {
    const parked: PrivatePlacementFailureStateV1 = { kind: 'signer_mismatch', consecutiveFailures: 3,
      sameKindFailures: 3, firstFailedAtMs: 1_000, lastFailedAtMs: 16_000, nextAttemptAtMs: null, parked: true };
    const n = node(backlogV1(5_000), { full: [] });
    for (const marker of n.state.markers) n.failures.set(marker.kaUal, parked);
    await n.pass();
    // The lane's edge cannot persist its reset, so the reset stays pending.
    n.calls.failureWrites.mockImplementation(() => { throw new Error('reset storage unavailable'); });
    n.state.active = false;
    n.owner.observeLaneAvailability(BACKLOG_GRAPH);
    n.state.active = true;
    const requests = n.state.markers.map((repair) => n.owner.requestFinalizedPrivate({ repair, ctx }));
    expect(requests.every((request) => request.accepted)).toBe(true);
    n.state.unavailable = new Error('the lane authority is not readable now');
    n.clear();
    const startedAt = performance.now();
    await n.owner.whenIdle();
    await Promise.all(requests.map((request) => request.whenAttempted));
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(n.owner.status()?.finalizedPrivatePlacement.waiters).toBe(0);
    expect(n.state.attempts).toEqual([]);
    expect([...n.failures.values()].every((state) => state.parked)).toBe(true);
  });
});

describe('a pass that hands the event loop back between markers', () => {
  it('reads the authority again after the pass yields, and resets the lane in the pass that sees it change', async () => {
    const markers = Array.from({ length: 100 }, (_value, index) => v1MarkerV1(index + 1));
    const parked: PrivatePlacementFailureStateV1 = { kind: 'signer_mismatch', consecutiveFailures: 3,
      sameKindFailures: 3, firstFailedAtMs: 1_000, lastFailedAtMs: 16_000, nextAttemptAtMs: null, parked: true };
    const failures = new Map<string, PrivatePlacementFailureStateV1>(markers.map((marker) => [marker.kaUal, parked]));
    const writes: Array<readonly { repair: Marker; state: PrivatePlacementFailureStateV1 }[]> = [];
    let reads = 0;
    let slowed = false;
    const timing = new CatalogPlacementTimingV1();
    const owner = new FinalizedPrivatePlacementOwnerV1({
      listFinalizedPrivateRepairsAsync: async () => markers,
      listFinalizedPrivateRepairs: () => markers,
      // The lane moves to era 2 after its first read: a transition while the pass is between turns.
      readFinalizedPlacementAuthority: (contextGraphId) => ({ status: 'active', lane: { kind: 'private',
        acceptsFinalizedVmRepair: true, scopeBase: scopeBaseV1(contextGraphId as ContextGraphIdV1, ++reads === 1 ? '1' : '2') } }),
      repairFinalizedPrivatePlacement: admittedPlacement(async () => { throw new Error('the catalog is unreachable'); }),
      readPrivateFailure: (repair) => {
        // The tenth marker's history read outlasts a slice, so the pass yields after it.
        if (repair === markers[9] && !slowed) {
          slowed = true;
          const until = performance.now() + 12;
          while (performance.now() < until) { /* hold the slice */ }
        }
        return failures.get(repair.kaUal) ?? null;
      },
      writePrivateFailures: (entries) => {
        writes.push(entries);
        for (const entry of entries) failures.set(entry.repair.kaUal, entry.state);
      },
      warn: () => {},
    }, { accepting: () => true, timing: () => timing, fullCatalogs: new FullCatalogParkingV1({ warn: () => {} }) }, () => 0);
    owners.push(owner);
    owner.refresh(createOperationContext('system'), 0);
    await owner.whenIdle();
    // The first slice kept its one read; the read after the turn saw era 2 and reset all 100 at once.
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(writes[0]).toHaveLength(100);
    expect(writes[0]!.every(({ state }) => !state.parked && state.consecutiveFailures === 0)).toBe(true);
  });
});
