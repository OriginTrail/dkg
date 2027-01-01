// map-with-concurrency.test.ts
//
// Pins the catch-up fan-out cap (2026-07-07 sync-storm mitigation): results
// stay in input order and one-per-item (so the downstream aggregation is
// unchanged), and no more than `limit` callbacks are ever in flight (so a
// high-degree node's subscribe round can't flood its own store).
import { describe, it, expect, vi } from 'vitest';
import {
  everyWithConcurrency,
  mapWithConcurrencyAbortAndDrain,
  mapWithConcurrency,
  mapWithConcurrencyDrained,
  mapWithConcurrencySettled,
} from '../src/map-with-concurrency.js';
import { CATCHUP_MAX_CONCURRENT_PEER_SYNCS } from '../src/sync/catchup-concurrency.js';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('mapWithConcurrency', () => {
  it('preserves input order and shape regardless of completion order', async () => {
    const out = await mapWithConcurrency([10, 20, 30, 40], 2, async (n, i) => {
      // Later items resolve FIRST — output must still be in input order.
      await new Promise((r) => setTimeout(r, (4 - i) * 5));
      return n * 2;
    });
    expect(out).toEqual([20, 40, 60, 80]);
  });

  it('never runs more than `limit` callbacks concurrently', async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency(Array.from({ length: 20 }, (_, i) => i), 4, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return n;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1); // actually parallel, not accidentally serial
  });

  it('runs every item exactly once', async () => {
    const seen = new Set<number>();
    let calls = 0;
    const items = Array.from({ length: 50 }, (_, i) => i);
    await mapWithConcurrency(items, 5, async (n) => {
      calls++;
      seen.add(n);
      await tick();
      return n;
    });
    expect(calls).toBe(50);
    expect(seen.size).toBe(50);
  });

  it('degrades to plain Promise.all when limit >= length or <= 0 (unbounded parity)', async () => {
    let peak = 0;
    let inFlight = 0;
    const run = (limit: number) =>
      mapWithConcurrency([1, 2, 3], limit, async (n) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight--;
        return n;
      });
    peak = 0; inFlight = 0;
    expect(await run(10)).toEqual([1, 2, 3]);
    expect(peak).toBe(3); // all at once
    peak = 0; inFlight = 0;
    expect(await run(0)).toEqual([1, 2, 3]);
    expect(peak).toBe(3);
  });

  it('empty input returns empty array without calling fn', async () => {
    let called = false;
    const out = await mapWithConcurrency([], 4, async () => { called = true; return 1; });
    expect(out).toEqual([]);
    expect(called).toBe(false);
  });

  it('propagates a rejection like Promise.all (callers isolate inside fn)', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
  });

  it('settles false promptly and does not schedule queued predicates', async () => {
    let release!: () => void;
    const hanging = new Promise<void>((resolve) => { release = resolve; });
    const started: number[] = [];
    const signals: AbortSignal[] = [];
    const pending = everyWithConcurrency([0, 1, 2, 3, 4, 5], 3, async (item, _index, signal) => {
      started.push(item);
      signals.push(signal);
      if (item === 0) return false;
      await hanging;
      return true;
    });
    await expect(pending).resolves.toBe(false);
    expect(started).toEqual([0, 1, 2]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    release();
    await tick();
    expect(started).toEqual([0, 1, 2]);
  });

  it('returns true only after every bounded predicate succeeds', async () => {
    const seen: number[] = [];
    await expect(everyWithConcurrency([1, 2, 3, 4], 2, async (item) => {
      await tick();
      seen.push(item);
      return true;
    })).resolves.toBe(true);
    expect(seen.sort()).toEqual([1, 2, 3, 4]);
  });

  it('rejects promptly on external abort and forwards it to active predicates', async () => {
    const stop = new AbortController();
    const signals: AbortSignal[] = [];
    const pending = everyWithConcurrency([0, 1, 2, 3], 2, async (_item, _index, signal) => {
      signals.push(signal);
      return await new Promise<boolean>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }, stop.signal);
    await tick();
    const reason = new Error('caller stopped');
    stop.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('settles every bounded callback and preserves fulfillment and rejection order', async () => {
    let inFlight = 0;
    let peak = 0;
    const settled = await mapWithConcurrencySettled([1, 2, 3, 4], 2, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick();
      inFlight -= 1;
      if (n % 2 === 0) throw new Error(`failed ${n}`);
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(settled).toEqual([
      { status: 'fulfilled', value: 10 },
      { status: 'rejected', reason: new Error('failed 2') },
      { status: 'fulfilled', value: 30 },
      { status: 'rejected', reason: new Error('failed 4') },
    ]);
  });

  it('default concurrency is a small positive cap', () => {
    expect(CATCHUP_MAX_CONCURRENT_PEER_SYNCS).toBeGreaterThan(0);
    expect(CATCHUP_MAX_CONCURRENT_PEER_SYNCS).toBeLessThanOrEqual(16);
  });
});

describe('mapWithConcurrencyDrained', () => {
  it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_VALUE])('retains the legacy limit normalization for %s', async limit => {
    expect(await mapWithConcurrencyDrained([3, 1, 2], limit, async n => n * 2)).toEqual([6, 2, 4]);
    expect(await mapWithConcurrencyDrained([], limit, async () => 0)).toEqual([]);
  });

  it('preserves input order and the concurrency bound', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrencyDrained([10, 20, 30, 40, 50], 2, async (n, i) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Later items resolve first: the output must still be in input order.
      await new Promise((r) => setTimeout(r, (5 - i) * 3));
      inFlight--;
      return n * 2;
    });
    expect(out).toEqual([20, 40, 60, 80, 100]);
    expect(peak).toBe(2);
    expect(await mapWithConcurrencyDrained([], 2, async () => 1)).toEqual([]);
    // A non-positive bound runs every item at once, like the plain map.
    expect(await mapWithConcurrencyDrained([1, 2, 3], 0, async (n) => n + 1)).toEqual([2, 3, 4]);
  });

  it('starts nothing after a rejection and rejects only once the running callbacks have finished', async () => {
    const started: number[] = [];
    const finished: number[] = [];
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => { releaseSibling = resolve; });
    let settled = false;

    const run = mapWithConcurrencyDrained([0, 1, 2, 3, 4], 2, async (n) => {
      started.push(n);
      if (n === 0) throw new Error('item 0 failed');
      await siblingGate;
      finished.push(n);
      return n;
    }).finally(() => { settled = true; });
    run.catch(() => undefined);

    await tick();
    // Item 0 threw and item 1 is still running: the call is not settled yet,
    // and nothing after item 1 was started.
    expect(started).toEqual([0, 1]);
    expect(settled).toBe(false);

    releaseSibling();
    await expect(run).rejects.toThrow('item 0 failed');
    expect(finished).toEqual([1]);
    expect(started).toEqual([0, 1]);
  });

  it('rejects with the first error when several callbacks fail', async () => {
    const run = mapWithConcurrencyDrained([0, 1, 2], 3, async (n) => {
      await new Promise((r) => setTimeout(r, (3 - n) * 3));
      throw new Error(`item ${n} failed`);
    });
    // Item 2 fails first in time; that is the error the call reports.
    await expect(run).rejects.toThrow('item 2 failed');
  });
});


