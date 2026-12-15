import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelRfc64MetadataBootstrapRetry, scheduleRfc64MetadataBootstrapRetry } from '../src/rfc64-meta-bootstrap-retry.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';

const delays = [30_000, 60_000, 120_000, 240_000, 480_000];
afterEach(() => vi.useRealTimers());
function fixture() {
  vi.useFakeTimers();
  const owner = {}, workLifetime = new AgentWorkLifetime();
  const stop = { abort: () => workLifetime.close() };
  const options = { workLifetime, isLive: vi.fn(() => true),
    run: vi.fn(async (_signal: AbortSignal) => true), onError: vi.fn() };
  const start = () => scheduleRfc64MetadataBootstrapRetry(owner, 'cg', options);
  return { owner, stop, options, start };
}

describe('public metadata retry ownership', () => {
  it('drains physical retry work through the agent lifetime before retirement', async () => {
    const f = fixture();
    let release!: (retry: boolean) => void;
    f.options.run.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    f.start(); f.start();
    const lifetime = f.options.workLifetime;
    expect(lifetime.physicalRuns.size).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    f.stop.abort();
    let retired = false;
    const drained = lifetime.drain().then(() => { retired = true; });
    await Promise.resolve();
    expect(retired).toBe(false);
    expect(f.options.run.mock.calls[0][0].aborted).toBe(true);
    release(true); await drained;
    expect(lifetime.physicalRuns.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    lifetime.open(); f.options.run.mockResolvedValue(false); f.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.options.run).toHaveBeenCalledTimes(2);
    await lifetime.drain();
  });

  it('coalesces duplicate requests and stops after five backoff attempts', async () => {
    const f = fixture(); f.start(); f.start();
    for (let i = 0; i < delays.length; i++) {
      await vi.advanceTimersByTimeAsync(delays[i] - 1);
      expect(f.options.run).toHaveBeenCalledTimes(i);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.options.run).toHaveBeenCalledTimes(i + 1);
    }
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.options.run).toHaveBeenCalledTimes(5);
  });

  it.each(['stop', 'unsubscribe'] as const)('cancels both a wait and an active attempt on %s', async reason => {
    const waiting = fixture(); waiting.start();
    const cancel = (f: ReturnType<typeof fixture>) => reason === 'stop'
      ? f.stop.abort() : cancelRfc64MetadataBootstrapRetry(f.owner, 'cg');
    cancel(waiting); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000); expect(waiting.options.run).not.toHaveBeenCalled();
    const active = fixture();
    let release!: (retry: boolean) => void;
    let signal!: AbortSignal;
    active.options.run.mockImplementation(current => { signal = current; return new Promise(resolve => { release = resolve; }); });
    active.start(); await vi.advanceTimersByTimeAsync(30_000); cancel(active);
    expect(signal.aborted).toBe(true); release(true);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(active.options.run).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });

  it('stops when authority or subscription is no longer live', async () => {
    const f = fixture(); f.start(); f.options.isLive.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.options.run).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });

  it('stops after a confirmed definition and releases ownership for a later subscription', async () => {
    const f = fixture(); f.options.run.mockResolvedValue(false); f.start();
    await vi.advanceTimersByTimeAsync(30_000); expect(vi.getTimerCount()).toBe(0);
    f.start(); await vi.advanceTimersByTimeAsync(30_000);
    expect(f.options.run).toHaveBeenCalledTimes(2);
  });

  it('retries a failed attempt and does not let old cancellation remove its replacement', async () => {
    const f = fixture(); f.options.run.mockRejectedValueOnce(new Error('temporary read failure')); f.start();
    await vi.advanceTimersByTimeAsync(30_000); expect(f.options.onError).toHaveBeenCalledOnce();
    let release!: (retry: boolean) => void;
    f.options.run.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(60_000);
    cancelRfc64MetadataBootstrapRetry(f.owner, 'cg');
    f.options.run.mockResolvedValue(false); f.start(); release(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.options.run).toHaveBeenCalledTimes(3); expect(vi.getTimerCount()).toBe(0);
  });
});
