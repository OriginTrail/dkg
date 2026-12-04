import { describe, expect, it, vi } from 'vitest';
import {
  BackpressureRegistry, SchedulerPressureTracker,
  type SchedulerIntervalStats, type SchedulerLaneWait,
} from '../src/backpressure-observability.js';

function stats(): SchedulerIntervalStats {
  return {
    recordQueueWait: vi.fn(), recordRejection: vi.fn(),
    takeIntervalQueueWaits: vi.fn(() => []), rejectionTotals: vi.fn(() => []),
  };
}

describe('scheduler interval statistics at the core boundary', () => {
  it('reports a queued rejection once with its elapsed wait and contains observer failures', () => {
    let now = 100;
    const interval = stats();
    const tracker = new SchedulerPressureTracker({ scheduler: 'store', now: () => now, intervalStats: interval });
    const ticket = tracker.enqueue({ lane: 'background', operation: 'store.query' });
    now = 137;
    tracker.rejectQueued(ticket, 'queue_timeout');
    tracker.rejectQueued(ticket, 'queue_timeout');
    expect(interval.recordRejection).toHaveBeenCalledExactlyOnceWith('background', 'store.query', 'queue_timeout', 37);
    expect(interval.recordQueueWait).not.toHaveBeenCalled();
    expect(tracker.snapshot().totals).toMatchObject({ queued: 0, inflight: 0, rejectedTotal: 1 });

    vi.mocked(interval.recordRejection).mockImplementation(() => { throw new Error('metrics unavailable'); });
    const another = tracker.enqueue({ lane: 'normal', operation: 'store.insert' });
    now = 140;
    expect(() => tracker.rejectQueued(another, 'cancelled')).not.toThrow();
    expect(tracker.snapshot().totals).toMatchObject({ queued: 0, inflight: 0, rejectedTotal: 2 });
  });

  it('keeps diagnostic capture non-destructive and collects only registered interval sources in order', () => {
    const registry = new BackpressureRegistry();
    const a = stats(), z = stats();
    const wait: SchedulerLaneWait = { lane: 'normal', maxQueueWaitMs: 37, queueWaitCount: 1, queueWaitBuckets: [1] };
    vi.mocked(a.takeIntervalQueueWaits).mockReturnValueOnce([wait]);
    vi.mocked(a.rejectionTotals).mockReturnValue([{ lane: 'normal', family: 'query', reason: 'queue_timeout', count: 2 }]);
    const tracker = new SchedulerPressureTracker({ scheduler: 'plain' });
    registry.register({ backpressureId: 'z', stats: z });
    const unregister = registry.register({ backpressureId: 'a', stats: a });
    registry.register({ backpressureId: 'plain', getBackpressureSnapshot: () => tracker.snapshot() });
    expect(registry.capture().schedulers.map(source => source.scheduler)).toEqual(['plain']);
    expect(a.takeIntervalQueueWaits).not.toHaveBeenCalled();
    expect(z.takeIntervalQueueWaits).not.toHaveBeenCalled();
    expect(registry.takeIntervalStatsReports()).toEqual([
      { scheduler: 'a', queueWaits: [wait], rejections: [{ lane: 'normal', family: 'query', reason: 'queue_timeout', count: 2 }] },
      { scheduler: 'z', queueWaits: [], rejections: [] },
    ]);
    expect(registry.takeIntervalStatsReports()[0]).toEqual({
      scheduler: 'a', queueWaits: [], rejections: [{ lane: 'normal', family: 'query', reason: 'queue_timeout', count: 2 }],
    });
    unregister();
    expect(registry.takeIntervalStatsReports().map(report => report.scheduler)).toEqual(['z']);
    expect(a.takeIntervalQueueWaits).toHaveBeenCalledTimes(2);
  });
});
