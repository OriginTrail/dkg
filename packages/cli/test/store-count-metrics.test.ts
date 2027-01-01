import { describe, expect, it, vi } from 'vitest';
import {
  MetricsCollector,
  type MetricSnapshotRow,
  type MetricsSource,
} from '@origintrail-official/dkg-node-ui';
import { createStoreCountMetrics, storeCountMetricsForBackend } from '../src/daemon/metrics-queries.js';

it.each(['blazegraph', 'sparql-http'])('omits unavailable counts without probing %s', async backend => {
  const query = vi.fn();
  const metrics = storeCountMetricsForBackend(backend, { query });
  const { collector, persisted } = collectorFixture(metrics, () => 42_000);
  const unavailable = { total_triples: null, total_kcs: null, total_kas: null,
    confirmed_kcs: null, tentative_kcs: null, contextGraph_count: 2 };
  expect(await collector.collectAndStore()).toMatchObject(unavailable);
  expect(persisted).toHaveLength(1);
  expect(persisted[0]).toMatchObject(unavailable);
  expect(query).not.toHaveBeenCalled();
});

it.each([undefined, 'oxigraph-worker'])('keeps the exact local snapshot on %s', async backend => {
  const agent = {
    count: '7',
    async query() { return countRow(this.count); },
  };
  const query = vi.spyOn(agent, 'query');
  expect(await storeCountMetricsForBackend(backend, agent).getStoreCountSnapshot()).toMatchObject({ totalTriples: 7 });
  expect(query).toHaveBeenCalledOnce();
  expect(query.mock.contexts[0]).toBe(agent);
});

const COLLECTOR_CACHE_TTL_MS = 30_000;
const countRow = (value: string) => ({ bindings: [{
  totalTriples: value,
  totalKCs: '3',
  totalKAs: '4',
  confirmedKCs: '1',
  tentativeKCs: '2',
}] });
const askRow = (value: boolean) => ({ bindings: [{ result: String(value) }] });

function collectorFixture(counts: Pick<MetricsSource, 'getStoreCountSnapshot'>, now: () => number) {
  const source: MetricsSource = {
    getPeerCount: () => 0,
    getDirectPeerCount: () => 0,
    getRelayedPeerCount: () => 0,
    getMeshPeerCount: () => 0,
    getContextGraphCount: async () => 2,
    getStoreCountSnapshot: counts.getStoreCountSnapshot,
    getStoreBytes: async () => null,
    getRpcLatencyMs: async () => 0,
    isRpcHealthy: async () => true,
  };
  const persisted: MetricSnapshotRow[] = [];
  const db = {
    insertSnapshot(snapshot: MetricSnapshotRow) { persisted.push(snapshot); },
  } as unknown as ConstructorParameters<typeof MetricsCollector>[0];
  return {
    collector: new MetricsCollector(db, source, undefined, () => true, { cacheClock: now }),
    persisted,
  };
}

