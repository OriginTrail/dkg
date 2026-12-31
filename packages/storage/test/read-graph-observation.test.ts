import { describe, expect, it, vi } from 'vitest';
import { ReadGraphLocks } from '../src/read-graph/runtime.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Inspect retained bookkeeping without adding a public diagnostics API just for tests.
function retained(locks: ReadGraphLocks) {
  return (locks as unknown as { queues: Map<string, { observers: number }> }).queues;
}

describe('scoped read-graph observations', () => {
  it('keeps observe callbacks zero-argument even with a default parameter', async () => {
    const locks = new ReadGraphLocks();
    const read = async (options = { useSnapshot: true }) => options.useSnapshot;
    await expect(locks.observe('a', read)).resolves.toEqual({ overlapped: false, value: true });
  });

  it('keeps probes during a view sample but invalidates them as soon as a writer queues behind it', async () => {
    const locks = new ReadGraphLocks();
    const entered = deferred(), release = deferred();
    const sample = locks.withReadOnlyLock('a', async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const mutate = vi.fn(async () => undefined);
    let write: Promise<void> | undefined;
    try {
      await locks.observeScope('a', async scope => {
        const probe = await scope.attempt(async () => 'ready');
        expect(probe).toMatchObject({ value: 'ready', revision: 0 });
        expect(await scope.attempt(async () => {
          write = locks.withLocks(['a'], mutate);
        })).toEqual({ overlapped: true });
        expect(mutate).not.toHaveBeenCalled();
        if (!probe.overlapped) expect(await probe.underLock(async () => 1)).toBeUndefined();
      });
    } finally {
      release.resolve();
      await sample;
      await write;
    }
    expect(mutate).toHaveBeenCalledOnce();
    expect(retained(locks).size).toBe(0);
  });

  it('rejects a read cancelled before its result is returned', async () => {
    const locks = new ReadGraphLocks();
    const controller = new AbortController();
    const reason = new Error('cancelled during read');
    await locks.observeScope('a', async (scope) => {
      await expect(scope.attempt(async () => {
        controller.abort(reason);
        return 1;
      }, controller.signal)).rejects.toBe(reason);
    });
    expect(retained(locks).size).toBe(0);
  });

  it.each([false, true])('rejects cancellation before commit (lock requested %s)', async (requested) => {
    const locks = new ReadGraphLocks();
    const controller = new AbortController();
    const reason = new Error('cancelled before commit');
    const commit = vi.fn(async () => 1);
    await locks.observeScope('a', async (scope) => {
      const result = await scope.attempt(async () => 1, controller.signal);
      if (result.overlapped) throw new Error('unexpected overlap');
      if (!requested) controller.abort(reason);
      const pending = result.underLock(commit);
      if (requested) controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    });
    expect(commit).not.toHaveBeenCalled();
    expect(retained(locks).size).toBe(0);
  });

  it('returns uncontended work and ignores locks for another graph', async () => {
    const locks = new ReadGraphLocks();
    await expect(locks.observe('a', async () => {
      await locks.withLocks(['b'], async () => undefined);
      return 42;
    })).resolves.toEqual({ overlapped: false, value: 42 });
    expect(retained(locks).size).toBe(0);
  });

  it('rejects a result even when the overlapping lock finishes before the observation', async () => {
    const locks = new ReadGraphLocks();
    await expect(locks.observe('a', async () => {
      await locks.withLocks(['a'], async () => undefined);
      expect(locks.isLocked('a')).toBe(false);
      return 'stale';
    })).resolves.toEqual({ overlapped: true });
    expect(retained(locks).size).toBe(0);
    await expect(locks.observe('a', async () => 'fresh')).resolves.toEqual({ overlapped: false, value: 'fresh' });
  });

  it('skips work while a holder or its queued successor remains', async () => {
    const locks = new ReadGraphLocks();
    const first = deferred(), second = deferred(), entered = deferred();
    const holder = locks.withLocks(['a'], () => first.promise);
    const queued = locks.withLocks(['a'], async () => { entered.resolve(); await second.promise; });
    const work = vi.fn(async () => 'must not run');
    try {
      await expect(locks.observe('a', work)).resolves.toEqual({ overlapped: true });
      first.resolve(); await entered.promise;
      await expect(locks.observe('a', work)).resolves.toEqual({ overlapped: true });
      expect(work).not.toHaveBeenCalled();
      expect(retained(locks).get('a')?.observers).toBe(0);
    } finally { first.resolve(); second.resolve(); await Promise.all([holder, queued]); }
  });

  it('waits for the held and queued writes without taking another lock', async () => {
    const locks = new ReadGraphLocks();
    const first = deferred(), second = deferred(), entered = deferred();
    await locks.observeScope('a', async (scope) => {
      const held = locks.withLocks(['a'], () => first.promise);
      const queued = locks.withLocks(['a'], async () => { entered.resolve(); await second.promise; });
      const work = vi.fn(async () => 'done');
      const read = scope.attempt(work);
      try {
        first.resolve();
        await entered.promise;
        expect(work).not.toHaveBeenCalled();
        second.resolve();
        await expect(read).resolves.toMatchObject({ overlapped: false, value: 'done', revision: 2 });
      } finally { first.resolve(); second.resolve(); await Promise.all([held, queued]); }
    });
  });

  it('reports overlap instead of following a later writer indefinitely', async () => {
    const locks = new ReadGraphLocks();
    const first = deferred(), second = deferred(), entered = deferred();
    const held = locks.withLocks(['a'], () => first.promise);
    const work = vi.fn(async () => 'unexpected');
    const read = locks.observeScope('a', (scope) => scope.attempt(work));
    const queued = locks.withLocks(['a'], async () => { entered.resolve(); await second.promise; });
    try {
      first.resolve();
      await entered.promise;
      await expect(read).resolves.toEqual({ overlapped: true });
      expect(work).not.toHaveBeenCalled();
    } finally {
      first.resolve(); second.resolve();
      await Promise.allSettled([held, queued, read]);
    }
    await expect(locks.observe('a', async () => 'fresh')).resolves.toEqual({ overlapped: false, value: 'fresh' });
  });

  it('discards a stale commit without waiting behind a writer', async () => {
    const locks = new ReadGraphLocks();
    const entered = deferred(), release = deferred();
    const commit = vi.fn(async () => 'unexpected');
    await locks.observeScope('a', async (scope) => {
      const read = await scope.attempt(async () => 'mismatch');
      if (read.overlapped) throw new Error('expected an idle graph');
      const writer = locks.withLocks(['a'], async () => { entered.resolve(); await release.promise; });
      try {
        await entered.promise;
        const nextTurn = new Promise<string>((resolve) => setImmediate(() => resolve('blocked')));
        expect(await Promise.race([read.underLock(commit), nextTurn])).toBeUndefined();
        expect(locks.isLocked('a')).toBe(true);
      } finally {
        release.resolve();
        await writer;
      }
    });
    expect(commit).not.toHaveBeenCalled();
    expect(retained(locks).size).toBe(0);
  });

  it('retires each scope independently and never commits from a closed scope', async () => {
    const locks = new ReadGraphLocks();
    const commit = vi.fn(async () => 'unexpected');
    await locks.observeScope('a', async (outer) => {
      const inner = await locks.observeScope('a', (scope) => scope.attempt(async () => 'read'));
      if (inner.overlapped) throw new Error('expected an idle graph');
      await expect(inner.underLock(commit)).resolves.toBeUndefined();
      expect(commit).not.toHaveBeenCalled();
      await expect(outer.attempt(async () => true)).resolves.toMatchObject({ revision: 0, value: true });
    });
    expect(retained(locks).size).toBe(0);
  });

  it('invalidates every concurrent observer without retiring another observer early', async () => {
    const locks = new ReadGraphLocks();
    const first = deferred(), second = deferred();
    const a = locks.observe('a', async () => { await first.promise; return 1; });
    const b = locks.observe('a', async () => { await second.promise; return 2; });
    try {
      expect(retained(locks).get('a')?.observers).toBe(2);
      await locks.withLocks(['a'], async () => undefined);
      first.resolve();
      await expect(a).resolves.toEqual({ overlapped: true });
      expect(retained(locks).get('a')?.observers).toBe(1);
      second.resolve();
      await expect(b).resolves.toEqual({ overlapped: true });
      expect(retained(locks).size).toBe(0);
    } finally { first.resolve(); second.resolve(); await Promise.all([a, b]); }
  });

  it('drops bookkeeping on synchronous and asynchronous failures, preserving the original error', async () => {
    const locks = new ReadGraphLocks();
    const failure = new Error('read failed');
    for (const work of [() => { throw failure; }, async () => { await Promise.resolve(); throw failure; }]) {
      await expect(locks.observe('a', work)).rejects.toBe(failure);
      expect(retained(locks).size).toBe(0);
    }
    await expect(locks.observe('a', async () => 'retry')).resolves.toEqual({ overlapped: false, value: 'retry' });
  });

  it('retains no history for many completed graph observations or lock requests', async () => {
    const locks = new ReadGraphLocks();
    for (let i = 0; i < 1_000; i++) {
      await locks.withLocks([String(i)], async () => undefined);
      await locks.observe(String(i), async () => i);
    }
    expect(retained(locks).size).toBe(0);
  });
});
