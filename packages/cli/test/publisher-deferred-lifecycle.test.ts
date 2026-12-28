import { afterEach, expect, it, vi } from 'vitest';
import { createPublisherStartupLifecycle } from '../src/publisher-startup-lifecycle.js';
import type { PublisherStartupOutcome, PublisherState } from '../src/publisher-runner.js';

const initialState: PublisherState = {
  runtime: null, availability: { available: false, reason: 'publisher_starting', retryable: true, operatorActionRequired: false },
};
afterEach(() => vi.useRealTimers());

it('stops before scheduling and shares one drain even if scheduling is attempted later', async () => {
  vi.useFakeTimers();
  const start = vi.fn();
  const lifecycle = createPublisherStartupLifecycle({ initialState, start, log: vi.fn() });
  expect(lifecycle.phase).toBe('idle');
  const stopped = lifecycle.stop();
  expect(lifecycle.stop()).toBe(stopped);
  lifecycle.schedule();
  await vi.runAllTimersAsync();
  await stopped;
  expect(start).not.toHaveBeenCalled();
  expect(lifecycle.state).toBe(initialState);
  expect(lifecycle.phase).toBe('stopped');
});

it('starts once, latches cancellation synchronously and shares the pending drain', async () => {
  vi.useFakeTimers();
  let resolve!: (outcome: PublisherStartupOutcome) => void;
  const started = new Promise<PublisherStartupOutcome>(done => { resolve = done; });
  const start = vi.fn((_signal: AbortSignal) => started);
  const lifecycle = createPublisherStartupLifecycle({ initialState, start, log: vi.fn() });
  lifecycle.schedule(); lifecycle.schedule();
  expect(lifecycle.phase).toBe('scheduled');
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenCalledOnce();
  expect(lifecycle.phase).toBe('starting');
  const reason = new Error('daemon is stopping');
  lifecycle.beginShutdown(reason);
  expect(start.mock.calls[0][0].reason).toBe(reason);
  const drained = vi.fn();
  const stop = lifecycle.stop();
  void stop.then(drained);
  expect(lifecycle.stop()).toBe(stop);
  await Promise.resolve();
  expect(drained).not.toHaveBeenCalled();
  resolve({ runtime: null, availability: { available: false, reason: 'publisher_disabled', retryable: false, operatorActionRequired: true } });
  await stop;
  expect(lifecycle.state).toBe(initialState);
  expect(lifecycle.phase).toBe('stopped');
});

it('exposes a failed startup without publishing readiness or retrying', async () => {
  vi.useFakeTimers();
  const failure = new Error('factory failed');
  const start = vi.fn(async () => { throw failure; });
  const lifecycle = createPublisherStartupLifecycle({ initialState, start, log: vi.fn() });
  lifecycle.schedule();
  await vi.advanceTimersByTimeAsync(0);
  expect(lifecycle.phase).toBe('unavailable');
  expect(lifecycle.state).toMatchObject({ runtime: null, error: failure,
    availability: { available: false, reason: 'publisher_startup_failed' } });
  lifecycle.schedule();
  await vi.runAllTimersAsync();
  expect(start).toHaveBeenCalledOnce();
  await lifecycle.stop();
});
