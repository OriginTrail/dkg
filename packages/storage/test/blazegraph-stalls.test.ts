// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { blazegraphStall, recordBlazegraphTimeout } from '../src/adapters/blazegraph-stalls.js';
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
    for (const [time, source] of [[0, 'one'], [60_000, 'two'], [120_000, 'one']] as const) {
      vi.setSystemTime(start + time);
      const result = store.query('SELECT * WHERE { ?s ?p ?o }', { source }).catch(error => error);
      await vi.advanceTimersByTimeAsync(25);
      expect(await result).toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
    }
    expect(blazegraphStall(store)).toBeDefined();
    expect(log).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); log.mockRestore(); }
});
