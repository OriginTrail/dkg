import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDashboardRetentionPruner } from '../src/daemon/dashboard-retention-pruner.js';

const SIX_HOURS = 6 * 60 * 60_000;

describe('startDashboardRetentionPruner', () => {
  afterEach(() => vi.useRealTimers());

  it('prunes node-ui.db once per interval, not before', async () => {
    vi.useFakeTimers();
    const prune = vi.fn(async () => {});
    const timer = startDashboardRetentionPruner({ dashDb: { prune }, intervalMs: SIX_HOURS });
    try {
      await vi.advanceTimersByTimeAsync(SIX_HOURS - 1);
      expect(prune).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(prune).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SIX_HOURS);
      expect(prune).toHaveBeenCalledTimes(2);
    } finally {
      clearInterval(timer);
    }
  });

  it('does not keep the process alive', () => {
    const timer = startDashboardRetentionPruner({ dashDb: { prune: async () => {} }, intervalMs: SIX_HOURS });
    try {
      expect(timer.hasRef()).toBe(false);
    } finally {
      clearInterval(timer);
    }
  });

  it('keeps pruning after a prune rejects or throws, with no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    vi.useFakeTimers();
    const prune = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('disk I/O error'))
      .mockImplementationOnce(() => { throw new Error('database is closed'); })
      .mockResolvedValue(undefined);
    const timer = startDashboardRetentionPruner({ dashDb: { prune }, intervalMs: 1_000 });
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(prune).toHaveBeenCalledTimes(3);
      vi.useRealTimers();
      // Node reports an unhandled rejection after the turn it happened in.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      clearInterval(timer);
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
