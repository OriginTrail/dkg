import { describe, expect, it } from 'vitest';
import { backpressureRegistry, createOperationContext } from '@origintrail-official/dkg-core';
import { getSyncBackpressureSnapshot, resolveSyncGlobalBackpressure, withGlobalSyncBackpressure } from '../src/sync/backpressure.js';
import { tick } from './_helpers/priority-admission.js';

describe('sync backpressure partitions', () => {
  it('keeps selected recovery reserved inside the partitioned slow lane', async () => {
    const ctx = createOperationContext('sync');
    const selectedCg = 'urn:cg:partitioned-selected';
    const policy = resolveSyncGlobalBackpressure({
      selectedRecoveryContextGraphIds: [selectedCg],
      syncAdmission: {
        globalMaxInflight: 3,
        fast: { maxInflight: 1, queueLimit: 2, queueTimeoutMs: 100 },
        slow: {
          maxInflight: 2,
          foregroundReserved: 1,
          foregroundQueueLimit: 2,
          backgroundMaxInflight: 1,
          backgroundQueueLimit: 0,
        },
      },
    });
    const events: string[] = [];
    let releaseBackground!: () => void;
    let releaseSelected!: () => void;
    let releaseFast!: () => void;

    const background = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: 'urn:cg:unrelated',
      label: 'durable:unrelated-vm-recovery',
      lane: 'durable',
      source: 'vm-recovery',
    }, async () => new Promise<void>((resolve) => {
      events.push('background-start');
      releaseBackground = resolve;
    }));
    await tick();

    await expect(withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: 'urn:cg:another-unrelated',
      label: 'durable:another-unrelated-vm-recovery',
      lane: 'durable',
      source: 'vm-recovery',
    }, async () => { events.push('second-background-start'); }))
      .rejects.toMatchObject({ reason: 'queue_full' });
    // #3251: unrelated shared-memory recovery runs in the reserved
    // shared-memory slot instead, which leaves the selected slot alone.
    await withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: 'urn:cg:another-unrelated',
      label: 'swm-recovery:unrelated',
      lane: 'swm_recovery',
      source: 'swm-recovery',
    }, async () => { events.push('unrelated-swm-recovery-start'); });

    const selected = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'durable:selected-vm-recovery',
      lane: 'durable',
      source: 'vm-recovery',
    }, async () => new Promise<void>((resolve) => {
      events.push('selected-start');
      releaseSelected = resolve;
    }));
    const fast = withGlobalSyncBackpressure({
      policy,
      ctx,
      label: 'changelog:selected-delta',
      lane: 'changelog',
      source: 'reconcile',
    }, async () => new Promise<void>((resolve) => {
      events.push('fast-start');
      releaseFast = resolve;
    }));
    await tick();

    try {
      expect(events).toEqual([
        'background-start',
        'unrelated-swm-recovery-start',
        'selected-start',
        'fast-start',
      ]);
      expect(getSyncBackpressureSnapshot(policy)).toMatchObject({
        inflight: 3,
        queued: 0,
        limit: 3,
      });
    } finally {
      releaseBackground();
      releaseSelected();
      releaseFast();
      await Promise.all([background, selected, fast]);
    }
  });

  it('bounds fast queue wait with the configured timeout', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncAdmission: {
        globalMaxInflight: 2,
        fast: { maxInflight: 1, queueLimit: 1, queueTimeoutMs: 10 },
        slow: {
          maxInflight: 1,
          foregroundReserved: 1,
          foregroundQueueLimit: 0,
          backgroundMaxInflight: 0,
          backgroundQueueLimit: 0,
        },
      },
    });
    let releaseRunning!: () => void;
    const running = withGlobalSyncBackpressure({
      policy, ctx, label: 'changelog:running', lane: 'changelog', source: 'reconcile',
    }, async () => new Promise<void>((resolve) => { releaseRunning = resolve; }));
    await tick();

    try {
      await expect(withGlobalSyncBackpressure({
        policy, ctx, label: 'changelog:queued', lane: 'changelog', source: 'reconcile',
      }, async () => {})).rejects.toMatchObject({ reason: 'queue_timeout' });
    } finally {
      releaseRunning();
      await running;
    }
  });

  it('publishes real fast/slow partitions from the production sync-global queue', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncAdmission: {} });
    let releaseFast!: () => void;
    let releaseSlow!: () => void;
    const fastWork = withGlobalSyncBackpressure(
      { policy, ctx, label: 'changelog:delta', lane: 'changelog', source: 'reconcile' },
      async () => new Promise<void>((resolve) => { releaseFast = resolve; }),
    );
    const slowWork = withGlobalSyncBackpressure(
      { policy, ctx, label: 'durable:snapshot', lane: 'durable', source: 'on-connect' },
      async () => new Promise<void>((resolve) => { releaseSlow = resolve; }),
    );
    await tick();

    try {
      const snapshot = backpressureRegistry.capture().schedulers.find(
        (scheduler) => scheduler.scheduler === 'sync-global',
      );
      // 72 + 16 queued and 10 + 1 running: the reserved shared-memory slot
      // and its queue (#3251) are part of the slow lane.
      expect(snapshot).toMatchObject({
        capacityModel: 'partitioned',
        totals: { queueLimit: 88, inflightLimit: 11, inflight: 2 },
      });
      expect(snapshot!.lanes.find((lane) => lane.lane === 'fast')).toMatchObject({
        capacityModel: 'partitioned',
        queueLimit: 64,
        inflightLimit: 8,
        inflight: 1,
      });
      expect(snapshot!.lanes.find((lane) => lane.lane === 'slow')).toMatchObject({
        capacityModel: 'partitioned',
        queueLimit: 24,
        inflightLimit: 3,
        inflight: 1,
      });
    } finally {
      releaseFast();
      releaseSlow();
      await Promise.all([fastWork, slowWork]);
    }
  });
});
