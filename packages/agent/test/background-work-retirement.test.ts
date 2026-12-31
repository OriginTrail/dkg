// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundWorkRetirement, backgroundWorkRetirementOf } from '../src/background-work-retirement.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());
describe('background work retirement', () => {
  it('retains quarantine after physical completion until a successful stop retry', async () => {
    vi.useFakeTimers();
    const owner = new BackgroundWorkRetirement();
    const work = gate();
    const release = vi.fn(async () => {});
    const retirement = owner.retire('graph', [work.promise], release);
    const error = Object.assign(new Error('timeout'), { code: 'VM_RECONCILE_SHUTDOWN_TIMEOUT' });
    const log = vi.fn();
    const stop = owner.drainWithTimeout('graph', retirement, 10, () => error, log);
    const failed = expect(stop).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(10);
    await failed;
    expect(owner.status('graph')).toEqual({ pending: true, quarantined: true });
    expect(release).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(() => owner.assertCanReopen()).toThrow(error);
    work.resolve();
    await retirement;
    expect(owner.status('graph')).toEqual({ pending: false, quarantined: true });
    expect(() => owner.assertCanReopen()).toThrow(error);
    const retry = owner.retire('graph', [], async () => {});
    await owner.drainWithTimeout('graph', retry, 10, () => error, log);
    expect(() => owner.assertCanReopen()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('joins an earlier retirement before a retry releases resources', async () => {
    const owner = new BackgroundWorkRetirement();
    const physical = gate();
    const firstReleased = vi.fn(async () => {});
    const nextReleased = vi.fn(async () => {});
    owner.retire('graph', [physical.promise], firstReleased);
    const retry = owner.retire('graph', [], nextReleased);
    await Promise.resolve();
    expect(nextReleased).not.toHaveBeenCalled();
    physical.resolve();
    await retry;
    expect(firstReleased).toHaveBeenCalledOnce();
    expect(nextReleased).toHaveBeenCalledOnce();
    expect(owner.pending('graph')).toBeUndefined();
  });

  it('preserves independent persistence quarantines and clears timers on rejection', async () => {
    vi.useFakeTimers();
    const owner = new BackgroundWorkRetirement();
    const membership = gate();
    const error = new Error('membership timeout');
    const wait = owner.drainWithTimeout('membership', membership.promise, 10, () => error, () => {});
    const failed = expect(wait).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(10);
    await failed;
    await owner.drainWithTimeout('graph', Promise.resolve(), 10, () => new Error(), () => {});
    expect(() => owner.assertCanReopen()).toThrow(error);
    membership.resolve();
    await owner.drainWithTimeout('membership', membership.promise, 10, () => error, () => {});
    const failure = new Error('physical failure');
    await expect(owner.drainWithTimeout('subscription', Promise.reject(failure), 10, () => error, () => {})).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
    expect(owner.status('subscription')).toEqual({ pending: false, quarantined: false });
  });

  it('keeps one owner per instance, including prototype-only lifecycle fixtures', () => {
    const one = Object.create(null);
    expect(backgroundWorkRetirementOf(one)).toBe(backgroundWorkRetirementOf(one));
    expect(backgroundWorkRetirementOf({})).not.toBe(backgroundWorkRetirementOf(one));
  });
});
