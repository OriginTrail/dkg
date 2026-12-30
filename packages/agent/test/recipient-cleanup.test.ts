// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recipientCleanupFor } from '../src/internal/recipient-cleanup.js';

describe('clears of shared copies beside the last check of the recipients', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('are seen while they run, after they have ended and after they have failed, for this agent only', async () => {
    const cleanup = recipientCleanupFor({});
    const before = cleanup.observe();
    await recipientCleanupFor({}).clear(async () => true);
    expect(before()).toBe(false);
    let during!: () => boolean;
    await expect(cleanup.clear(async () => {
      during = cleanup.observe();
      throw new Error('failed');
    })).rejects.toThrow('failed');
    expect(before()).toBe(true);
    expect(during()).toBe(true);
    expect(cleanup.observe()()).toBe(false);
  });

  it('begin after the last of the checks, and give their own answer', async () => {
    vi.useFakeTimers();
    const cleanup = recipientCleanupFor({});
    const first = await cleanup.protectLastRead();
    const last = await cleanup.protectLastRead();
    const run = vi.fn(async () => false);
    const pending = cleanup.clear(run);
    first();
    await recipientCleanupFor({}).clear(async () => true);
    expect(run).not.toHaveBeenCalled();
    last();
    expect(await pending).toBe(false);
    expect(run).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('that run end before the check, which waits for them for a second at most', async () => {
    vi.useFakeTimers();
    const cleanup = recipientCleanupFor({});
    let end!: () => void;
    const running = cleanup.clear(() => new Promise<void>((resolve) => { end = resolve; }));
    const checks = vi.fn();
    const check = cleanup.protectLastRead().then((release) => { checks(); return release; });
    await vi.advanceTimersByTimeAsync(900);
    expect(checks).not.toHaveBeenCalled();
    end();
    await running;
    (await check)();
    expect(vi.getTimerCount()).toBe(0);

    // One that waits for something the check itself holds does not stop it.
    const stuck = cleanup.clear(() => new Promise<void>((resolve) => { end = resolve; }));
    const second = cleanup.protectLastRead().then((release) => { checks(); return release; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(checks).toHaveBeenCalledTimes(2);
    (await second)();
    end();
    await stuck;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('are held back for four seconds at most, and by one group of checks only', async () => {
    vi.useFakeTimers();
    const cleanup = recipientCleanupFor({});
    const stalled = await cleanup.protectLastRead();
    const run = vi.fn(async () => true);
    const first = cleanup.clear(run);
    await vi.advanceTimersByTimeAsync(3_999);
    const late = await cleanup.protectLastRead();
    expect(run).not.toHaveBeenCalled();
    // The group ends, and the next one begins before the clear goes on.
    vi.advanceTimersByTime(1);
    const next = cleanup.protectLastRead();
    const second = cleanup.clear(run);
    expect(await first).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    stalled();
    late();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    (await next)();
    expect(await second).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
