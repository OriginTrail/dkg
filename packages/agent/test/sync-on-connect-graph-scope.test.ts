import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AuthorityAcceptedCatchupBatch,
  graphScopedSyncOnConnectPeerOutcome,
  syncOnConnectGraphScopeCovers,
  widenSyncOnConnectGraphScope,
} from '../src/sync/on-connect/graph-scope.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('sync-on-connect graph scope', () => {
  it('treats the whole scope as covering every request and no graph set as covering it', () => {
    expect(syncOnConnectGraphScopeCovers(null, null)).toBe(true);
    expect(syncOnConnectGraphScopeCovers(null, new Set(['cg-a']))).toBe(true);
    expect(syncOnConnectGraphScopeCovers(new Set(['cg-a']), null)).toBe(false);
    expect(syncOnConnectGraphScopeCovers(new Set(['cg-a', 'cg-b']), new Set(['cg-b']))).toBe(true);
    expect(syncOnConnectGraphScopeCovers(new Set(['cg-a']), new Set(['cg-a', 'cg-b']))).toBe(false);
    expect(syncOnConnectGraphScopeCovers(new Set(), new Set())).toBe(true);
  });

  it('widens to the union, to the whole scope, or keeps a covering scope as is', () => {
    const current = new Set(['cg-a']);
    expect(widenSyncOnConnectGraphScope(current, new Set(['cg-a']))).toBe(current);
    expect(widenSyncOnConnectGraphScope(null, new Set(['cg-a']))).toBeNull();
    expect(widenSyncOnConnectGraphScope(current, null)).toBeNull();
    const union = widenSyncOnConnectGraphScope(current, new Set(['cg-b']));
    expect(union).toEqual(new Set(['cg-a', 'cg-b']));
    expect(current).toEqual(new Set(['cg-a']));
  });

  it('keeps a graph-scoped pass from marking the peer fresh or recording peer progress', () => {
    expect(graphScopedSyncOnConnectPeerOutcome({
      reconcilerDisposition: 'clear',
      fresh: true,
      progress: true,
    })).toEqual({ reconcilerDisposition: 'clear', fresh: false, progress: false });
    expect(graphScopedSyncOnConnectPeerOutcome({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: true,
    })).toEqual({ reconcilerDisposition: 'retry', fresh: false, progress: false });
    expect(graphScopedSyncOnConnectPeerOutcome({
      reconcilerDisposition: 'defer',
      fresh: false,
      progress: true,
    })).toEqual({ reconcilerDisposition: 'defer', fresh: false, progress: false });
  });

  it('keeps the original quiet deadline for duplicate arrivals', async () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const batch = new AuthorityAcceptedCatchupBatch(3_000, ids => batches.push([...ids]));
    try {
      batch.add('a');
      await vi.advanceTimersByTimeAsync(2_000);
      batch.add('a');
      await vi.advanceTimersByTimeAsync(999);
      expect(batches).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(batches).toEqual([['a']]);
    } finally { vi.useRealTimers(); }
  });

  it('flushes accepted authority during continuous discovery and starts a fresh window', async () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const batch = new AuthorityAcceptedCatchupBatch(3_000, ids => batches.push([...ids]));
    setTimeout(() => batch.add('at-deadline'), 6_000);
    for (const id of ['a', 'b', 'c']) {
      batch.add(id);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(batches).toEqual([['a', 'b', 'c', 'at-deadline']]);
    await vi.advanceTimersByTimeAsync(500);
    batch.add('d');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(batches).toEqual([['a', 'b', 'c', 'at-deadline']]);
    await vi.advanceTimersByTimeAsync(499);
    expect(batches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(batches).toEqual([['a', 'b', 'c', 'at-deadline'], ['d']]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits longer from batch to batch while graphs keep being accepted, and starts over after a quiet minute', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const batches: number[] = [];
    const batch = new AuthorityAcceptedCatchupBatch(3_000, () => batches.push((Date.now() - startedAt) / 1_000));
    let graph = 0;
    const accept = async (count: number, everyMs: number) => {
      for (let i = 0; i < count; i += 1) {
        batch.add(`cg-${graph += 1}`);
        await vi.advanceTimersByTimeAsync(everyMs);
      }
    };
    // Two graphs a second for 280 s. A batch starts with the first graph after the one before it.
    await accept(560, 500);
    expect(batches).toHaveLength(7);
    const waits = batches.map((at, i) => Math.round(at - (batches[i - 1] ?? 0)));
    expect(waits.slice(0, 5)).toEqual([6, 12, 24, 48, 60]);
    expect(Math.max(...waits)).toBeLessThanOrEqual(61);

    // The quiet window still ends a batch as soon as no more graphs come.
    await vi.advanceTimersByTimeAsync(2_500);
    const before = batches.length;
    batch.add('single');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(batches).toHaveLength(before + 1);

    await vi.advanceTimersByTimeAsync(60_000);
    const again = (Date.now() - startedAt) / 1_000;
    await accept(14, 500);
    expect(batches.at(-1)).toBe(again + 6);
    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs one catch-up for the graphs added in one quiet window and starts a new batch after it', async () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const batch = new AuthorityAcceptedCatchupBatch(3_000, (contextGraphIds) => {
      batches.push([...contextGraphIds].sort());
    });

    batch.add('cg-b');
    await vi.advanceTimersByTimeAsync(2_000);
    // A second graph restarts the window.
    batch.add('cg-a');
    batch.add('cg-b');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(batches).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batches).toEqual([['cg-a', 'cg-b']]);

    batch.add('cg-c');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(batches).toEqual([['cg-a', 'cg-b'], ['cg-c']]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(batches).toHaveLength(2);
  });
});
