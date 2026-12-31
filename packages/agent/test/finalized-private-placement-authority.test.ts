// SPDX-License-Identifier: Apache-2.0
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { Rfc64SwmCatalogProjectionMethods } from '../src/dkg-agent-rfc64-swm-catalog-projection.js';
import { finalizeRfc64AuthorityAcceptanceV1, Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';
import { bindRfc64SwmCatalogProjectionOwnerV1, Rfc64SwmCatalogProjectionSupervisorMethods } from '../src/dkg-agent-rfc64-swm-catalog-projection-supervisor.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_AUTHOR } from './_helpers/rfc64-rollout-agent-harness.js';
import { SwmCatalogAuthorityNotReady } from '../src/internal/swm-inventory-write.js';
import { Rfc64CatalogRuntimeV1 } from '../src/rfc64/catalog-runtime-v1.js';
import { BACKLOG_GRAPH, backlogV1, ctx, parkedBacklogNodeV1, scopeBaseV1 } from './support/parked-private-backlog-fixture.js';

const owners: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(owners.splice(0).map((owner) => owner.close())); });

function node(...args: Parameters<typeof parkedBacklogNodeV1>) {
  const created = parkedBacklogNodeV1(...args);
  owners.push(created.owner);
  return created;
}

function selectionHost(n: ReturnType<typeof node>, explicit: boolean, authorEligible = true) {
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
    isRfc64CatalogAuthorityUnsettledV1: catalog.isRfc64CatalogAuthorityUnsettledV1,
  } as unknown as import('../src/dkg-agent.js').DKGAgent;
  bindRfc64SwmCatalogProjectionOwnerV1(host, n.owner);
  const commit = (reason: 'private-membership' | null) =>
    catalog['commitRfc64CatalogResponsibilityV1'].call(host, graph, reason);
  const authority = () => catalog.resolveRfc64ResponsibilityAuthorityWithRefreshFenceV1.call(host, graph);
  const current = n.calls.authority.getMockImplementation()!;
  if (!explicit) commit('private-membership');
  n.calls.authority.mockImplementation(id => {
    n.state.active = authorEligible && (explicit ? subscriptions.has(graph) : authority().selected);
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

describe('private repair policy and selection', () => {
  it('preserves the durable failure when an already excluded author loses receiver selection', async () => {
    const n = node(backlogV1(1));
    n.full.clear();
    n.state.active = false;
    const key = n.state.markers[0]!.kaUal;
    const saved = { kind: 'signer_mismatch' as const, consecutiveFailures: 3, sameKindFailures: 3,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: null, parked: true };
    n.failures.set(key, saved);
    await n.pass();
    const selected = selectionHost(n, true, false);
    expect(selected.remove()).toBe(true);
    selected.restore();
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
        firstFailedAtMs: now - 10_000, lastFailedAtMs: now - 5_001, nextAttemptAtMs: now - 1, parked: false });
      try {
        await n.pass();
        expect(n.state.listings).toBeGreaterThan(0);
        expect(n.calls.place).not.toHaveBeenCalled();
      } finally { gate.resolve(); }
      await expect(pending).resolves.not.toBeNull();
      await n.owner.whenIdle();
      expect(n.calls.place).toHaveBeenCalledOnce();
    } finally { await n.owner.close(); await harness.cleanup(); }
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

  it.each([
    { restored: false, acceptedFirst: false }, { restored: false, acceptedFirst: true },
    { restored: true, acceptedFirst: false }, { restored: true, acceptedFirst: true },
  ])('keeps a queued marker due when a refresh begins before its turn (restored=$restored, accepted first=$acceptedFirst)', async ({ restored, acceptedFirst }) => {
    const n = node(backlogV1(1), { full: [] });
    const key = n.state.markers[0]!.kaUal;
    const saved = { kind: 'unknown' as const, consecutiveFailures: 1, sameKindFailures: 1,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: 7_000, parked: false };
    if (restored) n.failures.set(key, saved);
    const admitted = Promise.withResolvers<void>();
    const turn = Promise.withResolvers<void>();
    // The placement holds a place in its asset's queue and reads the authority again at its turn.
    n.calls.place.mockImplementationOnce(async () => {
      admitted.resolve();
      await turn.promise;
      throw new SwmCatalogAuthorityNotReady('authority-refresh');
    });
    const accept = () => { n.state.unavailable = undefined; n.owner.policyReady(BACKLOG_GRAPH); };
    n.owner.start(ctx);
    await admitted.promise;
    n.state.unavailable = new SwmCatalogAuthorityNotReady('authority-refresh');
    if (acceptedFirst) accept();
    turn.resolve();
    if (!acceptedFirst) {
      await n.owner.whenIdle();
      expect(n.calls.place).toHaveBeenCalledOnce();
      expect(n.state.markers).toHaveLength(1);
      expect(n.failures.get(key)).toEqual(restored ? saved : undefined);
      accept();
    }
    await n.owner.whenIdle();
    expect(n.calls.failureWrites).not.toHaveBeenCalled();
    expect(n.calls.place).toHaveBeenCalledTimes(2);
    expect(n.state.markers).toHaveLength(0);
  });

  it('wakes a marker first requested during authority refresh after the startup scan', async () => {
    const n = node([], { full: [] });
    await n.pass();
    const repair = backlogV1(1)[0]!;
    n.state.markers = [repair];
    n.state.unavailable = new SwmCatalogAuthorityNotReady('policy-not-accepted');
    expect(() => n.owner.requestFinalizedPrivate({ repair, ctx })).toThrow(SwmCatalogAuthorityNotReady);
    await n.owner.whenIdle();
    expect(n.calls.place).not.toHaveBeenCalled();
    expect(n.state.markers).toEqual([repair]);

    n.state.unavailable = undefined;
    n.owner.policyReady(BACKLOG_GRAPH);
    await n.owner.whenIdle();
    expect(n.calls.place).toHaveBeenCalledOnce();
    expect(n.state.markers).toHaveLength(0);
  });
});