describe('createStoreCountMetrics snapshot lifecycle', () => {
  it('reconciles once, validates retained counts, and awaits an expired replacement', async () => {
    let now = 1_000;
    let value = 5;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let reconciliations = 0;
    const query = vi.fn(async (sparql: string) => {
      if (sparql === 'ASK {}') return askRow(true);
      reconciliations += 1;
      if (reconciliations === 2) await refreshGate;
      return countRow(String(value));
    });
    const metrics = createStoreCountMetrics(query, {
      now: () => now,
      reconcileIntervalMs: 100,
    });

    expect(await metrics.getStoreCountSnapshot()).toEqual({
      totalTriples: 5, totalKCs: 3, totalKAs: 4, confirmedKCs: 1, tentativeKCs: 2,
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect((await metrics.getStoreCountSnapshot()).totalTriples).toBe(5);
    expect(query.mock.calls[1]?.[0]).toBe('ASK {}');

    now += 100;
    value = 6;
    const refresh = metrics.getStoreCountSnapshot();
    await vi.waitFor(() => expect(reconciliations).toBe(2));
    expect(query).toHaveBeenCalledTimes(3); // Exact refresh needs no additional ASK.
    let settled = false;
    void refresh.finally(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseRefresh();
    expect((await refresh).totalTriples).toBe(6);
  });

  it.each([
    ['a denied health check', 'health probe was denied', async () => askRow(false)],
    // An unscoped read whose graphs cannot be checked fails instead of coming back empty.
    ['a health check that cannot be authorized right now', 'temporarily unavailable', async () => {
      throw Object.assign(new Error('Read authority is temporarily unavailable'), {
        code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
      });
    }],
  ])('invalidates retained counts after %s and retries without local backoff', async (_label, reason, refuse) => {
    let authorized = true;
    let value = 5;
    let reconciliations = 0;
    const query = vi.fn(async (sparql: string) => {
      if (sparql === 'ASK {}') return authorized ? askRow(true) : refuse();
      reconciliations += 1;
      return countRow(String(value));
    });
    const metrics = createStoreCountMetrics(query);

    expect((await metrics.getStoreCountSnapshot()).totalTriples).toBe(5);
    authorized = false;
    await expect(metrics.getStoreCountSnapshot()).rejects.toThrow(reason);
    authorized = true;
    value = 6;
    expect((await metrics.getStoreCountSnapshot()).totalTriples).toBe(6);
    expect(reconciliations).toBe(2);
  });

  it('leaves short-window caching, coalescing, and failure backoff to the collector', async () => {
    let now = 1_000;
    let value = 5;
    let authorized = true;
    let reconciliations = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const query = vi.fn(async (sparql: string) => {
      if (sparql === 'ASK {}') return askRow(authorized);
      reconciliations += 1;
      if (reconciliations === 2) await refreshGate;
      return countRow(String(value));
    });
    const counts = createStoreCountMetrics(query, {
      now: () => now,
      reconcileIntervalMs: 2 * COLLECTOR_CACHE_TTL_MS,
    });
    const { collector, persisted } = collectorFixture(counts, () => now);

    expect((await collector.collectAndStore()).total_triples).toBe(5);
    expect(reconciliations).toBe(1);
    value = 6;
    now += COLLECTOR_CACHE_TTL_MS - 1;
    expect((await collector.collect()).total_triples).toBe(5);
    expect(query).toHaveBeenCalledTimes(1);

    now += COLLECTOR_CACHE_TTL_MS + 1;
    const refresh = collector.collectAndStore();
    await vi.waitFor(() => expect(reconciliations).toBe(2));
    expect(persisted).toHaveLength(1);
    releaseRefresh();
    expect((await refresh).total_triples).toBe(6);
    expect(persisted.at(-1)?.total_triples).toBe(6);

    now += COLLECTOR_CACHE_TTL_MS;
    authorized = false;
    expect((await collector.collect()).total_triples).toBeNull();
    const callsAfterFailure = query.mock.calls.length;
    authorized = true;
    value = 7;
    now += COLLECTOR_CACHE_TTL_MS - 1;
    expect((await collector.collect()).total_triples).toBeNull();
    expect(query).toHaveBeenCalledTimes(callsAfterFailure);

    now += 1;
    expect((await collector.collect()).total_triples).toBe(7);
    expect(reconciliations).toBe(3);
  });

  it('persists unavailable counts after an exact refresh fails and recovers with a fresh snapshot', async () => {
    let now = 1_000;
    let failRefresh = false;
    let value = '5';
    const query = vi.fn(async (sparql: string) => {
      if (sparql === 'ASK {}') return askRow(true);
      if (failRefresh) throw new Error('exact reconciliation timed out');
      return countRow(value);
    });
    const counts = createStoreCountMetrics(query, {
      now: () => now,
      reconcileIntervalMs: 2 * COLLECTOR_CACHE_TTL_MS,
    });
    const { collector, persisted } = collectorFixture(counts, () => now);
    const expected = {
      total_triples: 5, total_kcs: 3, total_kas: 4,
      confirmed_kcs: 1, tentative_kcs: 2, contextGraph_count: 2,
    };
    expect(await collector.collectAndStore()).toMatchObject(expected);

    now += COLLECTOR_CACHE_TTL_MS;
    expect(await collector.collect()).toMatchObject(expected);
    expect(query.mock.calls[1]?.[0]).toBe('ASK {}');

    now += COLLECTOR_CACHE_TTL_MS;
    failRefresh = true;
    await collector.collectAndStore();
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2]?.[0]).not.toBe('ASK {}');
    expect(persisted.at(-1)).toMatchObject({
      total_triples: null, total_kcs: null, total_kas: null,
      confirmed_kcs: null, tentative_kcs: null, contextGraph_count: 2,
    });

    failRefresh = false;
    value = '8';
    now += COLLECTOR_CACHE_TTL_MS;
    await collector.collectAndStore();
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[3]?.[0]).not.toBe('ASK {}');
    expect(persisted.at(-1)).toMatchObject({ ...expected, total_triples: 8 });
  });
});
