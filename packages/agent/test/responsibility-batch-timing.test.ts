// SPDX-License-Identifier: Apache-2.0

/**
 * The line about one scheduled batch of catalog responsibilities. That a node
 * writes it for its batches is shown in `catchup-lane-lease-kept.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ResponsibilityBatchTiming } from '../src/internal/responsibility-batch-timing.js';

describe('the timing of a responsibility batch', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  const log = () => ({ info: vi.fn(), debug: vi.fn() });
  const lines = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.map(([, message]) => message);
  const after = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

  it('says how long the first graph waited, how long the chain took, and the rest', async () => {
    const timing = new ResponsibilityBatchTiming();
    const written = log();
    timing.queued();
    vi.advanceTimersByTime(700);
    timing.queued();
    const batch = timing.take(3, written);
    vi.advanceTimersByTime(40);
    const read = batch.chain(after(500).then(() => 'read'));
    await vi.advanceTimersByTimeAsync(500);
    await expect(read).resolves.toBe('read');
    vi.advanceTimersByTime(60);
    batch.end();
    batch.end();

    expect(lines(written.info)).toEqual(['RFC-64 responsibility batch: graphs=3 queued=700ms chain=500ms store=100ms']);
    expect(written.debug).not.toHaveBeenCalled();
  });

  it('writes a short batch at debug level, counts a failed read, and starts the next wait anew', async () => {
    const timing = new ResponsibilityBatchTiming();
    const written = log();
    timing.queued();
    vi.advanceTimersByTime(25);
    const batch = timing.take(1, written);
    const read = batch.chain(after(10).then(() => { throw new Error('no answer'); }));
    read.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10);
    await expect(read).rejects.toThrow('no answer');
    batch.end();
    vi.advanceTimersByTime(5_000);
    timing.take(1, written).end();

    expect(written.info).not.toHaveBeenCalled();
    expect(lines(written.debug)).toEqual([
      'RFC-64 responsibility batch: graphs=1 queued=25ms chain=10ms store=0ms',
      'RFC-64 responsibility batch: graphs=1 queued=0ms chain=0ms store=0ms',
    ]);
  });
});
