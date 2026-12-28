// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRfc64RolloutAgentHarness, rfc64RolloutActivation, RFC64_ROLLOUT_CONTEXT_GRAPH_ID } from './_helpers/rfc64-rollout-agent-harness.js';
import { Rfc64CatalogRuntimeV1 } from '../src/rfc64/catalog-runtime-v1.js';
import { CatalogRepairConditionErrorV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';
import { BACKLOG_AUTHOR, BACKLOG_GRAPH, backlogV1, ctx, parkedBacklogNodeV1, v1MarkerV1 } from './support/parked-private-backlog-fixture.js';

const owners: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(owners.splice(0).map((owner) => owner.close())); });

function node(...args: Parameters<typeof parkedBacklogNodeV1>) {
  const created = parkedBacklogNodeV1(...args);
  owners.push(created.owner);
  return created;
}

describe('private repair lifecycle and drain', () => {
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

  it('leaves public work found after a close until the next start', async () => {
    const n = node([]);
    await n.pass();
    await n.owner.close();
    n.state.publicScopes.push({ contextGraphId: BACKLOG_GRAPH, authorAddress: BACKLOG_AUTHOR });
    n.owner.refresh(ctx);
    await n.owner.whenIdle();
    expect(n.calls.reconcile).not.toHaveBeenCalled();
    await n.pass();
    expect(n.calls.reconcile).toHaveBeenCalledOnce();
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
});
