// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createResponderSyncRowListMemo } from '../src/sync/responder/graph-plan.js';
import { createSyncResponderSnapshotBudget } from '../src/sync/responder/snapshot-budget.js';
import { DKG_NS } from './_helpers/sync-responder.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('sync responder snapshot sessions', () => {
  it('reloads a new session after an older snapshot load is already in flight', async () => {
    const memo = createResponderSyncRowListMemo(10_000);
    const oldLoad = Promise.withResolvers<readonly {
      s: string;
      p: string;
      o: string;
      g: string;
    }[]>();
    let freshLoads = 0;

    const oldSession = memo.get('durable-meta:peer:cg', () => oldLoad.promise, {
      refresh: true,
      refreshGeneration: 'session-before-approval',
    });
    const freshSession = memo.get('durable-meta:peer:cg', async () => {
      freshLoads++;
      return [{
        s: 'urn:memo:fresh',
        p: `${DKG_NS}label`,
        o: '"fresh-after-approval"',
        g: 'urn:memo:graph',
      }];
    }, {
      refresh: true,
      refreshGeneration: 'session-after-approval',
    });

    // The new session must wait for the old store read rather than coalescing
    // onto it, and must perform its own read afterwards.
    await Promise.resolve();
    expect(freshLoads).toBe(0);
    oldLoad.resolve([{
      s: 'urn:memo:stale',
      p: `${DKG_NS}label`,
      o: '"stale-before-approval"',
      g: 'urn:memo:graph',
    }]);

    await expect(oldSession).resolves.toMatchObject([
      { o: '"stale-before-approval"' },
    ]);
    await expect(freshSession).resolves.toMatchObject([
      { o: '"fresh-after-approval"' },
    ]);
    expect(freshLoads).toBe(1);

    await expect(memo.get(
      'durable-meta:peer:cg',
      async () => { throw new Error('cached snapshot should be reused'); },
    )).resolves.toMatchObject([{ o: '"fresh-after-approval"' }]);
  });

  it('does not reuse an older generation when a refresh load fails', async () => {
    const memo = createResponderSyncRowListMemo(10_000);
    const stale = [{
      s: 'urn:memo:stale',
      p: `${DKG_NS}label`,
      o: '"stale-before-approval"',
      g: 'urn:memo:graph',
    }];
    const fresh = [{
      s: 'urn:memo:fresh',
      p: `${DKG_NS}label`,
      o: '"fresh-after-retry"',
      g: 'urn:memo:graph',
    }];

    await expect(memo.get('durable-meta:peer:cg', async () => stale, {
      refresh: true,
      refreshGeneration: 'session-before-approval',
    })).resolves.toBe(stale);
    await expect(memo.get('durable-meta:peer:cg', async () => {
      throw new Error('transient store failure');
    }, {
      refresh: true,
      refreshGeneration: 'session-after-approval',
    })).rejects.toThrow('transient store failure');

    // prepareResponderSession already installed this token, so the transport
    // retry arrives with refresh=false. It must miss the stale generation.
    await expect(memo.get('durable-meta:peer:cg', async () => fresh, {
      refreshGeneration: 'session-after-approval',
    })).resolves.toBe(fresh);
  });

  it('does not reuse an older generation when the refresh waiter aborts', async () => {
    const memo = createResponderSyncRowListMemo(10_000);
    const oldLoad = Promise.withResolvers<readonly {
      s: string;
      p: string;
      o: string;
      g: string;
    }[]>();
    const controller = new AbortController();
    let retryLoads = 0;

    const oldSession = memo.get('durable-meta:peer:cg', () => oldLoad.promise, {
      refresh: true,
      refreshGeneration: 'session-before-approval',
    });
    const abortedRefresh = memo.get('durable-meta:peer:cg', async () => {
      throw new Error('aborted refresh must not start its store load');
    }, {
      refresh: true,
      refreshGeneration: 'session-after-approval',
      signal: controller.signal,
    });
    controller.abort(new Error('request timed out'));
    await expect(abortedRefresh).rejects.toThrow('request timed out');
    // Retry while the old generation is STILL loading. Because the token was
    // already installed, this arrives with refresh=false; generation mismatch
    // must nevertheless wait for and supersede the old in-flight snapshot.
    const retry = memo.get('durable-meta:peer:cg', async () => {
      retryLoads += 1;
      return [{
      s: 'urn:memo:fresh',
      p: `${DKG_NS}label`,
      o: '"fresh-after-retry"',
      g: 'urn:memo:graph',
      }];
    }, {
      refreshGeneration: 'session-after-approval',
    });
    await Promise.resolve();
    expect(retryLoads).toBe(0);

    oldLoad.resolve([{
      s: 'urn:memo:stale',
      p: `${DKG_NS}label`,
      o: '"stale-before-approval"',
      g: 'urn:memo:graph',
    }]);
    await expect(oldSession).resolves.toHaveLength(1);
    await expect(retry).resolves.toMatchObject([{ o: '"fresh-after-retry"' }]);
    expect(retryLoads).toBe(1);
  });

  it('keeps active durable row snapshots alive while pages are still being read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const memo = createResponderSyncRowListMemo(10);
    let loads = 0;
    const loadRows = async () => {
      loads++;
      return [{
        s: 'urn:memo:row',
        p: `${DKG_NS}label`,
        o: `"snapshot-${loads}"`,
        g: 'urn:memo:graph',
      }];
    };

    await expect(memo.get('durable', loadRows)).resolves.toMatchObject([
      { o: '"snapshot-1"' },
    ]);

    vi.setSystemTime(9);
    await expect(memo.get('durable', loadRows)).resolves.toMatchObject([
      { o: '"snapshot-1"' },
    ]);

    vi.setSystemTime(18);
    await expect(memo.get('durable', loadRows)).resolves.toMatchObject([
      { o: '"snapshot-1"' },
    ]);
    expect(loads).toBe(1);
  });

  it('does not rebuild an expired durable row snapshot for the same session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const memo = createResponderSyncRowListMemo(10);
    let loads = 0;
    const loadRows = async () => {
      loads++;
      return [{
        s: 'urn:memo:row',
        p: `${DKG_NS}label`,
        o: `"snapshot-${loads}"`,
        g: 'urn:memo:graph',
      }];
    };

    await expect(memo.get('durable', loadRows)).resolves.toHaveLength(1);

    vi.setSystemTime(11);
    await expect(memo.get('durable', loadRows)).rejects.toThrow(
      'Durable data sync session snapshot expired before page completion',
    );
    expect(loads).toBe(1);
  });

  it('retains the current expiry marker when a different generation asks for a later page', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const memo = createResponderSyncRowListMemo(10);
    const load = vi.fn(async () => [{ s: 'urn:s', p: 'urn:p', o: '"v"', g: 'urn:g' }]);
    await memo.get('key', load, { refreshGeneration: 'current' });
    vi.setSystemTime(11);
    await expect(memo.get('key', load, { requireExisting: true, refreshGeneration: 'old' })).resolves.toBeNull();
    await expect(memo.get('key', load, { requireExisting: true, refreshGeneration: 'current' }))
      .rejects.toThrow('snapshot expired before page completion');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('rebuilds an expired snapshot when the same session safely retries offset zero', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const memo = createResponderSyncRowListMemo(10);
    let loads = 0;
    const loadRows = async () => [{
      s: 'urn:memo:row',
      p: `${DKG_NS}label`,
      o: `"snapshot-${++loads}"`,
      g: 'urn:memo:graph',
    }];

    await expect(memo.get('durable', loadRows, {
      refreshGeneration: 'same-session',
    })).resolves.toMatchObject([{ o: '"snapshot-1"' }]);

    vi.setSystemTime(11);
    await expect(memo.get('durable', loadRows, {
      refreshGeneration: 'same-session',
      refreshExpired: true,
    })).resolves.toMatchObject([{ o: '"snapshot-2"' }]);
    expect(loads).toBe(2);
  });

  it('coalesces concurrent durable row snapshot refreshes', async () => {
    const memo = createResponderSyncRowListMemo();
    const snapshot = Promise.withResolvers<readonly {
      s: string;
      p: string;
      o: string;
      g: string;
    }[]>();
    let loads = 0;
    const loadRows = () => {
      loads++;
      return snapshot.promise;
    };

    const first = memo.get('durable', loadRows, { refresh: true });
    const second = memo.get('durable', loadRows, { refresh: true });
    snapshot.resolve([{
      s: 'urn:memo:row',
      p: `${DKG_NS}label`,
      o: '"snapshot"',
      g: 'urn:memo:graph',
    }]);

    await expect(first).resolves.toHaveLength(1);
    await expect(second).resolves.toHaveLength(1);
    expect(loads).toBe(1);
  });

  it('a stale continuation cannot evict the replacement generation while it is loading or retained', async () => {
    const memo = createResponderSyncRowListMemo(10_000);
    const rows = [{ s: 'urn:new', p: 'urn:p', o: '"v"', g: 'urn:g' }];
    const load = Promise.withResolvers<typeof rows>();
    const unused = vi.fn(async () => []);
    const stale = { requireExisting: true, refreshGeneration: 'old' };
    const current = { requireExisting: true, refreshGeneration: 'current' };
    const owner = memo.get('key', () => load.promise, { refreshGeneration: 'current', refresh: true });
    const during = memo.get('key', unused, stale);
    // Give a synchronous cache miss one event-loop turn to settle, while the
    // replacement loader is still blocked.
    const beforeRelease = await Promise.race([
      during, new Promise<'blocked'>(resolve => setImmediate(() => resolve('blocked'))),
    ]);
    load.resolve(rows);
    expect(beforeRelease).toBeNull();
    await expect(owner).resolves.toBe(rows);
    await expect(during).resolves.toBeNull();
    await expect(memo.get('key', unused, current)).resolves.toBe(rows);
    await expect(memo.get('key', unused, stale)).resolves.toBeNull();
    await expect(memo.get('key', unused, current)).resolves.toBe(rows);
    expect(unused).not.toHaveBeenCalled();
  });

  it('a stale continuation cannot erase the replacement generation’s paging marker', async () => {
    const budget = createSyncResponderSnapshotBudget({
      maxRows: 10, maxBytesEstimate: 100000, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 100000,
    });
    const memo = createResponderSyncRowListMemo(10_000, 10, { phase: 'durable_data', budget });
    const row = { s: 'urn:new', p: 'urn:p', o: '"v"', g: 'urn:g' };
    const load = vi.fn(async () => [row, row]);
    await expect(memo.get('key', load, { refreshGeneration: 'current' })).rejects.toMatchObject({ reason: 'snapshot_rows' });
    await expect(memo.get('key', load, { requireExisting: true, refreshGeneration: 'old' })).resolves.toBeNull();
    await expect(memo.get('key', load, { requireExisting: true, refreshGeneration: 'current' }))
      .rejects.toMatchObject({ reason: 'snapshot_rows' });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not resume a superseded snapshot after a refresh exceeds the budget', async () => {
    const budget = createSyncResponderSnapshotBudget({
      maxRows: 4,
      maxBytesEstimate: Number.MAX_SAFE_INTEGER,
      maxSnapshotRows: 2,
      maxSnapshotBytesEstimate: Number.MAX_SAFE_INTEGER,
    });
    const memo = createResponderSyncRowListMemo(10_000, 10, {
      phase: 'durable_data',
      budget,
    });
    const rows = (count: number, label: string) => Array.from({ length: count }, (_, index) => ({
      s: `urn:${label}:${index}`,
      p: `${DKG_NS}label`,
      o: `"${label}-${index}"`,
      g: `urn:${label}:graph`,
    }));
    const original = rows(2, 'original');

    await expect(memo.get('refresh', async () => original)).resolves.toBe(original);
    // The superseding session's page 0 materializes an over-cap snapshot: rejected.
    await expect(
      memo.get('refresh', async () => rows(3, 'oversized'), { refresh: true }),
    ).rejects.toMatchObject({ reason: 'snapshot_rows' });
    // A later page of the SAME (superseding) session must NOT resume the stale
    // 2-row snapshot; it takes the same rejection so the responder falls back
    // consistently for every page instead of mixing two snapshots in one session.
    await expect(
      memo.get('refresh', async () => [], { requireExisting: true }),
    ).rejects.toMatchObject({ reason: 'snapshot_rows' });
    // The superseded snapshot is released from the budget, not retained until TTL.
    expect(budget.stats()).toMatchObject({ snapshots: 0, rows: 0 });
  });

  it('does not resume a superseded snapshot after a refresh hits the global budget', async () => {
    const budget = createSyncResponderSnapshotBudget({
      maxRows: 4,
      maxBytesEstimate: Number.MAX_SAFE_INTEGER,
      maxSnapshotRows: 4, // per-snapshot allows the grown snapshot; the GLOBAL cap does not
      maxSnapshotBytesEstimate: Number.MAX_SAFE_INTEGER,
    });
    const memo = createResponderSyncRowListMemo(10_000, 10, { phase: 'durable_data', budget });
    const other = createResponderSyncRowListMemo(10_000, 10, { phase: 'durable_meta', budget });
    const rows = (count: number, label: string) => Array.from({ length: count }, (_, index) => ({
      s: `urn:${label}:${index}`,
      p: `${DKG_NS}label`,
      o: `"${label}-${index}"`,
      g: `urn:${label}:graph`,
    }));

    // A pinned 2-row snapshot on another memo holds half the global budget.
    await expect(other.get('other', async () => rows(2, 'other'))).resolves.toHaveLength(2);
    // 'key' caches 1 row (global now 3/4, both pinned/active).
    const original = rows(1, 'original');
    await expect(memo.get('key', async () => original)).resolves.toBe(original);

    // Refreshing 'key' to 3 rows needs 2+3 > 4 and cannot evict the pinned peer:
    // a GLOBAL (not per-snapshot) rejection.
    await expect(
      memo.get('key', async () => rows(3, 'grown'), { refresh: true }),
    ).rejects.toMatchObject({ reason: 'global_rows' });

    // A same-token retry (refresh=false) must NOT resume the stale 1-row snapshot;
    // it was dropped, so requireExisting sees no snapshot (and offset 0 re-loads).
    await expect(
      memo.get('key', async () => [], { requireExisting: true }),
    ).resolves.toBeNull();
    // Dropping the superseded snapshot also eases the global pressure.
    expect(budget.stats()).toMatchObject({ rows: 2 });
  });

  it('allows a continuation without a generation to read an existing snapshot', async () => {
    const memo = createResponderSyncRowListMemo(10_000);
    const rows = [{ s: 'urn:s', p: 'urn:p', o: '"v"', g: 'urn:g' }];
    const load = vi.fn(async () => rows);
    await memo.get('key', load, { refreshGeneration: 'owner' });
    await expect(memo.get('key', load, { requireExisting: true })).resolves.toBe(rows);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
