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
    const queue = new SubscriptionRetryExecutor<null>({
      signal: lifetime.signal, now: Date.now, maxConcurrent: 2, attempt: ({ id }, lease) => attempt(id, lease),
      failed: ({ id }, error) => { failures.push([id, error]); },
    });
    return { queue, lifetime, failures, take: (id: string) => queue.take(id, null, Infinity) };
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
