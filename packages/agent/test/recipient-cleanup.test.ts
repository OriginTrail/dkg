// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recipientCleanupFor } from '../src/internal/recipient-cleanup.js';

describe('queued cleanup during the last recipient check', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('observes overlapping, completed and failed clears on this agent only', async () => {
    const subject = recipientCleanupFor({});
    const other = recipientCleanupFor({});
    const before = subject.observe();
    await other.clear(async () => true);
    expect(before()).toBe(false);
    let during!: () => boolean;
    await expect(subject.clear(async () => {
      during = subject.observe();
      throw Error('failed');
    })).rejects.toThrow('failed');
    expect(before()).toBe(true);
    expect(during()).toBe(true);
    expect(subject.observe()()).toBe(false);
  });

  it('releases on the last reader, without blocking a different agent', async () => {
    vi.useFakeTimers();
    const subject = recipientCleanupFor({});
    const first = subject.protectLastRead();
    const last = subject.protectLastRead();
    const run = vi.fn(async () => false);
    const pending = subject.clear(run);
    first();
    await recipientCleanupFor({}).clear(async () => true);
    expect(run).not.toHaveBeenCalled();
    last();
    expect(await pending).toBe(false);
    expect(run).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cannot renew the deadline or let an expired reader release a later group', async () => {
    vi.useFakeTimers();
    const subject = recipientCleanupFor({});
    const stalled = subject.protectLastRead();
    const run = vi.fn(async () => true);
    const first = subject.clear(run);
    await vi.advanceTimersByTimeAsync(3999);
    const late = subject.protectLastRead();
    expect(run).not.toHaveBeenCalled();
    // Expire the old group and open the next before the waiter resumes.
    vi.advanceTimersByTime(1);
    const next = subject.protectLastRead();
    const second = subject.clear(run);
    await Promise.resolve();
    expect(run).toHaveBeenCalledOnce();
    expect(await first).toBe(true);
    stalled();
    late();
    await Promise.resolve();
    expect(run).toHaveBeenCalledOnce();
    next();
    await second;
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
