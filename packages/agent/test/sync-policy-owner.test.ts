import { describe, expect, it } from 'vitest';
import { backpressureRegistry, createOperationContext } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import {
  bindSyncScheduler, releaseSyncScheduler, getSyncBackpressureSnapshot,
  resolveSyncGlobalBackpressure, syncAdmissionWouldBeRefused, withGlobalSyncBackpressure,
} from '../src/sync/backpressure.js';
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
      const before = pressure();
      expect(getSyncBackpressureSnapshot(policy(10))).toMatchObject({ limit: 2, queued: 1, inflight: 2 });
      expect(pressure()).toMatchObject({ inflightLimit: before?.inflightLimit, queueLimit: before?.queueLimit });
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
    await withGlobalSyncBackpressure({ policy: copy, ctx, label: 'copy' }, async () => {
      copy.limit = 10;
      expect(getSyncBackpressureSnapshot().limit).toBe(2);
      expect(syncAdmissionWouldBeRefused({ ...original })).toBe(false);
      expect(() => syncAdmissionWouldBeRefused(copy)).toThrow(/Incompatible/);
    });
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

  it('checks before startup and releases the registration on stop for same-instance restart', async () => {
    const create = (limit: number) => DKGAgent.create({
      name: 'Scheduler' + limit, chainAdapter: new MockChainAdapter(), nodeRole: 'edge',
      listenHost: '127.0.0.1', listenPort: 0, bootstrapPeers: [], syncGlobalMaxInflight: limit,
      syncOnConnectEnabled: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false,
      durableSyncEnabled: false, agentProfileHeartbeatMs: 0,
    });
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
