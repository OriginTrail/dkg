// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { blazegraphStall, recordBlazegraphTimeout } from '../src/adapters/blazegraph-stalls.js';
import { StoreOperationTimeoutError } from '../src/store-operation-timeout.js';
import { StorePriorityScheduler } from '../src/store-priority-scheduler.js';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';

it('reports one sustained multi-source incident, including behind decorators, and forgets a quiet one', () => {
  const store = {}, wrapper = { innerStore: store };
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (const time of [0, 60_000, 120_000]) recordBlazegraphTimeout(store, 'first', time);
    expect(blazegraphStall(wrapper, 120_000)).toBeUndefined();
    recordBlazegraphTimeout(store, 'second', 121_000);
    recordBlazegraphTimeout(store, 'third', 130_000);
    expect(log).toHaveBeenCalledOnce();
    expect(blazegraphStall(wrapper, 131_000)).toEqual({ since: 0, lastTimeoutAt: 130_000 });
    expect(blazegraphStall({}, 131_000)).toBeUndefined();
    expect(blazegraphStall(wrapper, 221_000)).toBeUndefined();
    recordBlazegraphTimeout(store, 'first', 222_000);
    expect(blazegraphStall(wrapper, 222_000)).toBeUndefined();
  } finally { log.mockRestore(); }
});

it('keeps the original error when real adapter reads time out', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const store = new BlazegraphStore('http://test.invalid', { timeout: 10 });
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return Response.json({ head: { vars: [] }, results: { bindings: [] } });
    }));
    for (const [time, source] of [[0, 'private-source-one'], [60_000, 'private-source-two'], [120_000, 'private-source-one']] as const) {
      vi.setSystemTime(start + time);
      const result = store.query('SELECT * WHERE { ?s <urn:private-predicate> ?o }', { source }).catch(error => error);
      await vi.advanceTimersByTimeAsync(25);
      expect(await result).toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
      if (time < 120_000) {
        expect(log).not.toHaveBeenCalled();
        expect(blazegraphStall(store)).toBeUndefined();
      }
    }
    expect(blazegraphStall(store)).toBeDefined();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-source|private-predicate/);
    expect(log).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); log.mockRestore(); }
});

it('does not count queued cancellations as another backend timeout source', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const scheduler = new StorePriorityScheduler({ maxConcurrent: 1, queueWaitTimeoutMs: 10_000 });
  const store = new BlazegraphStore('http://test.invalid', { timeout: 10, isolatedScheduler: scheduler });
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const blocker = scheduler.run('normal', 'block', () => hold);
  try {
    recordBlazegraphTimeout(store, 'only', start);
    vi.setSystemTime(start + 60_000);
    const caller = new AbortController();
    const cancelled = store.query('ASK { ?s ?p ?o }', { source: 'cancelled', signal: caller.signal });
    caller.abort(new Error('withdrawn'));
    await expect(cancelled).rejects.toThrow('withdrawn');
    const upstream = new AbortController();
    const queued = store.query('ASK { ?s ?p ?o }', { source: 'upstream', signal: upstream.signal });
    const reason = new StoreOperationTimeoutError({
      backend: 'blazegraph', operation: 'query', timeoutMs: 100, outcome: 'indeterminate',
    });
    upstream.abort(reason);
    await expect(queued).rejects.toMatchObject({
      code: reason.code, message: reason.message, timeoutMs: reason.timeoutMs, outcome: reason.outcome,
    });
    const expired = store.query('ASK { ?s ?p ?o }', { source: 'queued' }).catch(error => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(await expired).toMatchObject({ outcome: 'not_started' });
    release();
    await blocker;
    expect(fetch).not.toHaveBeenCalled();
    recordBlazegraphTimeout(store, 'only', start + 60_050);
    recordBlazegraphTimeout(store, 'only', start + 120_000);
    expect(log).not.toHaveBeenCalled();
    expect(blazegraphStall(store, start + 120_000)).toBeUndefined();
  } finally {
    release();
    await blocker;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    log.mockRestore();
  }
});