describe('mapWithConcurrencyAbortAndDrain', () => {
  it('preserves a synchronous failure and never dispatches the next row', async () => {
    const failure = new Error('sync');
    const started: number[] = [];
    await expect(mapWithConcurrencyAbortAndDrain([0, 1], 2, row => {
      started.push(row);
      throw failure;
    })).rejects.toBe(failure);
    expect(started).toEqual([0]);
  });

  it('preserves input order under bounded out-of-order completion', async () => {
    let active = 0; let peak = 0;
    expect(await mapWithConcurrencyAbortAndDrain([1, 2, 3, 4], 2, async (n, index, signal) => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5 - n));
      expect(signal.aborted).toBe(false); active--;
      return n + index;
    })).toEqual([1, 3, 5, 7]);
    expect(peak).toBe(2);
  });

  it('retains the first error, aborts siblings and drains noncooperative work before rejecting', async () => {
    const failure = new Error('first');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started: number[] = []; const signals: AbortSignal[] = [];
    let settled = false;
    const task = mapWithConcurrencyAbortAndDrain([0, 1, 2, 3], 2, async (n, _index, signal) => {
      started.push(n); signals.push(signal);
      if (n === 0) { await tick(); throw failure; }
      await held; throw new Error('later');
    }).catch(error => { settled = true; return error; });
    await tick(); await tick();
    expect(started).toEqual([0, 1]); expect(settled).toBe(false);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    release(); expect(await task).toBe(failure);
  });

  it('follows cancellation, drains and removes its source listener', async () => {
    const stop = new AbortController(); const reason = new Error('stop');
    const added = vi.spyOn(stop.signal, 'addEventListener');
    const removed = vi.spyOn(stop.signal, 'removeEventListener');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started: number[] = []; let settled = false;
    const task = mapWithConcurrencyAbortAndDrain([0, 1, 2], 1, async n => {
      started.push(n); await held; return n;
    }, stop.signal).catch(error => { settled = true; return error; });
    stop.abort(reason); await tick();
    expect(settled).toBe(false); expect(started).toEqual([0]);
    release(); expect(await task).toBe(reason);
    expect(removed.mock.calls[0]?.slice(0, 2)).toEqual(added.mock.calls[0]?.slice(0, 2));
  });

  it('starts nothing for a cancelled caller and cleans up an empty successful batch', async () => {
    const stop = new AbortController(); stop.abort(); const fn = vi.fn();
    await expect(mapWithConcurrencyAbortAndDrain([0], 1, fn, stop.signal)).rejects.toBe(stop.signal.reason);
    expect(fn).not.toHaveBeenCalled();
    const live = new AbortController(); const removed = vi.spyOn(live.signal, 'removeEventListener');
    expect(await mapWithConcurrencyAbortAndDrain([], 1, fn, live.signal)).toEqual([]);
    expect(removed).toHaveBeenCalledOnce();
  });
});
