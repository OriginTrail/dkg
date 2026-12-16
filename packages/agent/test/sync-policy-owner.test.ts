import { describe, expect, it, vi } from 'vitest';
import { backpressureRegistry, createOperationContext } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import {
  bindSyncScheduler, releaseSyncScheduler, importSyncPolicyLimits, getSyncBackpressureSnapshot,
  resolveSyncGlobalBackpressure, syncAdmissionWouldBeRefused, withGlobalSyncBackpressure,
} from '../src/sync/backpressure.js';
import { SyncGlobalBackpressurePolicy } from '../src/sync/sync-policy-owner.js';
import { tick } from './_helpers/priority-admission.js';

const policy = (limit: number) => resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: limit });
const ctx = createOperationContext('sync');
const pressure = () => backpressureRegistry.capture().schedulers.find(s => s.scheduler === 'sync-global')?.totals;

describe('process sync admission policy', () => {
  it('pins both reports and execution across interleaved 2/10 callers until work drains', async () => {
    const two = policy(2);
    const ten = policy(10);
    let unblock!: () => void;
    const hold = new Promise<void>(resolve => { unblock = resolve; });
    const calls = [1, 2, 3].map(id => withGlobalSyncBackpressure(
      { policy: two, ctx, label: 'durable:' + id }, () => hold,
    ));
    try {
      await tick();
      // 2 general + 1 control + 1 shared memory, 4 general + 16 reserved queue entries.
      const expected = { inflightLimit: 4, queueLimit: 20 };
      expect(pressure()).toMatchObject(expected);
      expect(getSyncBackpressureSnapshot(policy(10))).toMatchObject({ limit: 2, queued: 1, inflight: 2 });
      expect(pressure()).toMatchObject(expected);
      expect(() => syncAdmissionWouldBeRefused(ten)).toThrow(/Incompatible/);
      await expect(withGlobalSyncBackpressure({ policy: ten, ctx, label: 'other' }, async () => 9))
        .rejects.toThrow(/Incompatible/);
    } finally {
      unblock();
      await Promise.all(calls);
    }
    await expect(withGlobalSyncBackpressure({ policy: ten, ctx, label: 'next' }, async () => 10)).resolves.toBe(10);
    expect(getSyncBackpressureSnapshot().limit).toBe(10);
  });

  it('takes a stable numeric snapshot for a transported policy and a compatible copy', async () => {
    const original = policy(2);
    const copy = JSON.parse(JSON.stringify(original));
    await withGlobalSyncBackpressure({ policy: importSyncPolicyLimits(copy), ctx, label: 'copy' }, async () => {
      copy.limit = 10;
      expect(getSyncBackpressureSnapshot().limit).toBe(2);
      expect(syncAdmissionWouldBeRefused(importSyncPolicyLimits(original.toJSON()))).toBe(false);
      expect(() => syncAdmissionWouldBeRefused(importSyncPolicyLimits(copy))).toThrow(/Incompatible/);
    });
  });

  it('isolates partition limits in a transported copy', async () => {
    const original = resolveSyncGlobalBackpressure({ syncAdmission: { fast: { queueTimeoutMs: 40 } } });
    const copy = JSON.parse(JSON.stringify(original));
    await withGlobalSyncBackpressure({ policy: importSyncPolicyLimits(copy), ctx, label: 'copy' }, async () => {
      copy.partitions.fast.queueTimeoutMs++;
      expect(syncAdmissionWouldBeRefused(original, { lane: 'changelog', source: 'reconcile' })).toBe(false);
      expect(() => syncAdmissionWouldBeRefused(importSyncPolicyLimits(copy))).toThrow(/Incompatible/);
    });
  });

  it('imports disabled limits and rejects incomplete or inconsistent numeric snapshots', () => {
    for (const disabled of [policy(0), resolveSyncGlobalBackpressure({ syncAdmission: { globalMaxInflight: 0 } })]) {
      const restored = importSyncPolicyLimits(JSON.parse(JSON.stringify(disabled)));
      expect(restored.mode).toBe(disabled.mode);
      expect(restored.limit).toBeUndefined();
      expect(restored.capacity.reserves).toEqual([]);
    }
    const shared = JSON.parse(JSON.stringify(policy(2)));
    expect(() => importSyncPolicyLimits({ ...shared, queueLimit: -1 })).toThrow(/limits/);
    const split = JSON.parse(JSON.stringify(resolveSyncGlobalBackpressure({ syncAdmission: {} })));
    expect(() => importSyncPolicyLimits({ ...split, limit: 1 })).toThrow(/globalMaxInflight/);
    delete split.partitions.fast.queueTimeoutMs;
    expect(() => importSyncPolicyLimits(split)).toThrow(/partitions/);
  });

  it('owns a frozen snapshot of limits, reserves and caller selections from creation', () => {
    const limits = JSON.parse(JSON.stringify(resolveSyncGlobalBackpressure({ syncAdmission: {} })));
    const selected = new Set(['cg']);
    const original = structuredClone(limits);
    const caller = SyncGlobalBackpressurePolicy.create(limits, selected);
    const { capacity } = caller;
    selected.clear();
    limits.limit = 1;
    limits.partitions.fast.maxInflight = 0;
    limits.partitions.slow.backgroundQueueLimit = 7;
    expect(caller.selects('cg')).toBe(true);
    expect(caller.toJSON()).toEqual(original);
    expect(capacity.limits).toEqual(original);
    const partitions = capacity.limits.partitions!;
    const reserve = capacity.reserves.find(r => r.queue)!;
    expect(reserve.queue).toBeDefined();
    for (const value of [caller, capacity, capacity.limits, partitions, partitions.fast, partitions.slow,
      capacity.reserves, reserve, reserve.queue]) expect(Object.isFrozen(value)).toBe(true);
    expect(() => SyncGlobalBackpressurePolicy.create(limits, selected)).toThrow(/globalMaxInflight|slow slots/);
  });

  it('keeps local selections private and freezes reserves at the explicit import boundary', async () => {
    const local = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 2, selectedRecoveryContextGraphIds: ['private'] });
    const limits = JSON.parse(JSON.stringify(local));
    expect(limits).toEqual({ mode: 'shared', limit: 2, queueLimit: 4 });
    const imported = importSyncPolicyLimits(limits);
    expect(local.selects('private')).toBe(true);
    expect(imported.selects('private')).toBe(false);
    expect(() => bindSyncScheduler({}, limits)).toThrow(/importSyncPolicyLimits/);
    expect(() => syncAdmissionWouldBeRefused(limits)).toThrow(/importSyncPolicyLimits/);
    await expect(withGlobalSyncBackpressure({ policy: limits, ctx, label: 'raw' }, async () => 1))
      .rejects.toThrow(/importSyncPolicyLimits/);
    const agent = {};
    bindSyncScheduler(agent, imported);
    try {
      vi.stubEnv('DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT', '3');
      expect(syncAdmissionWouldBeRefused(imported)).toBe(false);
      expect(syncAdmissionWouldBeRefused(local)).toBe(false);
      expect(() => syncAdmissionWouldBeRefused(importSyncPolicyLimits(limits))).toThrow(/Incompatible/);
    } finally {
      vi.unstubAllEnvs();
      releaseSyncScheduler(agent);
    }
  });

  it.each([false, true])('applies each caller’s graph reservation with selected caller bound first = %s', async selectedFirst => {
    const plain = policy(2);
    const selected = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 2, selectedRecoveryContextGraphIds: ['cg'] });
    const agents = selectedFirst ? [selected, plain] : [plain, selected];
    const hold = Promise.withResolvers<void>();
    const calls: Promise<void>[] = [];
    const started: string[] = [];
    const run = (caller: typeof plain, id: string) => {
      calls.push(withGlobalSyncBackpressure({
        policy: caller, ctx, label: 'durable:' + id, lane: 'durable', source: 'vm-recovery', contextGraphId: id,
      }, async () => { started.push(id); await hold.promise; }));
    };
    try {
      for (const caller of agents) bindSyncScheduler(caller, caller);
      run(selected, 'other-1');
      await tick();
      run(selected, 'other-2');
      await tick();
      expect(started).toEqual(['other-1']);
      run(selected, 'cg');
      await tick();
      expect(started).toEqual(['other-1', 'cg']);
      hold.resolve();
      await Promise.all(calls);
      expect(started).toEqual(['other-1', 'cg', 'other-2']);

      // The same two ordinary graphs have both slots when the caller has no selections.
      const gate = Promise.withResolvers<void>();
      try {
        for (const id of ['a', 'b']) {
          calls.push(withGlobalSyncBackpressure({
            policy: plain, ctx, label: 'durable:' + id, lane: 'durable', source: 'vm-recovery', contextGraphId: id,
          }, async () => { started.push(id); await gate.promise; }));
        }
        await tick();
        expect(started.slice(3)).toEqual(['a', 'b']);
      } finally { gate.resolve(); }
    } finally {
      hold.resolve();
      await Promise.all(calls);
      for (const caller of agents) releaseSyncScheduler(caller);
    }
  });

  it('keeps the last registration’s policy until active and waiting calls have both drained', async () => {
    const agent = {}, two = policy(2), ten = policy(10);
    const gates = [0, 1, 2].map(() => Promise.withResolvers<void>());
    bindSyncScheduler(agent, two);
    const calls = gates.map((gate, id) => withGlobalSyncBackpressure(
      { policy: two, ctx, label: 'durable:' + id }, () => gate.promise,
    ));
    try {
      await tick();
      expect(getSyncBackpressureSnapshot()).toMatchObject({ inflight: 2, queued: 1 });
      releaseSyncScheduler(agent);
      expect(() => bindSyncScheduler(agent, ten)).toThrow(/Incompatible/);
      gates[0].resolve();
      gates[1].resolve();
      await Promise.all(calls.slice(0, 2));
      await tick();
      expect(getSyncBackpressureSnapshot()).toMatchObject({ inflight: 1, queued: 0 });
      expect(() => bindSyncScheduler(agent, ten)).toThrow(/Incompatible/);
      gates[2].resolve();
      await calls[2];
      bindSyncScheduler(agent, ten);
      expect(getSyncBackpressureSnapshot().limit).toBe(10);
    } finally {
      for (const gate of gates) gate.resolve();
      releaseSyncScheduler(agent);
      await Promise.all(calls);
    }
  });

  it('shares compatible settings across registrations and refuses different lane limits', () => {
    const first = {}, second = {};
    const config = { syncAdmission: { fast: { queueTimeoutMs: 40 } } };
    bindSyncScheduler(first, resolveSyncGlobalBackpressure(config));
    try {
      bindSyncScheduler(second, resolveSyncGlobalBackpressure({ ...config, selectedRecoveryContextGraphIds: ['cg'] }));
      releaseSyncScheduler(first);
      expect(() => bindSyncScheduler(first, resolveSyncGlobalBackpressure({ syncAdmission: {
        fast: { queueTimeoutMs: 41 },
      } }))).toThrow(/Incompatible/);
      expect(() => bindSyncScheduler(first, policy(0))).toThrow(/Incompatible/);
    } finally {
      releaseSyncScheduler(first);
      releaseSyncScheduler(second);
    }
  });

  const create = (limit: number) => DKGAgent.create({
    name: 'Scheduler' + limit, chainAdapter: new MockChainAdapter(), nodeRole: 'edge',
    listenHost: '127.0.0.1', listenPort: 0, bootstrapPeers: [], syncGlobalMaxInflight: limit,
    syncOnConnectEnabled: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false,
    durableSyncEnabled: false, agentProfileHeartbeatMs: 0,
  });

  it('releases a bound policy when node startup fails before stop is called', async () => {
    const failed = await create(2), next = await create(10);
    const start = vi.spyOn(failed.node, 'start').mockImplementationOnce(async () => {
      expect(getSyncBackpressureSnapshot().limit).toBe(2);
      throw new Error('injected node startup failure');
    });
    try {
      await expect(failed.start()).rejects.toThrow('injected node startup failure');
      await next.start();
      expect(getSyncBackpressureSnapshot().limit).toBe(10);
    } finally {
      start.mockRestore();
      for (const agent of [failed, next]) { await agent.stop(); await agent.store.close(); }
    }
  });

  it('checks before startup and releases the registration on stop for same-instance restart', async () => {
    const a = await create(2), b = await create(10);
    try {
      await a.start();
      await expect(b.start()).rejects.toThrow(/Incompatible/);
      await a.stop();
      await b.start();
      expect(getSyncBackpressureSnapshot().limit).toBe(10);
      await b.stop();
      await a.start();
      expect(getSyncBackpressureSnapshot().limit).toBe(2);
    } finally {
      for (const agent of [a, b]) { await agent.stop(); await agent.store.close(); }
    }
  });
});
