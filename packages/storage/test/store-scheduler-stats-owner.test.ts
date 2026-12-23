import { describe, expect, it, vi } from 'vitest';
import { BackpressureRegistry, SchedulerPressureTracker, SCHEDULER_QUEUE_WAIT_BUCKET_UPPER_MS } from '@origintrail-official/dkg-core';
import { StoreSchedulerStats, STORE_QUEUE_WAIT_BUCKET_UPPER_MS } from '../src/store-scheduler-stats.js';
import { StorePriorityScheduler } from '../src/store-priority-scheduler.js';

describe('tracker-owned store intervals', () => {
  it('counts each terminal queue transition once and keeps capture independent of interval reads', () => {
    let now = 0;
    const stats = new StoreSchedulerStats(['normal', 'ack', 'background']);
    const tracker = new SchedulerPressureTracker({ scheduler: 'store-test', now: () => now, intervalStats: stats });
    const registry = new BackpressureRegistry();
    registry.register({ backpressureId: 'store-test', stats, getBackpressureSnapshot: () => tracker.snapshot() });
    const started = tracker.enqueue({ lane: 'normal', operation: 'test.start' });
    now = 10;
    tracker.start(started);
    tracker.start(started);
    tracker.cancelQueued(started);
    const expired = tracker.enqueue({ lane: 'ack', operation: 'agent.storageAck.read' });
    now = 45;
    tracker.rejectQueued(expired, 'queue_wait_timeout');
    tracker.rejectQueued(expired, 'queue_wait_timeout');
    const cancelled = tracker.enqueue({ lane: 'background', operation: 'test.cancel' });
    now = 50;
    tracker.cancelQueued(cancelled);
    tracker.cancelQueued(cancelled);
    tracker.reject({ lane: 'normal', operation: 'publisher.asyncLift.list' }, 'queue_full');
    tracker.finish(started, 'completed');
    expect(registry.capture().schedulers[0].totals).toMatchObject({ queued: 0, inflight: 0, rejectedTotal: 2 });
    registry.capture();
    const [first] = registry.takeIntervalStatsReports();
    expect(first.queueWaits.map(x => [x.lane, x.queueWaitCount, x.maxQueueWaitMs])).toEqual([
      ['normal', 1, 10], ['ack', 1, 35], ['background', 1, 5],
    ]);
    expect(STORE_QUEUE_WAIT_BUCKET_UPPER_MS).toBe(SCHEDULER_QUEUE_WAIT_BUCKET_UPPER_MS);
    for (const wait of first.queueWaits) {
      expect(wait.queueWaitBuckets).toHaveLength(SCHEDULER_QUEUE_WAIT_BUCKET_UPPER_MS.length + 1);
      const bucket = SCHEDULER_QUEUE_WAIT_BUCKET_UPPER_MS.findIndex(bound => bound >= wait.maxQueueWaitMs);
      expect(wait.queueWaitBuckets[bucket]).toBe(1);
    }
    expect(first.rejections).toEqual([
      { lane: 'ack', family: 'agent.storageAck', reason: 'queue_wait_timeout', count: 1 },
      { lane: 'normal', family: 'publisher.asyncLift', reason: 'queue_full', count: 1 },
    ]);
    const [next] = registry.takeIntervalStatsReports();
    expect(next.queueWaits.map(x => x.queueWaitCount)).toEqual([0, 0, 0]);
    expect(next.rejections).toEqual(first.rejections);
  });

  it('one registration and undo expose both views, without inventing snapshots for legacy stats-only sources', async () => {
    const registry = new BackpressureRegistry();
    const scheduler = new StorePriorityScheduler({ controlId: 'store-control-test' });
    const undo = registry.register(scheduler);
    await scheduler.run('normal', 'test.work', async () => undefined);
    expect(registry.capture().schedulers.map(x => x.scheduler)).toEqual(['store-control-test']);
    expect(registry.takeIntervalStatsReports()[0].queueWaits[0].queueWaitCount).toBe(1);
    undo();
    expect(registry.capture().schedulers).toEqual([]);
    expect(registry.takeIntervalStatsReports()).toEqual([]);
    const stats = new StoreSchedulerStats(['control']);
    const legacy = { backpressureId: scheduler.backpressureId, stats };
    const undoLegacy = registry.register(legacy);
    undo(); // Stale undo cannot unregister the replacement.
    expect(registry.capture()).toMatchObject({ schedulers: [], failures: [] });
    expect(registry.takeIntervalStatsReports()).toHaveLength(1);
    expect(() => registry.register(scheduler)).toThrow('already registered');
    undoLegacy();
  });

  it('accumulator failures cannot prevent start, rejection, cancellation or physical release', () => {
    const stats = new StoreSchedulerStats(['normal']);
    vi.spyOn(stats, 'recordQueueWait').mockImplementation(() => { throw new Error('broken interval sink'); });
    vi.spyOn(stats, 'recordRejection').mockImplementation(() => { throw new Error('broken rejection sink'); });
    const tracker = new SchedulerPressureTracker({ scheduler: 'fail-open', intervalStats: stats });
    const ticket = () => tracker.enqueue({ lane: 'normal', operation: 'test.work' });
    const started = ticket();
    tracker.start(started);
    expect(tracker.snapshot().totals.inflight).toBe(1);
    tracker.finish(started, 'completed');
    tracker.rejectQueued(ticket(), 'queue_wait_timeout');
    tracker.cancelQueued(ticket());
    tracker.reject({ lane: 'normal', operation: 'test.work' }, 'queue_full');
    expect(tracker.snapshot().totals).toMatchObject({ queued: 0, inflight: 0, rejectedTotal: 2 });
  });
});
