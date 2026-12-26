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
    const queue = new SubscriptionRetryExecutor<null>({
      signal: lifetime.signal, now: Date.now, maxConcurrent: 2, attempt: ({ id }, lease) => attempt(id, lease),
    });
    return { queue, lifetime, take: (id: string) => queue.take(id, null, Infinity) };
  };

  it('keeps every row until its own attempt ends it, by its answer or an error', async () => {
    const attempts = new Map<string, number>();
    const { queue, take } = queueOf(async (id) => {
      const count = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, count);
      if (id === 'fails') throw new Error('unexpected');
      return count === 3 ? undefined : Date.now() + DAY;
    });
    const ids = ['fails', ...Array.from({ length: 200 }, (_, index) => `graph-${index}`)];
    expect(ids.map(take)).toEqual(ids.map(() => true));
    await vi.advanceTimersByTimeAsync(DAY + 1);
    expect(queue.has('fails')).toBe(false);
    expect(queue.size).toBe(200);
    await vi.advanceTimersByTimeAsync(DAY + 1);
    expect(queue.size).toBe(0);
    expect([...attempts.values()]).toEqual([1, ...Array.from({ length: 200 }, () => 3)]);
  });

  it('gives a check no time limit, and ends it with the queue', async () => {
    let answer!: (value: string) => void;
    const seen: unknown[] = [];
    const { queue, lifetime, take } = queueOf(async (id, lease) => {
      seen.push(await lease.check(() => (
        id === 'answered' ? new Promise((resolve) => { answer = resolve; }) : new Promise(() => {})
      )).catch((error: Error) => error.name));
      return undefined;
    });
    take('answered');
    take('waits');
    await vi.advanceTimersByTimeAsync(30 * DAY);
    expect(seen).toEqual([]);
    answer('late');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['late']);
    lifetime.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['late', 'AbortError']);
    expect(queue.size).toBe(0);
  });
});
