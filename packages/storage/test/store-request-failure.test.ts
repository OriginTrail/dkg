import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelBlazegraphUpdate } from '../src/adapters/blazegraph-update-cancel.js';
import { StorePriorityScheduler } from '../src/store-priority-scheduler.js';
import { noteStoreRequestFailure, storeRequestFailureOf } from '../src/store-request-failure.js';

describe('what the store layer notes about a request that failed', () => {
  it('keeps each part noted first, and notes nothing beside a value that is no object', () => {
    const error = new Error('timed out');
    noteStoreRequestFailure(error, { ranMs: 30_000, queryId: 'q' });
    noteStoreRequestFailure(error, { storeOperation: 'update', queuedMs: 3, ranMs: 30_005 });
    expect(storeRequestFailureOf(error)).toEqual({ storeOperation: 'update', queuedMs: 3, ranMs: 30_000, queryId: 'q' });
    noteStoreRequestFailure('down', { ranMs: 1 });
    expect(storeRequestFailureOf('down')).toBeUndefined();
    expect(storeRequestFailureOf(null)).toBeUndefined();
    expect(storeRequestFailureOf(new Error('other'))).toBeUndefined();
  });
});

describe('the store scheduler notes how long a request that failed waited and ran', () => {
  /** A one-slot scheduler on a clock the test moves, its slot taken until `release`. */
  function taken(options: { queueWaitTimeoutMs?: number } = {}) {
    const clock = { now: 1_000 };
    const scheduler = new StorePriorityScheduler({
      maxConcurrent: 1, ackReservedSlots: 0, healthReservedSlots: 0, backgroundReservedSlots: 0, queueWaitTimeoutMs: 10_000, ...options,
      now: () => clock.now,
    });
    let release!: () => void;
    const blocker = scheduler.run('normal', 'test.blocker', () => new Promise<void>((resolve) => { release = resolve; }));
    return { clock, scheduler, release: async () => { release(); await blocker; } };
  }

  it('for a request that ran and failed', async () => {
    const { clock, scheduler, release } = taken();
    const error = new Error('store down');
    const failing = scheduler.run('normal', 'test.failing', async () => {
      clock.now += 250;
      throw error;
    }, undefined, { storeOperation: 'update' });
    clock.now += 40;
    await release();
    await expect(failing).rejects.toBe(error);
    expect(storeRequestFailureOf(error)).toEqual({ storeOperation: 'update', queuedMs: 40, ranMs: 250 });
  });

  it('replaces a completed request on a reused error and preserves the new adapter timing', async () => {
    const { clock, scheduler, release } = taken();
    const error = new Error('store down');
    const first = scheduler.run('normal', 'test.first', async () => {
      noteStoreRequestFailure(error, { ranMs: 12, queryId: 'q-1', cancel: { outcome: 'unanswered', ms: 4 } });
      clock.now += 16;
      throw error;
    }, undefined, { storeOperation: 'update' });
    clock.now += 20;
    await release();
    await expect(first).rejects.toBe(error);
    const original = storeRequestFailureOf(error);
    expect(original).toMatchObject({ queuedMs: 20, ranMs: 12, queryId: 'q-1' });

    await expect(scheduler.run('normal', 'test.second', async () => {
      clock.now += 8;
      throw error;
    }, undefined, { storeOperation: 'query' })).rejects.toBe(error);
    expect(storeRequestFailureOf(error)).toEqual({ storeOperation: 'query', queuedMs: 0, ranMs: 8 });

    await expect(scheduler.run('normal', 'test.third', async () => {
      noteStoreRequestFailure(error, { ranMs: 3, queryId: 'q-2' });
      clock.now += 5;
      throw error;
    }, undefined, { storeOperation: 'update' })).rejects.toBe(error);
    expect(storeRequestFailureOf(error)).toEqual({ storeOperation: 'update', queuedMs: 0, ranMs: 3, queryId: 'q-2' });
    expect(original?.queryId).toBe('q-1');
  });

  it('for a request its caller gave up on before it ran', async () => {
    const { clock, scheduler, release } = taken();
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const waiting = scheduler.run('normal', 'test.waiting', async () => undefined, controller.signal);
    clock.now += 15;
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(storeRequestFailureOf(reason)).toEqual({ queuedMs: 15 });
    const next = new AbortController();
    const second = scheduler.run('normal', 'test.second', async () => undefined, next.signal);
    clock.now += 3;
    next.abort(reason);
    await expect(second).rejects.toBe(reason);
    expect(storeRequestFailureOf(reason)).toEqual({ queuedMs: 3 });
    await release();
  });

  it('for a request whose wait in the queue ran out', async () => {
    const { clock, scheduler, release } = taken({ queueWaitTimeoutMs: 20 });
    const waiting = scheduler.run('normal', 'test.waiting', async () => undefined, undefined, { storeOperation: 'replaceGraph' });
    clock.now += 20;
    const error = await waiting.catch((failed: unknown) => failed);
    expect(error).toMatchObject({ reason: 'queue_wait_timeout' });
    expect(storeRequestFailureOf(error)).toEqual({ storeOperation: 'replaceGraph', queuedMs: 20 });
    await release();
  });
});

describe('the cancel of a Blazegraph update says how it went', () => {
  const url = 'http://blaze.test/sparql';
  afterEach(() => { vi.unstubAllGlobals(); });

  it('with the answer Blazegraph gave, of which it reads no more', async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; throw new Error('body gone'); } });
    const fetch = vi.fn(async () => new Response(body, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    expect(await cancelBlazegraphUpdate(url, 'q-1')).toEqual({ outcome: 'answered', status: 200, ms: expect.any(Number) });
    expect(cancelled).toBe(true);
    expect(fetch.mock.calls[0]).toEqual([`${url}?cancelQuery&queryId=q-1`, expect.objectContaining({ method: 'POST' })]);
  });

  it('when Blazegraph did not answer within its bound', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }));
    expect(await cancelBlazegraphUpdate(url, 'q-2')).toEqual({ outcome: 'unanswered', ms: expect.any(Number) });
  });

  it('when it failed without an answer, and why', async () => {
    const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(refused).mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce('down'));
    expect(await cancelBlazegraphUpdate(url, 'q-3')).toEqual({ outcome: 'failed', reason: 'fetch failed (ECONNREFUSED)', ms: expect.any(Number) });
    expect(await cancelBlazegraphUpdate(url, 'q-4')).toMatchObject({ outcome: 'failed', reason: 'socket hang up' });
    expect(await cancelBlazegraphUpdate(url, 'q-5')).toMatchObject({ outcome: 'failed', reason: 'down' });
  });
});
