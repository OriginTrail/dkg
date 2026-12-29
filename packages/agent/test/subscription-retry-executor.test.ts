// SPDX-License-Identifier: Apache-2.0
/** The shared retry queue for an owner that sets no limits. With limits: `context-graph-subscription-name-binding-retry.test.ts`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionRetryExecutor, type SubscriptionRetryLease } from '../src/subscription-retry-executor.js';

const DAY = 86_400_000;

describe('a subscription retry queue without limits', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const queueOf = (attempt: (id: string, lease: SubscriptionRetryLease) => Promise<number | undefined>) => {
    const lifetime = new AbortController();
    const failures: Array<[string, unknown]> = [];
    const clock = vi.fn(() => Date.now());
    const queue = new SubscriptionRetryExecutor<null>({
      signal: lifetime.signal, now: clock, maxConcurrent: 2, attempt: ({ id }, lease) => attempt(id, lease),
      failed: ({ id }, error) => { failures.push([id, error]); },
    });
    return { queue, clock, lifetime, failures, take: (id: string) => queue.take(id, null, Infinity) };
  };

  it('keeps every row until its own attempt ends it, by its answer or an error', async () => {
    const attempts = new Map<string, number>();
    const { queue, failures, take } = queueOf(async (id) => {
      const count = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, count);
      if (id === 'fails') throw new Error('unexpected');
      return count === 3 ? undefined : Date.now() + DAY;
    });
    const ids = ['fails', ...Array.from({ length: 200 }, (_, index) => `graph-${index}`)];
    expect(ids.map(take)).toEqual(ids.map(() => true));
    await vi.advanceTimersByTimeAsync(DAY + 1);
    expect(queue.has('fails')).toBe(false);
    expect(failures).toEqual([['fails', new Error('unexpected')]]);
    expect(queue.size).toBe(200);
    await vi.advanceTimersByTimeAsync(DAY + 1);
    expect(queue.size).toBe(0);
    expect([...attempts.values()]).toEqual([1, ...Array.from({ length: 200 }, () => 3)]);
  });

  it('tells an attempt whether its row still counts', async () => {
    const leases: SubscriptionRetryLease[] = [];
    const { lifetime, take } = queueOf(async (id, lease) => {
      leases.push(lease);
      return id === 'waits' ? Date.now() + DAY : undefined;
    });
    take('waits');
    take('ends');
    await vi.advanceTimersByTimeAsync(0);
    expect(leases.map((lease) => lease.isCurrent())).toEqual([true, false]);
    lifetime.abort();
    expect(leases.map((lease) => lease.isCurrent())).toEqual([false, false]);
  });

  it('asks only about the row it is told to move, and leaves the clock alone when that stays as it is', async () => {
    const attempted: string[] = [];
    const { queue, clock, take } = queueOf(async (id) => { attempted.push(id); return Date.now() + DAY; });
    for (const id of ['one', 'two', 'three']) take(id);
    await vi.advanceTimersByTimeAsync(0);
    attempted.length = 0;
    const looked: string[] = [];
    const moveTo = (id: string, dueAt: number | undefined) => queue.rescheduleRow(id, (row) => { looked.push(row.id); return dueAt; });
    clock.mockClear();
    moveTo('none', Date.now());
    moveTo('one', undefined);
    moveTo('one', queue.get('one')!.dueAt);
    expect(looked).toEqual(['one', 'one']);
    expect(clock, 'nothing to schedule anew').not.toHaveBeenCalled();
    moveTo('two', Date.now() + 1_000);
    expect(looked).toEqual(['one', 'one', 'two']);
    await vi.advanceTimersByTimeAsync(999);
    expect(attempted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempted).toEqual(['two']);
  });

  it('ends with its signal', async () => {
    const { queue, lifetime, take } = queueOf(async () => Date.now() + DAY);
    take('waits');
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.size).toBe(1);
    lifetime.abort();
    expect(queue.size).toBe(0);
    expect(take('late')).toBe(false);
  });
});
