import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardDB } from '../src/db.js';
import {
  MetricsCollector,
  STORE_METRICS_CACHE_TTL_MS,
  type MetricsSource,
} from '../src/metrics-collector.js';

let db: DashboardDB;
let dir: string;

function mockSource(overrides: Partial<MetricsSource> = {}): MetricsSource {
  return {
    getPeerCount: () => 5,
    getDirectPeerCount: () => 3,
    getRelayedPeerCount: () => 2,
    getMeshPeerCount: () => 4,
    getContextGraphCount: async () => 2,
    getStoreCountSnapshot: async () => ({
      totalTriples: 1000,
      totalKCs: 15,
      totalKAs: 30,
      confirmedKCs: 12,
      tentativeKCs: 3,
    }),
    getStoreBytes: async () => 65536,
    getRpcLatencyMs: async () => 25,
    isRpcHealthy: async () => true,
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-metrics-test-'));
  db = new DashboardDB({ dataDir: dir });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('MetricsCollector', () => {
  it('collects a snapshot with all metrics', async () => {
    const collector = new MetricsCollector(db, mockSource(), dir);
    const snap = await collector.collect();

    expect(snap.ts).toBeGreaterThan(0);
    expect(snap.cpu_percent).toBeTypeOf('number');
    expect(snap.mem_used_bytes).toBeGreaterThan(0);
    expect(snap.mem_total_bytes).toBeGreaterThan(0);
    expect(snap.heap_used_bytes).toBeGreaterThan(0);
    expect(snap.uptime_seconds).toBeGreaterThanOrEqual(0);
    expect(snap.peer_count).toBe(5);
    expect(snap.direct_peers).toBe(3);
    expect(snap.relayed_peers).toBe(2);
    expect(snap.mesh_peers).toBe(4);
    expect(snap.contextGraph_count).toBe(2);
    expect(snap.total_triples).toBe(1000);
    expect(snap.total_kcs).toBe(15);
    expect(snap.total_kas).toBe(30);
    expect(snap.confirmed_kcs).toBe(12);
    expect(snap.tentative_kcs).toBe(3);
    expect(snap.store_bytes).toBe(65536);
    expect(snap.rpc_latency_ms).toBe(25);
    expect(snap.rpc_healthy).toBe(1);
  });

  it('stores collected snapshot in the database', async () => {
    const collector = new MetricsCollector(db, mockSource(), dir);
    await collector.collectAndStore();

    const stored = db.getLatestSnapshot();
    expect(stored).toBeDefined();
    expect(stored!.peer_count).toBe(5);
    expect(stored!.total_triples).toBe(1000);
  });

  it('awaits the coherent count snapshot before persisting a collection', async () => {
    let release!: (value: {
      totalTriples: number; totalKCs: number; totalKAs: number;
      confirmedKCs: number; tentativeKCs: number;
    }) => void;
    const counts = new Promise<{
      totalTriples: number; totalKCs: number; totalKAs: number;
      confirmedKCs: number; tentativeKCs: number;
    }>((resolve) => { release = resolve; });
    const collector = new MetricsCollector(db, mockSource({
      getStoreCountSnapshot: () => counts,
    }), dir);

    const collection = collector.collectAndStore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(db.getLatestSnapshot() ?? null).toBeNull();
    release({
      totalTriples: 200, totalKCs: 20, totalKAs: 40,
      confirmedKCs: 18, tentativeKCs: 2,
    });
    await collection;
    expect(db.getLatestSnapshot()?.total_triples).toBe(200);
  });

  it('gracefully handles source errors', async () => {
    const broken: MetricsSource = {
      getPeerCount: () => 1,
      getDirectPeerCount: () => 1,
      getRelayedPeerCount: () => 0,
      getMeshPeerCount: () => 0,
      getContextGraphCount: async () => { throw new Error('db locked'); },
      getStoreCountSnapshot: async () => { throw new Error('store error'); },
      getStoreBytes: async () => { throw new Error('fail'); },
      getRpcLatencyMs: async () => { throw new Error('fail'); },
      isRpcHealthy: async () => { throw new Error('fail'); },
    };

    const collector = new MetricsCollector(db, broken, dir);
    const snap = await collector.collect();

    expect(snap.peer_count).toBe(1);
    expect(snap.total_triples).toBeNull();
    expect(snap.total_kcs).toBeNull();
    expect(snap.rpc_latency_ms).toBeNull();
    expect(snap.rpc_healthy).toBeNull();
    expect(snap.mem_used_bytes).toBeGreaterThan(0);
  });

  it('start and stop control the timer', async () => {
    const collector = new MetricsCollector(db, mockSource(), dir);
    collector.start();

    // Wait a beat for the initial collect
    await new Promise(r => setTimeout(r, 100));

    const snap = db.getLatestSnapshot();
    expect(snap).toBeDefined();

    collector.stop();
  });

  it('a start fills in only the records without a triple count and keeps the others', async () => {
    const collector = new MetricsCollector(db, mockSource(), dir);
    const record = await collector.collect();
    const now = Date.now();
    const day = 86_400_000;
    db.insertSnapshot({ ...record, ts: now - 3 * day, total_triples: 400 });
    db.insertSnapshot({ ...record, ts: now - 2 * day, total_triples: null });
    db.insertSnapshot({ ...record, ts: now - day, total_triples: 700 });
    const earlierCounts = () => db.getSnapshotHistory(0, now - day).map((row) => row.total_triples);

    collector.start();
    try {
      await vi.waitFor(() => expect(earlierCounts()).not.toContain(null));
    } finally {
      collector.stop();
    }

    expect(earlierCounts()).toEqual([400, 1000, 700]);
  });

  it('start is idempotent — a second start() does not allocate a second interval', () => {
    const collector = new MetricsCollector(db, mockSource(), dir);

    // Peek at the private timer handle through a narrow cast. Re-entrant
    // start() calls previously had no observable check; a regression that
    // fires `setInterval` twice would leak the first handle and silently
    // double the DB write rate. Comparing the timer reference before and
    // after the second start() locks in the "no second interval" contract.
    const internal = collector as unknown as { timer: ReturnType<typeof setInterval> | null };

    collector.start();
    const firstTimer = internal.timer;
    expect(firstTimer).not.toBeNull();

    collector.start();
    expect(internal.timer).toBe(firstTimer);

    collector.stop();
    expect(internal.timer).toBeNull();
  });

  it('cpu measurement returns 0 on first call (no baseline)', async () => {
    const collector = new MetricsCollector(db, mockSource(), dir);
    const snap = await collector.collect();
    expect(snap.cpu_percent).toBe(0);
  });

  it('cpu measurement returns a value on second call', async () => {
    const collector = new MetricsCollector(db, mockSource(), dir);
    await collector.collect();
    const snap2 = await collector.collect();
    expect(snap2.cpu_percent).toBeTypeOf('number');
    expect(snap2.cpu_percent).toBeGreaterThanOrEqual(0);
  });

  // ─── PR2: Relay observability ────────────────────────────────────
  //
  // The relay-server columns (relay_capacity, relay_reservation_count,
  // relay_active_circuits, relay_bytes_in, relay_bytes_out) are NULL
  // on edge nodes (sources without `getRelayStats`) and populated
  // from the source on Core Nodes. These tests pin the contract.

  describe('relay-stats integration', () => {
    it('omits getRelayStats on edge sources → all relay_* columns null', async () => {
      const collector = new MetricsCollector(db, mockSource(), dir);
      const snap = await collector.collect();
      expect(snap.relay_capacity).toBeNull();
      expect(snap.relay_reservation_count).toBeNull();
      expect(snap.relay_active_circuits).toBeNull();
      expect(snap.relay_bytes_in).toBeNull();
      expect(snap.relay_bytes_out).toBeNull();
    });

    it('passes through relay snapshot when source provides it (Core Node path)', async () => {
      const collector = new MetricsCollector(
        db,
        mockSource({
          getRelayStats: () => ({
            capacity: 1024,
            reservationCount: 42,
            activeCircuits: 17,
            bytesIn: 123_456_789n,
            bytesOut: 987_654_321n,
          }),
        }),
        dir,
      );
      const snap = await collector.collect();
      expect(snap.relay_capacity).toBe(1024);
      expect(snap.relay_reservation_count).toBe(42);
      expect(snap.relay_active_circuits).toBe(17);
      expect(snap.relay_bytes_in).toBe(123_456_789);
      expect(snap.relay_bytes_out).toBe(987_654_321);
    });

    it('returns null relay columns when source.getRelayStats() returns null (edge tier)', async () => {
      const collector = new MetricsCollector(
        db,
        mockSource({ getRelayStats: () => null }),
        dir,
      );
      const snap = await collector.collect();
      expect(snap.relay_capacity).toBeNull();
      expect(snap.relay_reservation_count).toBeNull();
      expect(snap.relay_active_circuits).toBeNull();
    });

    it('clamps oversized bigint byte totals to MAX_SAFE_INTEGER (defence in depth)', async () => {
      // 9 PB ≈ 9.0e15 fits MAX_SAFE_INTEGER (9.007e15) but 10 PB doesn't.
      // The clamp guarantees SQLite gets a finite Number even in the
      // pathological "relay forwarded EB-scale traffic in one
      // retention window" case. If you ever see this value in
      // production, the snapshot column representation should
      // switch to deltas — see the helper docstring.
      const collector = new MetricsCollector(
        db,
        mockSource({
          getRelayStats: () => ({
            capacity: 1024,
            reservationCount: 1,
            activeCircuits: 1,
            bytesIn: BigInt(Number.MAX_SAFE_INTEGER) + 1_000_000n,
            bytesOut: 0n,
          }),
        }),
        dir,
      );
      const snap = await collector.collect();
      expect(snap.relay_bytes_in).toBe(Number.MAX_SAFE_INTEGER);
      expect(snap.relay_bytes_out).toBe(0);
    });

    it('persists relay columns through insertSnapshot → getLatestSnapshot round-trip (schema v10)', async () => {
      const collector = new MetricsCollector(
        db,
        mockSource({
          getRelayStats: () => ({
            capacity: 512,
            reservationCount: 7,
            activeCircuits: 3,
            bytesIn: 2_048n,
            bytesOut: 4_096n,
          }),
        }),
        dir,
      );
      await collector.collectAndStore();

      const stored = db.getLatestSnapshot();
      expect(stored).toBeDefined();
      expect(stored!.relay_capacity).toBe(512);
      expect(stored!.relay_reservation_count).toBe(7);
      expect(stored!.relay_active_circuits).toBe(3);
      expect(stored!.relay_bytes_in).toBe(2_048);
      expect(stored!.relay_bytes_out).toBe(4_096);
    });

    it('isolates relay-source errors — non-relay metrics still ship', async () => {
      const collector = new MetricsCollector(
        db,
        mockSource({
          getRelayStats: () => {
            throw new Error('relay service exploded');
          },
        }),
        dir,
      );
      const snap = await collector.collect();
      // Non-relay metrics survive the error path.
      expect(snap.peer_count).toBe(5);
      expect(snap.total_triples).toBe(1000);
      // Relay columns end up NULL because the source threw.
      expect(snap.relay_capacity).toBeNull();
      expect(snap.relay_bytes_in).toBeNull();
    });
  });
});

// ─── #1066 Item 1: store-metrics presence gate ──────────────────────
//
// The exact store-count snapshot and context-graph count are store scans. When nothing is
// consuming metrics the collector skips them, leaving those columns null,
// while the cheap system/network metrics keep flowing.
describe('MetricsCollector store-metrics presence gate', () => {
  function countingSource() {
    const calls = {
      getContextGraphCount: 0, getStoreCountSnapshot: 0,
      getStoreBytes: 0, getPeerCount: 0,
    };
    const values = {
      contextGraphCount: 2,
      totalTriples: 1000,
      totalKCs: 15,
      totalKAs: 30,
      confirmedKCs: 12,
      tentativeKCs: 3,
    };
    const source: MetricsSource = {
      getPeerCount: () => { calls.getPeerCount++; return 5; },
      getDirectPeerCount: () => 3,
      getRelayedPeerCount: () => 2,
      getMeshPeerCount: () => 4,
      getContextGraphCount: async () => { calls.getContextGraphCount++; return values.contextGraphCount; },
      getStoreCountSnapshot: async () => {
        calls.getStoreCountSnapshot++;
        return {
          totalTriples: values.totalTriples,
          totalKCs: values.totalKCs,
          totalKAs: values.totalKAs,
          confirmedKCs: values.confirmedKCs,
          tentativeKCs: values.tentativeKCs,
        };
      },
      getStoreBytes: async () => { calls.getStoreBytes++; return 65536; },
      getRpcLatencyMs: async () => 25,
      isRpcHealthy: async () => true,
    };
    return { source, calls, values };
  }

  it('closed gate: skips store scans and nulls their columns; cheap metrics still collect', async () => {
    const { source, calls } = countingSource();
    const collector = new MetricsCollector(db, source, dir, () => false);
    const snap = await collector.collect();

    // None of the full-store scans ran.
    expect(calls.getStoreCountSnapshot).toBe(0);
    expect(calls.getContextGraphCount).toBe(0);

    // Their columns are null.
    expect(snap.total_triples).toBeNull();
    expect(snap.total_kcs).toBeNull();
    expect(snap.total_kas).toBeNull();
    expect(snap.confirmed_kcs).toBeNull();
    expect(snap.tentative_kcs).toBeNull();
    expect(snap.contextGraph_count).toBeNull();

    // Cheap system/network metrics still collected (a CPU peg is still
    // recorded even with no dashboard open). getStoreBytes is a cheap stat,
    // not a SPARQL scan, so it is NOT gated.
    expect(calls.getPeerCount).toBeGreaterThan(0);
    expect(snap.peer_count).toBe(5);
    expect(snap.mem_used_bytes).toBeGreaterThan(0);
    expect(calls.getStoreBytes).toBe(1);
    expect(snap.store_bytes).toBe(65536);
  });

  it('open gate: runs the store getters', async () => {
    const { source, calls } = countingSource();
    const collector = new MetricsCollector(db, source, dir, () => true);
    const snap = await collector.collect();

    expect(calls.getStoreCountSnapshot).toBe(1);
    expect(calls.getContextGraphCount).toBe(1);
    expect(snap.total_triples).toBe(1000);
    expect(snap.contextGraph_count).toBe(2);
  });

  it('no gate supplied: collects store metrics by default (back-compat)', async () => {
    const { source, calls } = countingSource();
    const collector = new MetricsCollector(db, source, dir);
    const snap = await collector.collect();

    expect(calls.getStoreCountSnapshot).toBe(1);
    expect(snap.total_triples).toBe(1000);
  });

  it('re-evaluates the gate every tick (idle → active resumes store metrics)', async () => {
    const { source, calls } = countingSource();
    let watching = false;
    const collector = new MetricsCollector(db, source, dir, () => watching);

    const idle = await collector.collect();
    expect(idle.total_triples).toBeNull();
    expect(calls.getStoreCountSnapshot).toBe(0);

    watching = true;
    const active = await collector.collect();
    expect(active.total_triples).toBe(1000);
    expect(calls.getStoreCountSnapshot).toBe(1);
  });

  it('reuses one complete store snapshot inside the freshness window', async () => {
    const { source, calls, values } = countingSource();
    let now = 1_000;
    const collector = new MetricsCollector(
      db, source, dir, () => true, { cacheClock: () => now },
    );

    const initial = await collector.collect();
    expect(initial.total_triples).toBe(1000);
    expect(initial.contextGraph_count).toBe(2);
    values.totalTriples = 1001;
    values.contextGraphCount = 3;
    now += STORE_METRICS_CACHE_TTL_MS - 1;
    const cached = await collector.collect();
    expect(cached.total_triples).toBe(1000);
    expect(cached.contextGraph_count).toBe(2);
    expect(calls.getStoreCountSnapshot).toBe(1);
    expect(calls.getContextGraphCount).toBe(1);

    now += 1;
    const refreshed = await collector.collect();
    expect(refreshed.total_triples).toBe(1001);
    expect(refreshed.contextGraph_count).toBe(3);
    expect(calls.getStoreCountSnapshot).toBe(2);
    expect(calls.getContextGraphCount).toBe(2);
  });

  it('coalesces concurrent refreshes into one set of full-store scans', async () => {
    const { source, calls } = countingSource();
    const original = source.getStoreCountSnapshot;
    source.getStoreCountSnapshot = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return original();
    };
    const collector = new MetricsCollector(
      db, source, dir, () => true, { cacheClock: () => 1_000 },
    );
    const [first, second] = await Promise.all([collector.collect(), collector.collect()]);

    expect(first.total_triples).toBe(1000);
    expect(second.total_triples).toBe(1000);
    expect(calls.getStoreCountSnapshot).toBe(1);
    expect(calls.getContextGraphCount).toBe(1);
  });

  it('refreshes after a backwards clock step rather than presenting an old count as fresh', async () => {
    const { source, calls, values } = countingSource();
    let now = 10_000;
    const collector = new MetricsCollector(
      db, source, dir, () => true, { cacheClock: () => now },
    );
    const initial = await collector.collect();
    expect(initial.total_triples).toBe(1000);
    values.totalTriples = 1002;
    values.contextGraphCount = 4;
    now = 9_999;
    const refreshed = await collector.collect();
    expect(calls.getStoreCountSnapshot).toBe(2);
    expect(refreshed.total_triples).toBe(1002);
    expect(refreshed.contextGraph_count).toBe(4);
  });
});
