import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backpressureRegistry, createOperationContext } from '@origintrail-official/dkg-core';
import {
  getSyncBackpressureSnapshot, resolveSyncGlobalBackpressure, syncAdmissionWouldBeRefused, withGlobalSyncBackpressure,
} from '../src/sync/backpressure.js';
import { tick } from './_helpers/priority-admission.js';

const published = () => backpressureRegistry.capture().schedulers.find(
  (scheduler) => scheduler.scheduler === 'sync-global',
);
const publishedLane = (name: string) => published()!.lanes.find((lane) => lane.lane === name);

let skippedMs = 0;

beforeEach(() => {
  // A refusal keeps its lane `saturated` for a minute on the scheduler that
  // all tests share, so each test starts more than a minute after the last.
  const real = performance.now.bind(performance);
  skippedMs += 61_000;
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skippedMs);
});

afterEach(() => { vi.restoreAllMocks(); });

describe('sync backpressure partitions', () => {
  it('reports a full slow queue as saturated whatever room the shared-memory reserve has (#3280)', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncAdmission: {} });
    const catchUp = { policy, ctx, label: 'durable:catch-up', lane: 'durable', source: 'catchup-foreground' } as const;
    const gate = Promise.withResolvers<void>();
    const rejectedBefore = publishedLane('slow')?.rejectedTotal ?? 0;
    // Two slow slots and a foreground queue of eight.
    const calls = Array.from({ length: 10 }, () => withGlobalSyncBackpressure(catchUp, () => gate.promise));
    await tick();

    try {
      expect(syncAdmissionWouldBeRefused(policy, catchUp)).toBe(true);
      expect(published()!.state).toBe('saturated');
      expect(published()).toMatchObject({
        totals: { queued: 8, queueLimit: 88, inflight: 2, inflightLimit: 11 },
        pools: [
          { pool: 'general', queued: 8, queueLimit: 72, inflight: 2, inflightLimit: 10 },
          { pool: 'shared-memory', queued: 0, queueLimit: 16, inflight: 0, inflightLimit: 1 },
        ],
      });
      expect(publishedLane('slow')).toMatchObject({
        state: 'saturated',
        rejectedTotal: rejectedBefore,
        queued: 8,
        queueLimit: 24,
        poolPressure: { pool: 'general', queued: 8, queueLimit: 8 },
      });
    } finally {
      gate.resolve();
      await Promise.all(calls);
    }
  });

  it('judges a lane on the whole general queue once that is full, before the lane has filled its part (#3280)', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncAdmission: {}, syncGlobalQueueLimit: 4 });
    const catchUp = { policy, ctx, label: 'durable:catch-up', lane: 'durable', source: 'catchup-foreground' } as const;
    const gate = Promise.withResolvers<void>();
    const calls = Array.from({ length: 5 }, () => withGlobalSyncBackpressure(catchUp, () => gate.promise));
    await tick();

    try {
      // Three of four: the lane has five places left, and the queue has one for it.
      expect(syncAdmissionWouldBeRefused(policy, catchUp)).toBe(false);
      expect(publishedLane('slow')).toMatchObject({
        state: 'healthy', poolPressure: { pool: 'general', queued: 3, queueLimit: 8 },
      });
      calls.push(withGlobalSyncBackpressure(catchUp, () => gate.promise));
      await tick();
      expect(syncAdmissionWouldBeRefused(policy, catchUp)).toBe(true);
      expect(published()!.state).toBe('saturated');
      expect(publishedLane('slow')).toMatchObject({
        state: 'saturated', queued: 4, poolPressure: { pool: 'general', queued: 4, queueLimit: 4 },
      });
      // Nothing waits in the fast lane, so nothing holds it back.
      expect(publishedLane('fast')).toMatchObject({ state: 'healthy', queued: 0 });
    } finally {
      gate.resolve();
      await Promise.all(calls);
    }
  });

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
