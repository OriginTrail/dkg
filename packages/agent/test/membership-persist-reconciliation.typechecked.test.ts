import { ContextGraphPersistenceCoordinator } from '../src/context-graph-persistence-coordinator.js';
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { DKGAgent } from '../src/dkg-agent.js';
import type { ContextGraphMembershipRecord } from '../src/dkg-agent-types.js';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

describe('the stored copy of a subscription', () => {
  it.each([true, false].flatMap((stored) => [
    { stored, graph: 'is followed as a member', subscribed: true, reason: 'private-membership', decisions: 0, looks: 1 },
    { stored, graph: 'is not followed yet', subscribed: true, reason: null, decisions: 1, looks: 0 },
    { stored, graph: 'is no longer subscribed', subscribed: false, reason: 'private-membership', decisions: 1, looks: 0 },
  ]))('asks whether to follow the graph $decisions times when it $graph (a store: $stored)', async (
    { stored, subscribed, reason, decisions, looks },
  ) => {
    const store = stored ? { upsert: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) } : undefined;
    const scheduler = new ContextGraphPersistenceCoordinator(() => false);
    const reconcile = vi.fn();
    const requestAuthorityRefresh = vi.fn();
    const agent = Object.assign(Object.create(DKGAgent.prototype) as DKGAgent, {
      config: { contextGraphMembershipStore: store },
      contextGraphPersistence: scheduler,
      subscribedContextGraphs: new Map([['cg', { subscribed, synced: false }]]),
      readRfc64CatalogResponsibilityV1: () => ({ responsible: reason !== null, responsibilityReason: reason }),
      scheduleRfc64CatalogResponsibilityReconciliationV1: reconcile,
      rfc64PublicCatalogOwnerV1: { requestAuthorityRefresh },
      log: { warn: vi.fn() },
    });
    Object.defineProperty(agent, 'peerId', { value: 'peer' });
    agent.persistLocalNodeMembership('cg');
    await scheduler.closeMembershipAndDrain();
    if (store) expect(store.upsert).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(decisions);
    expect(requestAuthorityRefresh).toHaveBeenCalledTimes(looks);
  });
});

describe('membership lifecycle reconciliation after coalescing', () => {
  for (const superseded of ['upsert', 'delete'] as const) {
    it(`does not reconcile a superseded ${superseded} before the replacement persists`, async () => {
      const active = gate();
      const replacement = gate();
      const entered = gate();
      const order: string[] = [];
      const persistence = new ContextGraphPersistenceCoordinator(() => false);
      const storeWrite = async () => {
        order.push('write:start');
        entered.open();
        await replacement.promise;
        order.push('write:done');
      };
      const store = { upsert: vi.fn(storeWrite), delete: vi.fn(storeWrite) };
      const reconcile = vi.fn(() => { order.push('reconcile'); });
      // Exercise the production lifecycle methods with the real scheduler;
      // only storage and the downstream reconciliation trigger are controlled.
      const agent = Object.assign(Object.create(DKGAgent.prototype) as DKGAgent, {
        config: { contextGraphMembershipStore: store },
        contextGraphPersistence: persistence,
        scheduleRfc64CatalogResponsibilityReconciliationV1: reconcile,
        log: { warn: vi.fn() },
      });
      const member: ContextGraphMembershipRecord = {
        contextGraphId: 'cg', principalType: 'node', principalId: 'peer', status: 'active',
      };
      const held = persistence.enqueueMembership({ contextGraphId: 'cg', principalType: 'node', principalId: 'peer' }, () => active.promise);
      const upsert = () => agent.upsertContextGraphMember(member);
      const remove = () => agent.deleteContextGraphMember('cg', 'node', 'peer');
      const displaced = superseded === 'upsert' ? upsert() : remove();
      const latest = superseded === 'upsert' ? remove() : upsert();
      // Supersession resolves immediately while the active writer is held.
      await displaced;
      await Promise.resolve();
      expect(reconcile).not.toHaveBeenCalled();
      expect(store.upsert).not.toHaveBeenCalled();
      expect(store.delete).not.toHaveBeenCalled();
      active.open();
      await entered.promise;
      expect(reconcile).not.toHaveBeenCalled();
      expect(order).toEqual(['write:start']);
      replacement.open();
      await Promise.all([held, latest, persistence.closeMembershipAndDrain()]);
      expect(order).toEqual(['write:start', 'write:done', 'reconcile']);
      expect(reconcile).toHaveBeenCalledExactlyOnceWith('cg');
      expect(superseded === 'upsert' ? store.upsert : store.delete).not.toHaveBeenCalled();
    });
  }
});
