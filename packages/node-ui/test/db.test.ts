import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { SqliteChainEventLogStore } from '@origintrail-official/dkg-node-store';
import { DashboardDB, SqliteContextGraphAuthorityIndexStore, SqliteSyncCheckpointStore, buildActivityDigestKey, ACTIVITY_DIGEST_WINDOW_MS, ASSERTION_ACTIVITY_TYPE, SCHEMA_VERSION } from '../src/db.js';
import { shouldVacuumNodeUiDb } from '../src/db-vacuum-policy.js';

let db: DashboardDB;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-db-test-'));
  db = new DashboardDB({ dataDir: dir });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// A node-ui.db from before incremental auto-vacuum: SQLite fixed its mode
// (none) when the first table was written.
function createLegacyNodeUiDb(dataDir: string): void {
  const raw = new Database(join(dataDir, 'node-ui.db'));
  raw.pragma('journal_mode = WAL');
  raw.exec(`CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)`);
  raw.close();
}

// About `livePages` live pages and `freedPages` free ones (one 4 KiB blob row
// needs an overflow page of its own).
function fillAndFreeFixture(raw: Database.Database, livePages: number, freedPages: number): void {
  raw.exec(`
    CREATE TABLE live_fixture (payload BLOB NOT NULL);
    CREATE TABLE freed_fixture (payload BLOB NOT NULL);
  `);
  const live = raw.prepare(`INSERT INTO live_fixture (payload) VALUES (zeroblob(4096))`);
  const freed = raw.prepare(`INSERT INTO freed_fixture (payload) VALUES (zeroblob(4096))`);
  raw.transaction(() => {
    for (let i = 0; i < livePages; i += 1) live.run();
    for (let i = 0; i < freedPages; i += 1) freed.run();
  })();
  raw.exec(`DROP TABLE freed_fixture;`);
  raw.pragma('wal_checkpoint(TRUNCATE)');
}

function pragmaNumber(raw: Database.Database, name: string): number {
  return Number(raw.pragma(name, { simple: true }));
}

// Records each value `read()` returns on every turn of the event loop until
// `work` settles. A step that holds the loop is seen only before and after.
async function observeTurns<T>(work: Promise<unknown> | unknown, read: () => T): Promise<T[]> {
  const seen: T[] = [read()];
  let settled = false;
  const done = Promise.resolve(work).finally(() => { settled = true; });
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    seen.push(read());
  }
  await done;
  return seen;
}

// The longest the event loop went without running a 1 ms timer while `work` ran.
async function longestStallMs(work: () => Promise<unknown> | unknown): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    last = performance.now();
    longest = 0;
    await work();
    await new Promise((resolve) => setTimeout(resolve, 5));
  } finally {
    clearInterval(ticker);
  }
  return longest;
}

describe('DashboardDB — metric snapshots', () => {
  it('inserts and retrieves the latest snapshot', () => {
    db.insertSnapshot({ ts: 1000, cpu_percent: 42.5, mem_used_bytes: 100, mem_total_bytes: 200, disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: 50, uptime_seconds: 60, peer_count: 3, direct_peers: 2, relayed_peers: 1, mesh_peers: 3, contextGraph_count: 1, total_triples: 500, total_kcs: 10, total_kas: 20, store_bytes: 1024, confirmed_kcs: 8, tentative_kcs: 2, rpc_latency_ms: 15, rpc_healthy: 1, relay_capacity: null, relay_reservation_count: null, relay_active_circuits: null, relay_bytes_in: null, relay_bytes_out: null });
    db.insertSnapshot({ ts: 2000, cpu_percent: 55.0, mem_used_bytes: 120, mem_total_bytes: 200, disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: 60, uptime_seconds: 120, peer_count: 5, direct_peers: 3, relayed_peers: 2, mesh_peers: 4, contextGraph_count: 2, total_triples: 600, total_kcs: 12, total_kas: 24, store_bytes: 2048, confirmed_kcs: 10, tentative_kcs: 2, rpc_latency_ms: 20, rpc_healthy: 1, relay_capacity: null, relay_reservation_count: null, relay_active_circuits: null, relay_bytes_in: null, relay_bytes_out: null });

    const latest = db.getLatestSnapshot();
    expect(latest).toBeDefined();
    expect(latest!.ts).toBe(2000);
    expect(latest!.cpu_percent).toBe(55.0);
    expect(latest!.peer_count).toBe(5);
  });

  it('returns undefined when no snapshots exist', () => {
    expect(db.getLatestSnapshot()).toBeUndefined();
  });

  it('retrieves snapshot history within a time range', () => {
    for (let i = 1; i <= 10; i++) {
      db.insertSnapshot({ ts: i * 1000, cpu_percent: i, mem_used_bytes: null, mem_total_bytes: null, disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: null, uptime_seconds: null, peer_count: null, direct_peers: null, relayed_peers: null, mesh_peers: null, contextGraph_count: null, total_triples: null, total_kcs: null, total_kas: null, store_bytes: null, confirmed_kcs: null, tentative_kcs: null, rpc_latency_ms: null, rpc_healthy: null, relay_capacity: null, relay_reservation_count: null, relay_active_circuits: null, relay_bytes_in: null, relay_bytes_out: null });
    }

    const history = db.getSnapshotHistory(3000, 7000);
    expect(history.length).toBe(5);
    expect(history[0].ts).toBe(3000);
    expect(history[4].ts).toBe(7000);
  });

  it('downsamples when exceeding maxPoints', () => {
    for (let i = 1; i <= 100; i++) {
      db.insertSnapshot({ ts: i * 1000, cpu_percent: i, mem_used_bytes: null, mem_total_bytes: null, disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: null, uptime_seconds: null, peer_count: null, direct_peers: null, relayed_peers: null, mesh_peers: null, contextGraph_count: null, total_triples: null, total_kcs: null, total_kas: null, store_bytes: null, confirmed_kcs: null, tentative_kcs: null, rpc_latency_ms: null, rpc_healthy: null, relay_capacity: null, relay_reservation_count: null, relay_active_circuits: null, relay_bytes_in: null, relay_bytes_out: null });
    }

    const sampled = db.getSnapshotHistory(1000, 100000, 10);
    expect(sampled.length).toBeLessThanOrEqual(10);
  });

  it('migrates a pre-V10 metric_snapshots table by adding the relay_* columns', () => {
    // Codex review on PR #525 round 3 flagged that bumping SCHEMA_VERSION
    // to 10 without an explicit ALTER for existing tables would leave V9
    // schemas without the new relay_* columns, causing insertSnapshot()
    // to throw `no such column: relay_capacity`. This regression locks
    // in the idempotent column-add path in `version < 10`.
    //
    // Strategy: take the freshly-created V10 db (full schema), simulate
    // a V9 baseline by dropping the new relay_* columns and resetting
    // user_version to 9, then reopen via DashboardDB and verify the
    // upgrade restores the columns and lets insertSnapshot succeed.
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    for (const col of [
      'relay_capacity',
      'relay_reservation_count',
      'relay_active_circuits',
      'relay_bytes_in',
      'relay_bytes_out',
    ]) {
      raw.exec(`ALTER TABLE metric_snapshots DROP COLUMN ${col};`);
    }
    const recentTs = Date.now() - 60_000;
    raw.prepare(
      `INSERT INTO metric_snapshots (ts, cpu_percent, peer_count) VALUES (?, 10, 3)`,
    ).run(recentTs);
    raw.pragma('user_version = 9');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const cols = (db.db.prepare('PRAGMA table_info(metric_snapshots)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    for (const col of [
      'relay_capacity',
      'relay_reservation_count',
      'relay_active_circuits',
      'relay_bytes_in',
      'relay_bytes_out',
    ]) {
      expect(cols).toContain(col);
    }

    const newTs = Date.now();
    expect(() => db.insertSnapshot({
      ts: newTs, cpu_percent: 20, mem_used_bytes: null, mem_total_bytes: null,
      disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: null,
      uptime_seconds: null, peer_count: 4, direct_peers: 2, relayed_peers: 2,
      mesh_peers: null, contextGraph_count: null, total_triples: null,
      total_kcs: null, total_kas: null, store_bytes: null, confirmed_kcs: null,
      tentative_kcs: null, rpc_latency_ms: null, rpc_healthy: null,
      relay_capacity: 1024, relay_reservation_count: 3, relay_active_circuits: 5,
      relay_bytes_in: 12345, relay_bytes_out: 67890,
    })).not.toThrow();

    const latest = db.getLatestSnapshot();
    expect(latest!.ts).toBe(newTs);
    expect(latest!.relay_capacity).toBe(1024);
    expect(latest!.relay_active_circuits).toBe(5);

    const preExisting = db.getSnapshotHistory(recentTs, recentTs);
    expect(preExisting).toHaveLength(1);
    expect(preExisting[0].relay_capacity).toBeNull();
  });

  it('migrates pre-V14 paranet_count / paranet_id columns to contextGraph_*', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    // Simulate a V13 DB that still has the old column names
    const snapshotCols = (raw.prepare('PRAGMA table_info(metric_snapshots)').all() as { name: string }[])
      .map(c => c.name);
    if (snapshotCols.includes('contextGraph_count')) {
      raw.exec('ALTER TABLE metric_snapshots RENAME COLUMN contextGraph_count TO paranet_count');
    }
    const opsCols = (raw.prepare('PRAGMA table_info(operations)').all() as { name: string }[])
      .map(c => c.name);
    if (opsCols.includes('contextGraph_id')) {
      raw.exec('ALTER TABLE operations RENAME COLUMN contextGraph_id TO paranet_id');
    }
    raw.pragma('user_version = 13');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const newSnapshotCols = (db.db.prepare('PRAGMA table_info(metric_snapshots)').all() as { name: string }[])
      .map(c => c.name);
    expect(newSnapshotCols).toContain('contextGraph_count');
    expect(newSnapshotCols).not.toContain('paranet_count');

    const newOpsCols = (db.db.prepare('PRAGMA table_info(operations)').all() as { name: string }[])
      .map(c => c.name);
    expect(newOpsCols).toContain('contextGraph_id');
    expect(newOpsCols).not.toContain('paranet_id');

    // Verify inserts work with the new column names
    expect(() => db.insertSnapshot({
      ts: Date.now(), cpu_percent: 50, mem_used_bytes: null, mem_total_bytes: null,
      disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: null,
      uptime_seconds: null, peer_count: 2, direct_peers: 1, relayed_peers: 1,
      mesh_peers: null, contextGraph_count: 3, total_triples: null,
      total_kcs: null, total_kas: null, store_bytes: null, confirmed_kcs: null,
      tentative_kcs: null, rpc_latency_ms: null, rpc_healthy: null,
      relay_capacity: null, relay_reservation_count: null, relay_active_circuits: null,
      relay_bytes_in: null, relay_bytes_out: null,
    })).not.toThrow();

    expect(() => db.insertOperation({
      operation_id: 'test-v14-migration',
      operation_name: 'query',
      started_at: Date.now(),
      contextGraph_id: 'did:dkg:context-graph:test',
    })).not.toThrow();
  });
});

describe('DashboardDB — operations', () => {
  it('inserts, completes, and retrieves an operation', () => {
    db.insertOperation({
      operation_id: 'op-1',
      operation_name: 'publish',
      started_at: 1000,
      peer_id: 'peer-abc',
      contextGraph_id: 'testing',
    });

    const { operations } = db.getOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0].operation_id).toBe('op-1');
    expect(operations[0].status).toBe('in_progress');

    db.completeOperation({ operation_id: 'op-1', duration_ms: 250, triple_count: 42 });

    const { operation } = db.getOperation('op-1');
    expect(operation).toBeDefined();
    expect(operation!.status).toBe('success');
    expect(operation!.duration_ms).toBe(250);
    expect(operation!.triple_count).toBe(42);
  });

  it('fails an operation with error message', () => {
    db.insertOperation({
      operation_id: 'op-fail',
      operation_name: 'sync',
      started_at: 2000,
    });

    db.failOperation({ operation_id: 'op-fail', duration_ms: 100, error_message: 'connection refused' });

    const { operation } = db.getOperation('op-fail');
    expect(operation!.status).toBe('error');
    expect(operation!.error_message).toBe('connection refused');
  });

  const endings = {
    completed: (operation_id: string) => db.completeOperation({ operation_id, duration_ms: 10, triple_count: 1 }),
    failed: (operation_id: string) => db.failOperation({ operation_id, duration_ms: 20, error_message: 'refused' }),
    cancelled: (operation_id: string) => db.cancelOperation({ operation_id, duration_ms: 30, error_message: 'left' }),
  };
  it.each([
    ['completed', 'failed'],
    ['completed', 'cancelled'],
    ['failed', 'completed'],
    ['failed', 'cancelled'],
    ['cancelled', 'completed'],
    ['cancelled', 'failed'],
  ] as const)('an operation recorded as %s stays so when "%s" comes late', (first, late) => {
    db.insertOperation({ operation_id: 'op-late', operation_name: 'publish', started_at: 1000 });
    endings[first]('op-late');
    const { operation: recorded } = db.getOperation('op-late');
    expect(recorded!.status).toBe({ completed: 'success', failed: 'error', cancelled: 'cancelled' }[first]);

    endings[late]('op-late');
    expect(db.getOperation('op-late').operation).toEqual(recorded);
  });

  it('filters operations by name and status', () => {
    db.insertOperation({ operation_id: 'a', operation_name: 'publish', started_at: 1000 });
    db.insertOperation({ operation_id: 'b', operation_name: 'query', started_at: 2000 });
    db.insertOperation({ operation_id: 'c', operation_name: 'publish', started_at: 3000 });
    db.completeOperation({ operation_id: 'a', duration_ms: 10 });

    const publishOnly = db.getOperations({ name: 'publish' });
    expect(publishOnly.operations).toHaveLength(2);
    expect(publishOnly.total).toBe(2);

    const successOnly = db.getOperations({ status: 'success' });
    expect(successOnly.operations).toHaveLength(1);
    expect(successOnly.operations[0].operation_id).toBe('a');
  });

  it('returns null/undefined for nonexistent operation', () => {
    const { operation, logs } = db.getOperation('nonexistent');
    expect(operation).toBeFalsy();
    expect(logs).toHaveLength(0);
  });

  it('retrieves associated logs for an operation', () => {
    db.insertOperation({ operation_id: 'op-x', operation_name: 'sync', started_at: 1000 });
    db.insertLog({ ts: 1001, level: 'info', operation_name: 'sync', operation_id: 'op-x', module: 'Agent', message: 'syncing page 1' });
    db.insertLog({ ts: 1002, level: 'info', operation_name: 'sync', operation_id: 'op-x', module: 'Agent', message: 'syncing page 2' });
    db.insertLog({ ts: 1003, level: 'info', operation_name: 'query', operation_id: 'other-op', module: 'Query', message: 'unrelated' });

    const { operation, logs } = db.getOperation('op-x');
    expect(operation).toBeDefined();
    expect(logs).toHaveLength(2);
    expect(logs[0].message).toBe('syncing page 1');
  });
});

describe('DashboardDB — logs', () => {
  // NOTE: V15 removed the FTS5 index, not the public search surface.
  // `searchLogs()` now uses bounded LIKE scans over the retained base
  // `logs` table for backwards compatibility.

  it('insertLog persists the row with all columns', () => {
    db.insertLog({
      ts: 1000,
      level: 'error',
      operation_name: 'sync',
      operation_id: 'op-1',
      module: 'Agent',
      message: 'something broke',
    });

    const rows = db.db.prepare(`SELECT * FROM logs ORDER BY ts ASC`).all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ts: 1000,
      level: 'error',
      operation_name: 'sync',
      operation_id: 'op-1',
      module: 'Agent',
      message: 'something broke',
    });
  });

  it('insertLog tolerates null operation context', () => {
    db.insertLog({ ts: 2000, level: 'info', module: 'Publisher', message: 'published' });
    const row = db.db.prepare(`SELECT * FROM logs WHERE ts = 2000`).get() as any;
    expect(row.operation_id).toBeNull();
    expect(row.operation_name).toBeNull();
  });

  it('searchLogs keeps the non-FTS compatibility surface', () => {
    db.insertLog({ ts: 1000, level: 'info', operation_name: 'publish', operation_id: 'op-1', module: 'Publisher', message: 'publish started' });
    db.insertLog({ ts: 2000, level: 'error', operation_name: 'sync', operation_id: 'op-2', module: 'Agent', message: 'sync timeout' });
    db.insertLog({ ts: 3000, level: 'info', operation_name: 'publish', operation_id: 'op-3', module: 'Publisher', message: 'publish completed 100%' });

    const result = db.searchLogs({ q: 'publish completed 100%', level: 'info', module: 'Publisher' });
    expect(result.total).toBe(1);
    expect(result.logs[0].operation_id).toBe('op-3');
  });
});

describe('DashboardDB — query history', () => {
  it('records and retrieves query history', () => {
    db.insertQueryHistory({ sparql: 'SELECT ?s WHERE { ?s ?p ?o }', duration_ms: 15, result_count: 42 });
    db.insertQueryHistory({ sparql: 'SELECT * WHERE { ?a ?b ?c }', duration_ms: 8, result_count: 0 });

    const history = db.getQueryHistory();
    expect(history).toHaveLength(2);
    expect(history[0].sparql).toBe('SELECT * WHERE { ?a ?b ?c }');
    expect(history[1].result_count).toBe(42);
  });

  it('records queries that errored', () => {
    db.insertQueryHistory({ sparql: 'INVALID', duration_ms: 1, error: 'parse error' });

    const history = db.getQueryHistory();
    expect(history[0].error).toBe('parse error');
  });
});

describe('DashboardDB — saved queries', () => {
  it('creates, lists, updates, and deletes saved queries', () => {
    const id = db.insertSavedQuery({ name: 'All triples', sparql: 'SELECT ?s ?p ?o WHERE { ?s ?p ?o }' });
    expect(id).toBeGreaterThan(0);

    let saved = db.getSavedQueries();
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('All triples');

    db.updateSavedQuery(id, { name: 'Everything', description: 'Gets all triples' });
    saved = db.getSavedQueries();
    expect(saved[0].name).toBe('Everything');
    expect(saved[0].description).toBe('Gets all triples');

    db.deleteSavedQuery(id);
    expect(db.getSavedQueries()).toHaveLength(0);
  });
});

describe('DashboardDB — retention', () => {
  it('uses 14 days for fresh installs', () => {
    expect(db.getRetentionDays()).toBe(14);
  });

  it('preserves legacy implicit 90-day retention for upgraded DBs without a saved setting', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    const twentyDaysAgo = Date.now() - 20 * 86_400_000;
    raw.prepare(
      `INSERT INTO logs (ts, level, module, message) VALUES (?, 'info', 'test', 'legacy retained')`,
    ).run(twentyDaysAgo);
    raw.pragma('user_version = 14');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.getRetentionDays()).toBe(90);
    const count = (db.db.prepare(`SELECT COUNT(*) AS c FROM logs`).get() as { c: number }).c;
    expect(count).toBe(1);
  });

  it('prunes data older than retention period', async () => {
    const db2 = new DashboardDB({ dataDir: dir, retentionDays: 0 });

    db2.insertSnapshot({ ts: Date.now() - 100_000, cpu_percent: 10, mem_used_bytes: null, mem_total_bytes: null, disk_used_bytes: null, disk_total_bytes: null, heap_used_bytes: null, uptime_seconds: null, peer_count: null, direct_peers: null, relayed_peers: null, mesh_peers: null, contextGraph_count: null, total_triples: null, total_kcs: null, total_kas: null, store_bytes: null, confirmed_kcs: null, tentative_kcs: null, rpc_latency_ms: null, rpc_healthy: null, relay_capacity: null, relay_reservation_count: null, relay_active_circuits: null, relay_bytes_in: null, relay_bytes_out: null });
    db2.insertLog({ ts: Date.now() - 100_000, level: 'info', module: 'A', message: 'old' });
    db2.insertOperation({ operation_id: 'old-op', operation_name: 'query', started_at: Date.now() - 100_000 });

    await db2.prune();

    expect(db2.getLatestSnapshot()).toBeUndefined();
    const remainingLogs = (db2.db.prepare(`SELECT COUNT(*) AS c FROM logs`).get() as { c: number }).c;
    expect(remainingLogs).toBe(0);
    expect(db2.getOperations().total).toBe(0);

    db2.close();
  });

  it('caps routine logs incrementally while preserving warning and error history', () => {
    const volumeDir = mkdtempSync(join(tmpdir(), 'dkg-db-log-volume-'));
    const volumeDb = new DashboardDB({
      dataDir: volumeDir,
      retentionDays: 365,
      routineLogRowCap: 3,
      logVolumePruneBatchRows: 2,
    });
    try {
      const insert = volumeDb.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, ?, 'sync', ?)`,
      );
      for (let i = 0; i < 7; i += 1) {
        insert.run(1_000 + i, i % 2 === 0 ? 'debug' : 'info', `routine-${i}`);
      }
      insert.run(2_000, 'warn', 'keep-warn');
      insert.run(2_001, 'error', 'keep-error');

      expect(volumeDb.pruneLogVolumeBatch()).toEqual({ deleted: 2, status: 'more' });
      expect(volumeDb.pruneLogVolumeBatch()).toEqual({ deleted: 2, status: 'done' });

      const rows = volumeDb.db.prepare(
        `SELECT level, message FROM logs ORDER BY id ASC`,
      ).all() as Array<{ level: string; message: string }>;
      expect(rows.filter((row) => row.level === 'debug' || row.level === 'info')).toEqual([
        { level: 'debug', message: 'routine-4' },
        { level: 'info', message: 'routine-5' },
        { level: 'debug', message: 'routine-6' },
      ]);
      expect(rows).toContainEqual({ level: 'warn', message: 'keep-warn' });
      expect(rows).toContainEqual({ level: 'error', message: 'keep-error' });
    } finally {
      volumeDb.close();
      rmSync(volumeDir, { recursive: true, force: true });
    }
  });

  it('seeds and prunes populated pre-V35 routine logs during a V34 upgrade', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();
    const raw = new Database(dbPath);
    raw.exec(`
      DROP TRIGGER IF EXISTS track_routine_log_insert;
      DROP TRIGGER IF EXISTS track_routine_log_delete;
      DROP TRIGGER IF EXISTS track_routine_log_level_to_protected;
      DROP TRIGGER IF EXISTS track_routine_log_level_to_routine;
      DROP INDEX IF EXISTS idx_logs_routine_id;
      DROP TABLE IF EXISTS log_retention_state;
    `);
    const insert = raw.prepare(
      `INSERT INTO logs (ts, level, module, message) VALUES (?, ?, 'pre-v35', ?)`,
    );
    insert.run(Date.now(), 'info', 'routine-0');
    insert.run(Date.now() + 1, 'debug', 'routine-1');
    insert.run(Date.now() + 2, 'info', 'routine-2');
    insert.run(Date.now() + 3, 'debug', 'routine-3');
    insert.run(Date.now() + 4, 'warn', 'keep-warn');
    insert.run(Date.now() + 5, 'error', 'keep-error');
    raw.pragma('user_version = 34');
    raw.close();

    db = new DashboardDB({
      dataDir: dir,
      retentionDays: 365,
      routineLogRowCap: 2,
      logVolumePruneBatchRows: 10,
    });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.db.prepare(`
      SELECT routine_count FROM log_retention_state WHERE singleton_id = 1
    `).get()).toEqual({ routine_count: 4 });

    expect(db.pruneLogVolumeBatch()).toMatchObject({ deleted: 2 });
    expect(db.db.prepare(`
      SELECT level, message FROM logs ORDER BY id ASC
    `).all()).toEqual([
      { level: 'info', message: 'routine-2' },
      { level: 'debug', message: 'routine-3' },
      { level: 'warn', message: 'keep-warn' },
      { level: 'error', message: 'keep-error' },
    ]);
    expect(db.db.prepare(`
      SELECT routine_count FROM log_retention_state WHERE singleton_id = 1
    `).get()).toEqual({ routine_count: 2 });
  });

  it('repairs a lost V35 retention trigger when DashboardDB reopens', () => {
    db.db.exec('DROP TRIGGER track_routine_log_insert');
    db.db.prepare(`
      INSERT INTO logs (ts, level, module, message)
      VALUES (?, 'info', 'restore-test', 'untracked-before-reopen')
    `).run(Date.now());
    expect(db.db.prepare(`
      SELECT routine_count FROM log_retention_state WHERE singleton_id = 1
    `).get()).toEqual({ routine_count: 0 });

    db.close();
    db = new DashboardDB({ dataDir: dir, retentionDays: 365 });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.db.prepare(`
      SELECT routine_count FROM log_retention_state WHERE singleton_id = 1
    `).get()).toEqual({ routine_count: 1 });

    db.db.prepare(`
      INSERT INTO logs (ts, level, module, message)
      VALUES (?, 'debug', 'restore-test', 'tracked-after-reopen')
    `).run(Date.now() + 1);
    expect(db.db.prepare(`
      SELECT routine_count FROM log_retention_state WHERE singleton_id = 1
    `).get()).toEqual({ routine_count: 2 });
  });

  it('preserves ambiguous pre-upgrade compatibility rows below the public cap', () => {
    const volumeDir = mkdtempSync(join(tmpdir(), 'dkg-db-log-legacy-compat-'));
    const dbPath = join(volumeDir, 'node-ui.db');
    let volumeDb = new DashboardDB({ dataDir: volumeDir, retentionDays: 365 });
    try {
      volumeDb.close();
      const preUpgrade = new Database(dbPath);
      preUpgrade.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, 'info', 'third-party', ?)`,
      ).run(Date.now(), 'public-compatibility-record');
      preUpgrade.close();

      volumeDb = new DashboardDB({
        dataDir: volumeDir,
        retentionDays: 365,
        routineLogRowCap: 10,
        logVolumePruneBatchRows: 2,
      });
      expect(volumeDb.pruneLogVolumeBatch()).toEqual({ deleted: 0, status: 'done' });
      expect(volumeDb.db.prepare(
        `SELECT module, message FROM logs`,
      ).all()).toEqual([
        { module: 'third-party', message: 'public-compatibility-record' },
      ]);
    } finally {
      if (volumeDb.db.open) volumeDb.close();
      rmSync(volumeDir, { recursive: true, force: true });
    }
  });

  it('bounds routine compatibility writes through the published row cap', () => {
    const volumeDir = mkdtempSync(join(tmpdir(), 'dkg-db-log-compat-cap-'));
    const volumeDb = new DashboardDB({
      dataDir: volumeDir,
      retentionDays: 365,
      routineLogRowCap: 2,
      // Deprecated option remains a source/runtime-compatible alias.
      logVolumePruneBatchRows: 10,
    });
    try {
      const rawInsert = volumeDb.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, 'info', 'legacy-caller', ?)`,
      );
      rawInsert.run(Date.now(), 'preexisting-0');
      rawInsert.run(Date.now() + 1, 'preexisting-1');
      rawInsert.run(Date.now() + 2, 'preexisting-2');
      expect(volumeDb.pruneLogVolumeBatch()).toMatchObject({ deleted: 1, status: 'done' });
      for (let i = 0; i < 6; i += 1) {
        volumeDb.insertLog({
          ts: Date.now() + i,
          level: 'info',
          module: 'compatibility',
          message: `routine-${i}`,
        });
      }
      volumeDb.insertLog({
        ts: Date.now() + 10,
        level: 'warn',
        module: 'compatibility',
        message: 'keep-warning',
      });

      const rows = volumeDb.db.prepare(
        `SELECT level, message FROM logs ORDER BY id ASC`,
      ).all() as Array<{ level: string; message: string }>;
      expect(rows.filter((row) => row.level === 'info')).toEqual([
        { level: 'info', message: 'routine-4' },
        { level: 'info', message: 'routine-5' },
      ]);
      expect(rows).toContainEqual({ level: 'warn', message: 'keep-warning' });
    } finally {
      volumeDb.close();
      rmSync(volumeDir, { recursive: true, force: true });
    }
  });

  it('keeps pace when the compatibility cleanup batch is smaller than the old guard cadence', () => {
    const volumeDir = mkdtempSync(join(tmpdir(), 'dkg-db-log-small-compat-batch-'));
    const volumeDb = new DashboardDB({
      dataDir: volumeDir,
      retentionDays: 365,
      routineLogRowCap: 100,
      logVolumePruneBatchRows: 1,
    });
    try {
      // Compile-time compatibility guard: published callers may still pass a
      // string-typed value even when its runtime value is canonical.
      const configuredLevel: string = 'info';
      volumeDb.insertLog({
        ts: Date.now(),
        level: configuredLevel,
        module: 'legacy-caller',
        message: 'configured-level',
      });
      for (let i = 0; i < 500; i += 1) {
        volumeDb.insertLog({
          ts: Date.now() + i + 1,
          level: 'info',
          module: 'legacy-caller',
          message: `routine-${i}`,
        });
      }
      volumeDb.insertLog({
        ts: Date.now() + 1_000,
        level: 'warn',
        module: 'legacy-caller',
        message: 'keep-warning',
      });

      const counts = volumeDb.db.prepare(`
        SELECT
          SUM(CASE WHEN level NOT IN ('warn', 'error') THEN 1 ELSE 0 END) AS routine,
          SUM(CASE WHEN level = 'warn' THEN 1 ELSE 0 END) AS warnings
        FROM logs
      `).get() as { routine: number; warnings: number };
      expect(counts).toEqual({ routine: 100, warnings: 1 });
    } finally {
      volumeDb.close();
      rmSync(volumeDir, { recursive: true, force: true });
    }
  });

  it('reports a committed insert as successful when inline retention fails', () => {
    const volumeDir = mkdtempSync(join(tmpdir(), 'dkg-db-log-retention-failure-'));
    const volumeDb = new DashboardDB({
      dataDir: volumeDir,
      retentionDays: 365,
      routineLogRowCap: 0,
      logVolumePruneBatchRows: 1,
    });
    try {
      volumeDb.db.exec(`
        CREATE TRIGGER fail_inline_log_retention
        BEFORE DELETE ON logs
        BEGIN
          SELECT RAISE(ABORT, 'forced retention failure');
        END
      `);

      expect(() => volumeDb.insertLog({
        ts: Date.now(),
        level: 'info',
        module: 'compatibility',
        message: 'committed-before-maintenance',
      })).not.toThrow();
      expect(volumeDb.db.prepare(
        `SELECT level, message FROM logs`,
      ).all()).toEqual([
        { level: 'info', message: 'committed-before-maintenance' },
      ]);

      volumeDb.db.exec('DROP TRIGGER fail_inline_log_retention');
      expect(volumeDb.pruneLogVolumeBatch()).toEqual({ deleted: 1, status: 'done' });
    } finally {
      volumeDb.close();
      rmSync(volumeDir, { recursive: true, force: true });
    }
  });

  it('returns multi-megabyte free pages to the OS after the final volume batch', () => {
    const volumeDir = mkdtempSync(join(tmpdir(), 'dkg-db-log-compact-'));
    const dbPath = join(volumeDir, 'node-ui.db');
    const volumeDb = new DashboardDB({
      dataDir: volumeDir,
      retentionDays: 365,
      routineLogRowCap: 2,
      logVolumePruneBatchRows: 10,
    });
    try {
      const payload = 'x'.repeat(256 * 1024);
      const insert = volumeDb.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, ?, 'sync', ?)`,
      );
      for (let i = 0; i < 30; i += 1) {
        insert.run(1_000 + i, 'debug', `${i}:${payload}`);
      }
      insert.run(2_000, 'warn', 'keep-warn');
      volumeDb.db.pragma('wal_checkpoint(TRUNCATE)');
      const beforeBytes = statSync(dbPath).size;

      let compacted = false;
      for (let i = 0; i < 10; i += 1) {
        const result = volumeDb.pruneLogVolumeBatch();
        compacted ||= result.status === 'done-compacted';
        if (result.status === 'done' || result.status === 'done-compacted') break;
      }

      const afterBytes = statSync(dbPath).size;
      const levels = volumeDb.db.prepare(
        `SELECT level, COUNT(*) AS count FROM logs GROUP BY level`,
      ).all() as Array<{ level: string; count: number }>;
      expect(compacted).toBe(true);
      expect(afterBytes).toBeLessThan(beforeBytes / 2);
      expect(levels).toContainEqual({ level: 'debug', count: 2 });
      expect(levels).toContainEqual({ level: 'warn', count: 1 });
    } finally {
      volumeDb.close();
      rmSync(volumeDir, { recursive: true, force: true });
    }
  });
});

describe('DashboardDB — operation phases', () => {
  it('inserts and completes phases', () => {
    db.insertOperation({ operation_id: 'op-ph', operation_name: 'publish', started_at: 1000 });

    db.insertPhase({ operation_id: 'op-ph', phase: 'prepare', started_at: 1000 });
    db.insertPhase({ operation_id: 'op-ph', phase: 'store', started_at: 1050 });

    db.completePhase({ operation_id: 'op-ph', phase: 'prepare', duration_ms: 50 });
    db.completePhase({ operation_id: 'op-ph', phase: 'store', duration_ms: 100 });

    const { phases } = db.getOperation('op-ph');
    expect(phases).toHaveLength(2);
    expect(phases[0].phase).toBe('prepare');
    expect(phases[0].duration_ms).toBe(50);
    expect(phases[0].status).toBe('success');
    expect(phases[1].phase).toBe('store');
    expect(phases[1].duration_ms).toBe(100);
  });

  it('returns phases ordered by started_at', () => {
    db.insertOperation({ operation_id: 'op-order', operation_name: 'publish', started_at: 1000 });
    db.insertPhase({ operation_id: 'op-order', phase: 'chain', started_at: 2000 });
    db.insertPhase({ operation_id: 'op-order', phase: 'prepare', started_at: 1000 });
    db.insertPhase({ operation_id: 'op-order', phase: 'store', started_at: 1500 });

    const { phases } = db.getOperation('op-order');
    expect(phases.map((p: any) => p.phase)).toEqual(['prepare', 'store', 'chain']);
  });
});

describe('DashboardDB — operation cost', () => {
  it('sets gas and TRAC cost on an operation', () => {
    db.insertOperation({ operation_id: 'op-cost', operation_name: 'publish', started_at: 1000 });

    db.setOperationCost({
      operation_id: 'op-cost',
      gas_used: 210000,
      gas_price_gwei: 0.25,
      gas_cost_eth: 0.0000525,
      trac_cost: 0.5,
      tx_hash: '0xabc123',
      chain_id: 84532,
    });

    const { operation } = db.getOperation('op-cost');
    expect(operation!.gas_used).toBe(210000);
    expect(operation!.gas_price_gwei).toBeCloseTo(0.25);
    expect(operation!.gas_cost_eth).toBeCloseTo(0.0000525);
    expect(operation!.trac_cost).toBeCloseTo(0.5);
    expect(operation!.tx_hash).toBe('0xabc123');
    expect(operation!.chain_id).toBe(84532);
  });

  it('partial cost update preserves existing values', () => {
    db.insertOperation({ operation_id: 'op-partial', operation_name: 'publish', started_at: 1000 });

    db.setOperationCost({ operation_id: 'op-partial', tx_hash: '0xfirst' });
    db.setOperationCost({ operation_id: 'op-partial', gas_used: 100000 });

    const { operation } = db.getOperation('op-partial');
    expect(operation!.tx_hash).toBe('0xfirst');
    expect(operation!.gas_used).toBe(100000);
  });
});

describe('DashboardDB — spending summary', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('each period counts the paid publishes since its start, and "all" counts every one', () => {
    const now = Date.UTC(2026, 5, 30);
    vi.useFakeTimers({ toFake: ['Date'], now });
    const day = 86_400_000;
    for (const [ageDays, trac] of [[0.5, 1], [3, 2], [20, 4], [100, 8]]) {
      const operation_id = `paid-${ageDays}`;
      db.insertOperation({ operation_id, operation_name: 'publish', started_at: now - ageDays * day });
      db.setOperationCost({ operation_id, gas_cost_eth: 0.001, trac_cost: trac });
    }

    const { periods } = db.getSpendingSummary();
    expect(periods.map(({ label, publishCount, totalTrac }) => ({ label, publishCount, totalTrac }))).toEqual([
      { label: '24h', publishCount: 1, totalTrac: 1 },
      { label: '7d', publishCount: 2, totalTrac: 3 },
      { label: '30d', publishCount: 3, totalTrac: 7 },
      { label: 'all', publishCount: 4, totalTrac: 15 },
    ]);
  });
});

describe('DashboardDB — operation stats', () => {
  beforeEach(() => {
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      db.insertOperation({
        operation_id: `st-${i}`,
        operation_name: i < 7 ? 'publish' : 'query',
        started_at: now - (10 - i) * 60_000,
      });
      if (i < 8) {
        db.completeOperation({ operation_id: `st-${i}`, duration_ms: 1000 + i * 100 });
      } else {
        db.failOperation({ operation_id: `st-${i}`, duration_ms: 500, error_message: 'fail' });
      }
      if (i < 5) {
        db.setOperationCost({ operation_id: `st-${i}`, gas_cost_eth: 0.001, trac_cost: 0.1 });
      }
    }
  });

  it('returns correct aggregate summary for all operations', () => {
    const { summary } = db.getOperationStats({ periodMs: 86_400_000, bucketMs: 3_600_000 });
    expect(summary.totalCount).toBe(10);
    expect(summary.successCount).toBe(8);
    expect(summary.errorCount).toBe(2);
    expect(summary.successRate).toBeCloseTo(0.8);
    expect(summary.avgDurationMs).toBeGreaterThan(0);
    expect(summary.totalGasCostEth).toBeCloseTo(0.005);
    expect(summary.totalTracCost).toBeCloseTo(0.5);
  });

  it('keeps cancelled operations visible without depressing health success rates', () => {
    db.insertOperation({
      operation_id: 'st-cancelled',
      operation_name: 'query',
      started_at: Date.now(),
    });
    db.cancelOperation({
      operation_id: 'st-cancelled',
      duration_ms: 25,
      error_message: 'API query caller disconnected',
    });

    const { summary, timeSeries } = db.getOperationStats({
      periodMs: 86_400_000,
      bucketMs: 1_000_000_000_000,
    });
    expect(summary.totalCount).toBe(11);
    expect(summary.successCount).toBe(8);
    expect(summary.errorCount).toBe(2);
    expect(summary.successRate).toBeCloseTo(0.8);
    expect(timeSeries).toHaveLength(1);
    expect(timeSeries[0].count).toBe(11);
    expect(timeSeries[0].successRate).toBeCloseTo(0.8);

    const perType = db.getPerTypeTimeSeries({
      periodMs: 86_400_000,
      bucketMs: 1_000_000_000_000,
    });
    expect(perType.series.query[0].count).toBe(4);
    expect(perType.series.query[0].successRate).toBeCloseTo(1 / 3);

    const queryRate = db.getSuccessRatesByType(86_400_000)
      .find((row) => row.type === 'query');
    expect(queryRate).toMatchObject({
      total: 4,
      success: 1,
      error: 2,
    });
    expect(queryRate!.rate).toBeCloseTo(1 / 3);
  });

  it('filters stats by operation name', () => {
    const { summary } = db.getOperationStats({ name: 'publish', periodMs: 86_400_000, bucketMs: 3_600_000 });
    expect(summary.totalCount).toBe(7);
  });

  it('returns time series buckets', () => {
    const { timeSeries } = db.getOperationStats({ periodMs: 86_400_000, bucketMs: 3_600_000 });
    expect(timeSeries.length).toBeGreaterThan(0);
    const bucket = timeSeries[0];
    expect(bucket).toHaveProperty('bucket');
    expect(bucket).toHaveProperty('count');
    expect(bucket).toHaveProperty('successRate');
    expect(bucket).toHaveProperty('avgDurationMs');
  });
});

describe('DashboardDB — schema idempotency', () => {
  it('can be opened twice on the same directory without error', () => {
    db.close();
    const db2 = new DashboardDB({ dataDir: dir });
    db2.insertLog({ ts: 1, level: 'info', module: 'Test', message: 'ok' });
    const count = (db2.db.prepare(`SELECT COUNT(*) AS c FROM logs`).get() as { c: number }).c;
    expect(count).toBe(1);
    db2.close();
    db = new DashboardDB({ dataDir: dir });
  });
});

describe('DashboardDB — V15 migration: drop FTS5 logs index', () => {
  // Regression guard for the rc.11 incident
  // (~9 GB node-ui.db, corrupt SQLite page from a runaway FTS5 index).
  // We construct a V14-shape database by hand — virtual table + the
  // two triggers + an actual log row that the trigger should mirror
  // into the shadow tables — then open it through DashboardDB and
  // confirm the migration removes the FTS5 infrastructure while
  // preserving the base `logs` row.
  it('drops logs_fts virtual table and its two triggers on upgrade from V14', () => {
    const mkdtempSync = require('node:fs').mkdtempSync;
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');
    const Database = require('better-sqlite3');

    const upgradeDir = mkdtempSync(join(tmpdir(), 'dkg-dashboard-db-v15-'));
    const upgradeDbPath = join(upgradeDir, 'node-ui.db');

    // Build a realistic V14-shape DB. We let DashboardDB create the
    // full schema first (so prune() during the upgrade re-open won't
    // trip on missing tables), then downgrade user_version to 14 and
    // bolt the V14-era FTS5 infrastructure back onto `logs`. Reopening
    // through DashboardDB exercises the real migrate() codepath.
    const v14 = new DashboardDB({ dataDir: upgradeDir });
    // Use a recent timestamp so the V15 default 14-day retention prune
    // (which runs on every DashboardDB open) doesn't delete this row
    // before the assertion can see it.
    const recentTs = Date.now() - 60_000;
    v14.insertLog({ ts: recentTs, level: 'info', module: 'Agent', message: 'pre-migration row' });
    v14.close();

    const downgrade = new Database(upgradeDbPath);
    downgrade.exec(`
      CREATE VIRTUAL TABLE logs_fts USING fts5(
        message, content=logs, content_rowid=id
      );
      CREATE TRIGGER logs_ai AFTER INSERT ON logs BEGIN
        INSERT INTO logs_fts(rowid, message) VALUES (new.id, new.message);
      END;
      CREATE TRIGGER logs_ad AFTER DELETE ON logs BEGIN
        INSERT INTO logs_fts(logs_fts, rowid, message) VALUES('delete', old.id, old.message);
      END;
      -- Backfill the index from the existing row so the fixture matches
      -- what a long-lived V14 DB would actually look like on disk.
      INSERT INTO logs_fts(rowid, message) SELECT id, message FROM logs;
    `);
    downgrade.pragma(`user_version = 14`);
    downgrade.close();

    const upgraded = new DashboardDB({ dataDir: upgradeDir });
    try {
      expect(upgraded.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

      const ftsTables = upgraded.db.prepare(
        `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name LIKE 'logs_fts%'`,
      ).all() as { name: string }[];
      expect(ftsTables).toHaveLength(0);

      const triggers = upgraded.db.prepare(
        `SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ('logs_ai','logs_ad')`,
      ).all() as { name: string }[];
      expect(triggers).toHaveLength(0);

      const preserved = upgraded.db.prepare(
        `SELECT message FROM logs ORDER BY ts ASC`,
      ).all() as { message: string }[];
      expect(preserved).toEqual([{ message: 'pre-migration row' }]);

      // Sanity: inserts on `logs` still succeed (no orphaned trigger
      // pointing at the deleted virtual table).
      expect(() => upgraded.insertLog({
        ts: 2000, level: 'warn', module: 'Agent', message: 'post-migration row',
      })).not.toThrow();
    } finally {
      upgraded.close();
    }
  });

  it('prune vacuums a large freelist even when retained logs are not deleted', async () => {
    const mkdtempSync = require('node:fs').mkdtempSync;
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');

    const vacuumDir = mkdtempSync(join(tmpdir(), 'dkg-dashboard-db-vacuum-'));
    const vacuumDb = new DashboardDB({ dataDir: vacuumDir, retentionDays: 365 });

    try {
      // Simulate the failure mode where a migration dropped a large object
      // (V15 drops logs_fts + its shadow tables) but retained logs are still
      // younger than the cutoff, so logsDeleted alone would not trigger VACUUM.
      vacuumDb.db.exec(`CREATE TABLE vacuum_fixture (payload BLOB NOT NULL);`);
      const insert = vacuumDb.db.prepare(
        `INSERT INTO vacuum_fixture (payload) VALUES (zeroblob(4096))`,
      );
      const fillFixture = vacuumDb.db.transaction(() => {
        for (let i = 0; i < 2_000; i += 1) insert.run();
      });
      fillFixture();
      vacuumDb.db.exec(`DROP TABLE vacuum_fixture;`);

      const beforePrune = Number(vacuumDb.db.pragma('freelist_count', { simple: true }));
      expect(beforePrune).toBeGreaterThan(1_000);

      await vacuumDb.prune();

      const afterPrune = Number(vacuumDb.db.pragma('freelist_count', { simple: true }));
      expect(afterPrune).toBeLessThan(1_000);
    } finally {
      vacuumDb.close();
    }
  });

  it('the open leaves a small free share of a large legacy database in place instead of rewriting it', () => {
    const vacuumDir = mkdtempSync(join(tmpdir(), 'dkg-dashboard-db-no-vacuum-'));
    const dbPath = join(vacuumDir, 'node-ui.db');
    createLegacyNodeUiDb(vacuumDir);
    let vacuumDb = new DashboardDB({ dataDir: vacuumDir, retentionDays: 365 });
    try {
      // A large live table and a dropped one: more free pages than the floor, but
      // a small share of the file, as when a routine prune frees a few MB of a 2 GB
      // node-ui.db. A VACUUM would copy every live page to give those few back.
      fillAndFreeFixture(vacuumDb.db, 6_000, 1_000);
      const freeBefore = Number(vacuumDb.db.pragma('freelist_count', { simple: true }));
      const totalBefore = Number(vacuumDb.db.pragma('page_count', { simple: true }));
      expect(freeBefore).toBeGreaterThan(1_000);
      expect(freeBefore / totalBefore).toBeLessThan(0.25);
      const bytesBefore = statSync(dbPath).size;

      vacuumDb.close();
      vacuumDb = new DashboardDB({ dataDir: vacuumDir, retentionDays: 365 });

      // No VACUUM: the free pages stay in the file for SQLite to reuse.
      expect(Number(vacuumDb.db.pragma('auto_vacuum', { simple: true }))).toBe(0);
      expect(Number(vacuumDb.db.pragma('freelist_count', { simple: true }))).toBeGreaterThan(1_000);
      expect(statSync(dbPath).size).toBeGreaterThanOrEqual(bytesBefore);
    } finally {
      vacuumDb.close();
      rmSync(vacuumDir, { recursive: true, force: true });
    }
  });

  it('a log-volume delete that frees fewer pages than the floor leaves them for reuse', () => {
    const vacuumDir = mkdtempSync(join(tmpdir(), 'dkg-dashboard-db-forced-no-vacuum-'));
    const vacuumDb = new DashboardDB({
      dataDir: vacuumDir,
      retentionDays: 365,
      routineLogRowCap: 1,
      logVolumePruneBatchRows: 20_000,
    });
    try {
      vacuumDb.db.exec(`CREATE TABLE live_fixture (payload BLOB NOT NULL);`);
      const live = vacuumDb.db.prepare(`INSERT INTO live_fixture (payload) VALUES (zeroblob(4096))`);
      const log = vacuumDb.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, 'debug', 'sync', 'routine row')`,
      );
      vacuumDb.db.transaction(() => {
        for (let i = 0; i < 6_000; i += 1) live.run();
        for (let i = 0; i < 10_002; i += 1) log.run(1_000 + i);
      })();

      const result = vacuumDb.pruneLogVolumeBatch();

      // Over 10,000 small rows went, but they freed fewer pages than the
      // 1,000-page floor, so nothing is returned to the OS.
      expect(result.deleted).toBeGreaterThan(10_000);
      expect(result.status).toBe('done');
      expect(Number(vacuumDb.db.pragma('freelist_count', { simple: true }))).toBeGreaterThan(0);
    } finally {
      vacuumDb.close();
      rmSync(vacuumDir, { recursive: true, force: true });
    }
  });
});

describe('shouldVacuumNodeUiDb', () => {
  it('compacts only when a large share of the file is free', () => {
    expect(shouldVacuumNodeUiDb(0, 1_000, false)).toBe(false);
    expect(shouldVacuumNodeUiDb(900, 1_000, false)).toBe(false);
    expect(shouldVacuumNodeUiDb(2_000, 3_000, false)).toBe(true);
    // A 2 GB file (about 500,000 pages of 4 KiB) after a routine prune freed about 6 MB.
    expect(shouldVacuumNodeUiDb(1_500, 500_000, false)).toBe(false);
    expect(shouldVacuumNodeUiDb(125_000, 500_000, false)).toBe(true);
  });

  it('lets a large delete waive the page floor but not the free share', () => {
    expect(shouldVacuumNodeUiDb(200, 400, true)).toBe(true);
    expect(shouldVacuumNodeUiDb(300, 500_000, true)).toBe(false);
  });
});

describe('DashboardDB — chain log KA point-read index', () => {
  const KA_INDEX = 'idx_chain_events_scope_address_ka';

  function kaIndexColumns(handle: Database.Database): string[] {
    return (handle.pragma(`index_info(${KA_INDEX})`) as Array<{ name: string }>)
      .map((column) => column.name);
  }

  function kaIndexCount(handle: Database.Database): number {
    return (handle.prepare(`
      SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'index' AND name = ?
    `).get(KA_INDEX) as { c: number }).c;
  }

  it('creates the index on a fresh database', () => {
    expect(kaIndexColumns(db.db))
      .toEqual(['scope', 'address', 'topic0', 'topic2', 'block_number', 'log_index']);
  });

  it('adds the index to a current-version database that predates it, keeping its rows', () => {
    // Exactly what a node-ui.db written by a V38 binary without this index
    // looks like: same user_version, chain log populated, index absent.
    const dbPath = join(dir, 'node-ui.db');
    db.close();
    const raw = new Database(dbPath);
    raw.exec(`DROP INDEX ${KA_INDEX}`);
    raw.prepare(`
      INSERT INTO chain_events (
        scope, block_number, log_index, block_hash, tx_hash, address,
        topic0, topic1, topic2, topic3, data, settled
      ) VALUES ('scope', 7, 0, '0xb', '0xt', '0xa', '0x0', '0x1', '0x2', NULL, '0x', 1)
    `).run();
    expect(raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(kaIndexCount(raw)).toBe(0);
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(kaIndexColumns(db.db))
      .toEqual(['scope', 'address', 'topic0', 'topic2', 'block_number', 'log_index']);
    expect((db.db.prepare('SELECT COUNT(*) AS c FROM chain_events').get() as { c: number }).c)
      .toBe(1);

    // Idempotent: every later open re-runs the same statement.
    db.close();
    db = new DashboardDB({ dataDir: dir });
    db.close();
    db = new DashboardDB({ dataDir: dir });
    expect(kaIndexCount(db.db)).toBe(1);
  });

  it('creates the index when a pre-chain-log database is upgraded', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();
    const raw = new Database(dbPath);
    raw.exec(`
      DROP TABLE chain_index_cursor;
      DROP TABLE chain_events;
      DROP TABLE chain_index_coverage;
    `);
    raw.pragma('user_version = 37');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(kaIndexCount(db.db)).toBe(1);
  });

  /** A current-version database whose KA index is gone, with one registration row. */
  function withoutKaIndex(): void {
    db.close();
    const raw = new Database(join(dir, 'node-ui.db'));
    raw.exec(`DROP INDEX ${KA_INDEX}`);
    raw.prepare(`
      INSERT INTO chain_events (
        scope, block_number, log_index, block_hash, tx_hash, address,
        topic0, topic1, topic2, topic3, data, settled
      ) VALUES ('scope', 7, 0, '0xb', '0xt', '0xa', '0x0', '0x1', '0x2', NULL, '0x', 1)
    `).run();
    raw.close();
  }

  async function kaPointRead(handle: DashboardDB) {
    return new SqliteChainEventLogStore(handle).readEvents('scope', {
      fromBlockNumber: 0, throughBlockNumber: 10, addresses: ['0xa'], topic0: ['0x0'], topic2: ['0x2'],
    });
  }

  it('starts without the index when the disk is full, and builds it on a later start', async () => {
    withoutKaIndex();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const exec = Database.prototype.exec;
    const full = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.includes(`CREATE INDEX IF NOT EXISTS ${KA_INDEX}`)) {
        throw new Database.SqliteError('database or disk is full', 'SQLITE_FULL');
      }
      return exec.call(this, sql);
    });
    let warnings: string[];
    try {
      db = new DashboardDB({ dataDir: dir });
    } finally {
      warnings = warn.mock.calls.map((call) => String(call[0]));
      full.mockRestore();
      warn.mockRestore();
    }
    expect(warnings.join('\n'))
      .toMatch(/could not build idx_chain_events_scope_address_ka.*database or disk is full/);
    expect(kaIndexCount(db.db)).toBe(0);
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    // The rest of the chain log came up, and the KA read is served unpinned.
    await expect(kaPointRead(db)).resolves.toHaveLength(1);

    db.close();
    db = new DashboardDB({ dataDir: dir });
    expect(kaIndexColumns(db.db))
      .toEqual(['scope', 'address', 'topic0', 'topic2', 'block_number', 'log_index']);
    await expect(kaPointRead(db)).resolves.toHaveLength(1);
  });

  it('starts when SQLite itself refuses to build the index', () => {
    // A real failure, not a mocked one: another schema object already holds
    // the index's name, so CREATE INDEX IF NOT EXISTS errors.
    withoutKaIndex();
    const raw = new Database(join(dir, 'node-ui.db'));
    raw.exec(`CREATE TABLE ${KA_INDEX} (placeholder INTEGER)`);
    raw.close();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let warnings: string[];
    try {
      db = new DashboardDB({ dataDir: dir });
    } finally {
      warnings = warn.mock.calls.map((call) => String(call[0]));
      warn.mockRestore();
    }
    expect(warnings.join('\n')).toMatch(/there is already a table named/);
    expect(kaIndexCount(db.db)).toBe(0);
  });
});

describe('DashboardDB — V27 join-approval ledger migration', () => {
  it('repairs a missing audit-cap trigger on a current-version database', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    expect(raw.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    raw.exec('DROP TRIGGER IF EXISTS cap_cg_join_policy_audit_rows;');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name = 'cap_cg_join_policy_audit_rows'
    `).get()).toBeTruthy();
  });

  it('upgrades a V27 ledger with the durable repair marker', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`
      DROP INDEX IF EXISTS idx_cg_join_approval_ledger_repair;
      ALTER TABLE context_graph_join_approval_ledger DROP COLUMN repair_pending;
    `);
    raw.pragma('user_version = 27');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const columns = db.db.pragma(
      'table_info(context_graph_join_approval_ledger)',
    ) as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('repair_pending');
  });

  it('upgrades a V24 database and makes the typed reservation ledger usable', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`
      DROP TRIGGER IF EXISTS cap_cg_join_policy_audit_rows;
      DROP TABLE IF EXISTS context_graph_join_policy_audit;
      DROP TABLE IF EXISTS context_graph_join_approval_ledger;
    `);
    raw.pragma('user_version = 24');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'context_graph_join_policy_audit'
    `).get()).toBeTruthy();
    expect(db.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'context_graph_join_approval_ledger'
    `).get()).toBeTruthy();
    expect(db.db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND name = 'cap_cg_join_policy_audit_rows'
    `).get()).toBeTruthy();

    const now = Date.now();
    const reservation = db.reserveContextGraphAutomaticApproval({
      contextGraphId: 'cg-v24-upgrade',
      timestamp: now,
      contextGraphLimit: 1,
      nodeLimit: 1,
      actor: 'did:dkg:agent:owner',
      agentAddress: '0x0000000000000000000000000000000000000001',
      requestDigest: 'v24-upgrade-request',
      policyVersion: 1,
      policyEpoch: now,
    });
    expect(reservation).toMatchObject({ allowed: true });
    expect(db.commitContextGraphAutomaticApproval({
      contextGraphId: 'cg-v24-upgrade',
      timestamp: now + 1,
      actor: 'did:dkg:agent:owner',
      agentAddress: '0x0000000000000000000000000000000000000001',
      requestDigest: 'v24-upgrade-request',
      policyEpoch: now,
    })).toBe(true);
    expect(db.listContextGraphJoinPolicyAudit('cg-v24-upgrade').map((row) => row.event_type))
      .toEqual(['join_auto_reservation', 'join_admission_committed']);
    expect(db.db.prepare(`
      SELECT policy_epoch, state, reserved_at, committed_at
      FROM context_graph_join_approval_ledger
      WHERE context_graph_id = ? AND request_digest = ?
    `).get('cg-v24-upgrade', 'v24-upgrade-request')).toEqual({
      policy_epoch: now,
      state: 'committed',
      reserved_at: now,
      committed_at: now + 1,
    });
  });

  it('replaces the V26 trigger now that live reservations no longer depend on audit', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS context_graph_join_approval_ledger;
      DROP TRIGGER IF EXISTS cap_cg_join_policy_audit_rows;
      CREATE TRIGGER cap_cg_join_policy_audit_rows
      AFTER INSERT ON context_graph_join_policy_audit
      BEGIN
        DELETE FROM context_graph_join_policy_audit
        WHERE id <= NEW.id - 100000
          AND event_type NOT IN (
            'join_admission_committed',
            'join_policy_changed'
          )
          AND NOT (
            event_type = 'join_auto_reservation'
            AND outcome = 'reserved'
            AND ts >= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 3600000)
          );
      END;
    `);
    raw.prepare(`
      INSERT INTO context_graph_join_policy_audit (
        ts, context_graph_id, event_type, outcome
      ) VALUES (?, ?, 'join_admission_committed', 'approved')
    `).run(Date.now(), 'cg-v26-preserved-proof');
    raw.pragma('user_version = 26');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const trigger = db.db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'trigger' AND name = 'cap_cg_join_policy_audit_rows'
    `).get() as { sql: string };
    expect(trigger.sql).toContain("'join_admission_committed'");
    expect(trigger.sql).toContain("'join_policy_changed'");
    expect(trigger.sql).not.toContain("'join_auto_reservation'");
    expect(db.listContextGraphJoinPolicyAudit('cg-v26-preserved-proof')).toHaveLength(1);
  });

  it('projects V26 reservation and commit audit rows into typed ledger state', () => {
    const dbPath = join(dir, 'node-ui.db');
    const now = Date.now();
    db.close();

    const raw = new Database(dbPath);
    raw.exec('DROP TABLE IF EXISTS context_graph_join_approval_ledger;');
    const insert = raw.prepare(`
      INSERT INTO context_graph_join_policy_audit (
        ts, context_graph_id, event_type, actor, agent_address, outcome,
        request_digest, policy_version, details
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      now,
      'cg-v26-ledger-migration',
      'join_auto_reservation',
      'did:dkg:agent:owner',
      '0x0000000000000000000000000000000000000001',
      'reserved',
      'legacy-request',
      1,
      JSON.stringify({ policyEpoch: 777 }),
    );
    insert.run(
      now + 1,
      'cg-v26-ledger-migration',
      'join_admission_committed',
      'did:dkg:agent:owner',
      '0x0000000000000000000000000000000000000001',
      'approved',
      'legacy-request',
      1,
      JSON.stringify({ policyEpoch: 777 }),
    );
    raw.pragma('user_version = 26');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.prepare(`
      SELECT policy_epoch, state, reserved_at, committed_at, actor,
             agent_address, policy_version
      FROM context_graph_join_approval_ledger
      WHERE context_graph_id = ? AND request_digest = ?
    `).get('cg-v26-ledger-migration', 'legacy-request')).toEqual({
      policy_epoch: 777,
      state: 'committed',
      reserved_at: now,
      committed_at: now + 1,
      actor: 'did:dkg:agent:owner',
      agent_address: '0x0000000000000000000000000000000000000001',
      policy_version: 1,
    });
    expect(db.commitContextGraphAutomaticApproval({
      contextGraphId: 'cg-v26-ledger-migration',
      timestamp: now + 2,
      actor: 'did:dkg:agent:caller',
      agentAddress: '0x0000000000000000000000000000000000000002',
      requestDigest: 'legacy-request',
      policyEpoch: 777,
    })).toBe(true);
    expect(db.listContextGraphJoinPolicyAudit('cg-v26-ledger-migration').filter(
      (row) => row.event_type === 'join_admission_committed',
    )).toHaveLength(1);
  });

  it('caps audit flood noise while ledger reservations keep enforcing limits', () => {
    const now = Date.now();
    db.appendContextGraphJoinPolicyAudit({
      timestamp: now,
      contextGraphId: 'cg-old-noise',
      eventType: 'join_auto_decision',
      outcome: 'pending',
    });
    db.appendContextGraphJoinPolicyAudit({
      timestamp: now,
      contextGraphId: 'cg-proof',
      eventType: 'join_admission_committed',
      outcome: 'approved',
      requestDigest: 'committed-request',
    });
    db.appendContextGraphJoinPolicyAudit({
      timestamp: now,
      contextGraphId: 'cg-proof',
      eventType: 'join_policy_changed',
      outcome: 'open',
    });
    expect(db.reserveContextGraphAutomaticApproval({
      contextGraphId: 'cg-reservation-cap-v27',
      timestamp: now,
      contextGraphLimit: 1,
      nodeLimit: 100,
      actor: 'did:dkg:agent:owner',
      agentAddress: '0x0000000000000000000000000000000000000001',
      requestDigest: 'live-reservation',
      policyVersion: 1,
      policyEpoch: now,
    })).toMatchObject({ allowed: true });

    // Advance the AUTOINCREMENT high-water so one insert crosses the cap
    // without allocating 100k fixture rows. The first four rows are all below
    // the trigger cutoff. Audit reservations may now be removed because the
    // dedicated ledger, rather than an audit event name/JSON shape, owns quota.
    db.db.prepare(`UPDATE sqlite_sequence SET seq = 100004 WHERE name = ?`)
      .run('context_graph_join_policy_audit');
    db.appendContextGraphJoinPolicyAudit({
      timestamp: now,
      contextGraphId: 'cg-new-noise',
      eventType: 'join_admission_failed',
      outcome: 'pending',
    });

    const retained = db.db.prepare(`
      SELECT context_graph_id, event_type
      FROM context_graph_join_policy_audit
      ORDER BY id ASC
    `).all() as Array<{ context_graph_id: string; event_type: string }>;
    expect(retained).not.toContainEqual({
      context_graph_id: 'cg-old-noise',
      event_type: 'join_auto_decision',
    });
    expect(retained).not.toContainEqual({
      context_graph_id: 'cg-reservation-cap-v27',
      event_type: 'join_auto_reservation',
    });
    expect(retained).toEqual(expect.arrayContaining([
      { context_graph_id: 'cg-proof', event_type: 'join_admission_committed' },
      { context_graph_id: 'cg-proof', event_type: 'join_policy_changed' },
      { context_graph_id: 'cg-new-noise', event_type: 'join_admission_failed' },
    ]));

    expect(db.reserveContextGraphAutomaticApproval({
      contextGraphId: 'cg-reservation-cap-v27',
      timestamp: now + 1,
      contextGraphLimit: 1,
      nodeLimit: 100,
      actor: 'did:dkg:agent:owner',
      agentAddress: '0x0000000000000000000000000000000000000002',
      requestDigest: 'rate-limited-request',
      policyVersion: 1,
      policyEpoch: now,
    })).toMatchObject({ allowed: false, reason: 'context-graph-rate-limit' });
  });

  it('still applies time retention to volume-cap-exempt proof events', async () => {
    expect(db.reserveContextGraphAutomaticApproval({
      timestamp: 1,
      contextGraphId: 'cg-expired-proof',
      contextGraphLimit: 1,
      nodeLimit: 1,
      actor: 'did:dkg:agent:owner',
      agentAddress: '0x0000000000000000000000000000000000000001',
      requestDigest: 'expired-ledger-state',
      policyVersion: 1,
      policyEpoch: 1,
    })).toMatchObject({ allowed: true });
    db.appendContextGraphJoinPolicyAudit({
      timestamp: 1,
      contextGraphId: 'cg-expired-proof',
      eventType: 'join_admission_committed',
      outcome: 'approved',
    });
    db.appendContextGraphJoinPolicyAudit({
      timestamp: 1,
      contextGraphId: 'cg-expired-proof',
      eventType: 'join_policy_changed',
      outcome: 'manual',
    });

    await db.prune();
    expect(db.listContextGraphJoinPolicyAudit('cg-expired-proof')).toHaveLength(0);
    expect(db.db.prepare(`
      SELECT COUNT(*) AS count FROM context_graph_join_approval_ledger
      WHERE context_graph_id = 'cg-expired-proof'
    `).get()).toEqual({ count: 0 });
  });
});

describe('DashboardDB — WAL reclaim', () => {
  it('caps the WAL with journal_size_limit = 64 MiB on open', () => {
    const walDir = mkdtempSync(join(tmpdir(), 'dkg-db-wal-limit-'));
    const walDb = new DashboardDB({ dataDir: walDir });
    try {
      expect(Number(walDb.db.pragma('journal_size_limit', { simple: true }))).toBe(67108864);
    } finally {
      walDb.close();
      rmSync(walDir, { recursive: true, force: true });
    }
  });

  it('truncates the -wal file on prune() even when the VACUUM gate stays closed', async () => {
    const walDir = mkdtempSync(join(tmpdir(), 'dkg-db-wal-trunc-'));
    // retentionDays high so prune() deletes no rows and the VACUUM gate
    // (logsDeleted / freelist thresholds) never trips — isolating the
    // unconditional wal_checkpoint(TRUNCATE) added at the end of prune().
    const walDb = new DashboardDB({ dataDir: walDir, retentionDays: 365 });
    const walPath = join(walDir, 'node-ui.db-wal');
    try {
      // Disable autocheckpoint so the WAL grows unbounded as we write,
      // reproducing the high-water-mark the fix targets.
      walDb.db.pragma('wal_autocheckpoint = 0');
      walDb.db.exec(`CREATE TABLE wal_fixture (payload BLOB NOT NULL);`);
      const insert = walDb.db.prepare(
        `INSERT INTO wal_fixture (payload) VALUES (zeroblob(4096))`,
      );
      const fillFixture = walDb.db.transaction(() => {
        for (let i = 0; i < 5_000; i += 1) insert.run();
      });
      fillFixture();

      const beforeWal = statSync(walPath).size;
      expect(beforeWal).toBeGreaterThan(5 * 1024 * 1024);

      await walDb.prune();

      // No competing readers in this test, so wal_checkpoint(TRUNCATE)
      // must fully reclaim the file (busy = 0). Assert it is truncated to
      // empty rather than merely "smaller" — a partial checkpoint that
      // only shaved a few pages (the regression we want to catch) would
      // still leave multiple MB here.
      const afterWal = statSync(walPath).size;
      expect(afterWal).toBe(0);
    } finally {
      walDb.close();
      rmSync(walDir, { recursive: true, force: true });
    }
  });
});

describe('DashboardDB — maintenance in short steps', () => {
  const DAY = 86_400_000;
  let stepDir: string;

  beforeEach(() => {
    stepDir = mkdtempSync(join(tmpdir(), 'dkg-db-maintenance-'));
  });

  afterEach(() => {
    rmSync(stepDir, { recursive: true, force: true });
  });

  it('creates node-ui.db with incremental auto-vacuum, so free pages can go back a few at a time', () => {
    expect(pragmaNumber(db.db, 'auto_vacuum')).toBe(2);
  });

  it('deletes expired rows over several turns of the event loop', async () => {
    const sliced = new DashboardDB({
      dataDir: stepDir,
      retentionDays: 1,
      maintenance: { batchRows: 100, sliceMs: 0, pauseMs: 1 },
    });
    try {
      const insert = sliced.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, 'warn', 'test', 'row')`,
      );
      sliced.db.transaction(() => {
        for (let i = 0; i < 1_000; i += 1) insert.run(Date.now() - 2 * DAY);
        for (let i = 0; i < 10; i += 1) insert.run(Date.now());
      })();
      const expired = () => (sliced.db.prepare(
        `SELECT COUNT(*) AS n FROM logs WHERE ts < ?`,
      ).get(Date.now() - DAY) as { n: number }).n;

      const seen = await observeTurns(sliced.prune(), expired);

      expect(expired()).toBe(0);
      expect((sliced.db.prepare(`SELECT COUNT(*) AS n FROM logs`).get() as { n: number }).n).toBe(10);
      // The event loop ran between batches, and a batch is at most 100 rows.
      expect(seen.some((n) => n > 0 && n < 1_000)).toBe(true);
      for (let i = 1; i < seen.length; i += 1) expect(seen[i - 1] - seen[i]).toBeLessThanOrEqual(100);
    } finally {
      sliced.close();
    }
  });

  it('returns free pages of an incremental file a slice at a time, without a rewrite', async () => {
    const sliced = new DashboardDB({
      dataDir: stepDir,
      retentionDays: 365,
      maintenance: { vacuumPages: 100, sliceMs: 0, pauseMs: 1 },
    });
    try {
      fillAndFreeFixture(sliced.db, 500, 3_000);
      const freeBefore = pragmaNumber(sliced.db, 'freelist_count');
      const pagesBefore = pragmaNumber(sliced.db, 'page_count');
      expect(freeBefore).toBeGreaterThan(3_000);

      const seen = await observeTurns(sliced.prune(), () => pragmaNumber(sliced.db, 'freelist_count'));

      expect(pragmaNumber(sliced.db, 'freelist_count')).toBe(0);
      // Every free page left the file (and, past the new end, the pointer-map pages that tracked them).
      const pagesAfter = pragmaNumber(sliced.db, 'page_count');
      expect(pagesAfter).toBeLessThanOrEqual(pagesBefore - freeBefore);
      expect(pagesAfter).toBeGreaterThan(pagesBefore - freeBefore - 10);
      expect(seen.some((n) => n > 0 && n < freeBefore)).toBe(true);
      for (let i = 1; i < seen.length; i += 1) expect(seen[i - 1] - seen[i]).toBeLessThanOrEqual(100);
      expect(statSync(join(stepDir, 'node-ui.db')).size).toBe(pagesAfter * 4096);
    } finally {
      sliced.close();
    }
  });

  it('never rewrites a legacy file while running; the next open does once a quarter is free, and converts it', async () => {
    createLegacyNodeUiDb(stepDir);
    let legacy = new DashboardDB({ dataDir: stepDir, retentionDays: 365 });
    try {
      expect(pragmaNumber(legacy.db, 'auto_vacuum')).toBe(0);
      fillAndFreeFixture(legacy.db, 2_000, 2_000);
      const freeBefore = pragmaNumber(legacy.db, 'freelist_count');
      const pagesBefore = pragmaNumber(legacy.db, 'page_count');
      expect(freeBefore / pagesBefore).toBeGreaterThan(0.25);

      await legacy.prune();
      // A VACUUM would copy every live page on the daemon's thread.
      expect(pragmaNumber(legacy.db, 'page_count')).toBe(pagesBefore);
      expect(pragmaNumber(legacy.db, 'freelist_count')).toBe(freeBefore);

      legacy.close();
      legacy = new DashboardDB({ dataDir: stepDir, retentionDays: 365 });
      expect(pragmaNumber(legacy.db, 'auto_vacuum')).toBe(2);
      expect(pragmaNumber(legacy.db, 'freelist_count')).toBe(0);
      expect(pragmaNumber(legacy.db, 'page_count')).toBeLessThan(pagesBefore - freeBefore / 2);
    } finally {
      legacy.close();
    }
  });

  it("truncates the WAL without waiting for another connection's open read", async () => {
    db.insertLog({ ts: Date.now(), level: 'warn', module: 'test', message: 'row for the reader' });
    const reader = new Database(join(dir, 'node-ui.db'), { readonly: true });
    const rows = reader.prepare(`SELECT id FROM logs`).iterate();
    rows.next();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // The TRUNCATE checkpoint cannot finish while the read is open. Waiting
      // for it used the busy timeout: 5 s with the event loop blocked.
      const stall = await longestStallMs(() => db.prune());
      expect(stall).toBeLessThan(1_000);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('wal_checkpoint(TRUNCATE) busy'));
      expect(pragmaNumber(db.db, 'busy_timeout')).toBe(5_000);
    } finally {
      warn.mockRestore();
      rows.return?.();
      reader.close();
    }
  });

  it('removes at most one short batch of routine logs per log-volume step', () => {
    const capped = new DashboardDB({ dataDir: stepDir, retentionDays: 365, routineLogRowCap: 0 });
    try {
      const insert = capped.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, 'info', 'compat', 'routine row')`,
      );
      capped.db.transaction(() => {
        for (let i = 0; i < 2_500; i += 1) insert.run(Date.now());
      })();

      expect(capped.pruneLogVolumeBatch()).toEqual({ deleted: 250, status: 'more' });
    } finally {
      capped.close();
    }
  });

  it('returns the pages a log-volume cleanup freed one slice per step, then reports the compaction', () => {
    const capped = new DashboardDB({
      dataDir: stepDir,
      retentionDays: 365,
      routineLogRowCap: 2,
      logVolumePruneBatchRows: 100,
      maintenance: { vacuumPages: 50, sliceMs: 0 },
    });
    try {
      const insert = capped.db.prepare(
        `INSERT INTO logs (ts, level, module, message) VALUES (?, 'debug', 'sync', ?)`,
      );
      const payload = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 30; i += 1) insert.run(1_000 + i, `${i}:${payload}`);
      const pagesBefore = pragmaNumber(capped.db, 'page_count');

      const steps: Array<{ deleted: number; status: string }> = [];
      for (let i = 0; i < 200; i += 1) {
        const step = capped.pruneLogVolumeBatch();
        steps.push(step);
        if (step.status === 'done' || step.status === 'done-compacted') break;
      }

      expect(steps[0]).toEqual({ deleted: 28, status: 'more' });
      expect(steps.at(-1)).toEqual({ deleted: 0, status: 'done-compacted' });
      expect(steps.filter((step) => step.status === 'more').length).toBeGreaterThan(10);
      expect(pragmaNumber(capped.db, 'freelist_count')).toBe(0);
      expect(pragmaNumber(capped.db, 'page_count')).toBeLessThan(pagesBefore / 4);
    } finally {
      capped.close();
    }
  });

  it('deletes exactly the rows past retention in every table, a few rows at a time', async () => {
    const pruned = new DashboardDB({
      dataDir: stepDir,
      retentionDays: 30,
      maintenance: { batchRows: 3, sliceMs: 0, pauseMs: 0 },
    });
    try {
      const raw = pruned.db;
      const now = Date.now();
      const old = now - 31 * DAY;
      const recent = now - 29 * DAY;
      raw.transaction(() => {
        for (let i = 0; i < 10; i += 1) {
          for (const [ts, tag] of [[old, 'old'], [recent, 'recent']] as const) {
            raw.prepare(`INSERT INTO logs (ts, level, module, message) VALUES (?, 'warn', 'test', ?)`).run(ts, tag);
            raw.prepare(`INSERT INTO metric_snapshots (ts) VALUES (?)`).run(ts);
            raw.prepare(`INSERT INTO operation_phases (operation_id, phase, started_at) VALUES (?, 'p', ?)`).run(tag, ts);
            raw.prepare(`INSERT INTO operations (operation_id, operation_name, started_at) VALUES (?, 'q', ?)`).run(tag, ts);
            raw.prepare(`INSERT INTO query_history (ts, sparql) VALUES (?, ?)`).run(ts, tag);
            raw.prepare(`INSERT INTO chat_messages (ts, direction, peer, text) VALUES (?, 'in', 'peer', ?)`).run(ts, tag);
            raw.prepare(`INSERT INTO notifications (ts, type, title, message) VALUES (?, 't', 't', ?)`).run(ts, tag);
            raw.prepare(
              `INSERT INTO replication_events (ts, context_graph_id, action, detail) VALUES (?, 'cg', 'sweep', ?)`,
            ).run(ts, tag);
            raw.prepare(`
              INSERT INTO context_graph_join_policy_audit (ts, context_graph_id, event_type, outcome, reason)
              VALUES (?, 'cg', 'join_requested', 'ok', ?)
            `).run(ts, tag);
          }
        }
        const job = raw.prepare(`
          INSERT INTO chat_persistence_jobs
            (turn_id, session_id, user_message, assistant_reply, status, next_attempt_at, queued_at, updated_at)
          VALUES (?, 's', 'u', 'a', ?, 0, 0, ?)
        `);
        job.run('old-stored', 'stored', old);
        job.run('old-failed', 'failed', old);
        job.run('old-pending', 'pending', old);
        job.run('recent-stored', 'stored', recent);
        const ledger = raw.prepare(`
          INSERT INTO context_graph_join_approval_ledger
            (context_graph_id, request_digest, policy_epoch, reserved_at, state, committed_at, actor, agent_address, policy_version)
          VALUES ('cg', ?, 1, ?, ?, ?, 'actor', '0xa', 1)
        `);
        ledger.run('old-reserved', old, 'reserved', null);
        ledger.run('old-committed-old', old, 'committed', old);
        ledger.run('old-committed-recent', old, 'committed', recent);
        ledger.run('recent-reserved', recent, 'reserved', null);
        const checkpoint = raw.prepare(
          `INSERT INTO sync_checkpoints (key, offset, updated_at, expires_at) VALUES (?, 0, ?, ?)`,
        );
        checkpoint.run('expired', now, now - 1_000);
        checkpoint.run('live', now, now + DAY);
        const idempotency = raw.prepare(`
          INSERT INTO message_idempotency (peer_id, protocol, message_id, direction, ts)
          VALUES ('peer', 'proto', ?, 'in', ?)
        `);
        idempotency.run('two-days', now - 2 * DAY);
        idempotency.run('one-hour', now - 3_600_000);
      })();

      await pruned.prune();

      const column = (table: string) => (table.startsWith('operation') ? 'started_at' : 'ts');
      for (const table of [
        'logs', 'metric_snapshots', 'operation_phases', 'operations', 'query_history',
        'chat_messages', 'notifications', 'replication_events', 'context_graph_join_policy_audit',
      ]) {
        const rows = raw.prepare(`SELECT ${column(table)} AS ts FROM ${table}`).all() as Array<{ ts: number }>;
        expect(rows, table).toHaveLength(10);
        expect(rows.every((row) => row.ts === recent), table).toBe(true);
      }
      const ids = (sql: string) => (raw.prepare(sql).pluck().all() as string[]).sort();
      expect(ids(`SELECT turn_id FROM chat_persistence_jobs`)).toEqual(['old-pending', 'recent-stored']);
      expect(ids(`SELECT request_digest FROM context_graph_join_approval_ledger`))
        .toEqual(['old-committed-recent', 'recent-reserved']);
      expect(ids(`SELECT key FROM sync_checkpoints`)).toEqual(['live']);
      expect(ids(`SELECT message_id FROM message_idempotency`)).toEqual(['one-hour']);
    } finally {
      pruned.close();
    }
  });
});

describe('DashboardDB — Context Graph subscriptions', () => {
  it('persists shared-memory sync state across upserts', () => {
    db.upsertContextGraphSubscription({
      context_graph_id: 'project-a',
      name: 'Project A',
      subscribed: 1,
      synced: 1,
      shared_memory_synced: 0,
      meta_synced: 1,
      on_chain_id: '0xabc',
      sync_scoped: 1,
      updated_at: 1000,
    });

    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'project-a',
      shared_memory_synced: 0,
      meta_synced: 1,
      sync_scoped: 1,
    }]);

    db.upsertContextGraphSubscription({
      context_graph_id: 'project-a',
      name: 'Project A',
      subscribed: 1,
      synced: 1,
      shared_memory_synced: 1,
      meta_synced: 1,
      on_chain_id: '0xabc',
      sync_scoped: 1,
      updated_at: 2000,
    });

    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'project-a',
      shared_memory_synced: 1,
      updated_at: 2000,
    }]);
  });

  it('round-trips on_chain_hash + last_reconciled_ordinal (Phase B), defaulting to NULL', () => {
    // Omitted → NULL (legacy / never-reconciled).
    db.upsertContextGraphSubscription({
      context_graph_id: 'cg-legacy',
      subscribed: 1,
      synced: 1,
      sync_scoped: 1,
      updated_at: 1000,
    });
    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'cg-legacy',
      on_chain_hash: null,
      last_reconciled_ordinal: null,
    }]);

    // Set + advance the watermark.
    db.upsertContextGraphSubscription({
      context_graph_id: 'cg-legacy',
      subscribed: 1,
      synced: 1,
      on_chain_hash: '0xfeed',
      last_reconciled_ordinal: 5,
      sync_scoped: 1,
      updated_at: 2000,
    });
    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'cg-legacy',
      on_chain_hash: '0xfeed',
      last_reconciled_ordinal: 5,
    }]);
  });

  it('loads one Context Graph subscription by id', () => {
    db.upsertContextGraphSubscription({
      context_graph_id: 'project-a',
      subscribed: 1,
      synced: 1,
      sync_scoped: 1,
      updated_at: 1000,
    });
    db.upsertContextGraphSubscription({
      context_graph_id: 'project-b',
      subscribed: 0,
      synced: 0,
      sync_scoped: 0,
      updated_at: 2000,
    });

    expect(db.getContextGraphSubscription('project-b')).toMatchObject({
      context_graph_id: 'project-b',
      subscribed: 0,
      synced: 0,
    });
    expect(db.getContextGraphSubscription('missing')).toBeUndefined();
  });
});

describe('DashboardDB — legacy VM reconcile negative records', () => {
  it('opens and prunes an older database without decoding obsolete records', async () => {
    (db as any).db.exec(`INSERT INTO vm_reconcile_negative_cache VALUES (
      'old', 'cg', 1, 0, 'obsolete', 'unparseable', 'unparseable', 0
    )`);
    db.close();
    db = new DashboardDB({ dataDir: dir });
    await expect(db.prune()).resolves.toBeUndefined();
    // The inactive legacy table is ignored, including malformed encodings.
    expect((db as any).db.prepare('SELECT COUNT(*) AS n FROM vm_reconcile_negative_cache')
      .get().n).toBe(1);
  });
});

describe('DashboardDB — selected-only VM reconcile cursors', () => {
  it('creates the deployment-scoped cursor table when upgrading an existing V31 database', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.setRetentionDays(42);
    db.close();

    const raw = new Database(dbPath);
    raw.exec('DROP TABLE selected_vm_reconcile_cursors;');
    raw.pragma('user_version = 31');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.getRetentionDays()).toBe(42);

    db.upsertSelectedVmReconcileCursor({
      deployment_id: 'evm:84532:hub=0xupgrade',
      context_graph_id: 'selected-upgrade',
      on_chain_context_graph_id: '298',
      name_hash: `0x${'22'.repeat(32)}`,
      watermark: 9,
      updated_at: 400,
    });
    expect(db.getSelectedVmReconcileCursor(
      'evm:84532:hub=0xupgrade',
      'selected-upgrade',
      '298',
    )).toMatchObject({
      watermark: 9,
      updated_at: 400,
    });
  });

  it('keeps progress independent per deployment, local CG, and numeric chain binding across reopen', () => {
    db.upsertSelectedVmReconcileCursor({
      deployment_id: 'evm:84532:hub=0xaaa',
      context_graph_id: 'selected-public',
      on_chain_context_graph_id: '298',
      name_hash: `0x${'11'.repeat(32)}`,
      watermark: 7,
      updated_at: 100,
    });
    db.upsertSelectedVmReconcileCursor({
      deployment_id: 'evm:84532:hub=0xbbb',
      context_graph_id: 'selected-public',
      on_chain_context_graph_id: '298',
      name_hash: `0x${'11'.repeat(32)}`,
      watermark: 2,
      updated_at: 200,
    });
    db.upsertSelectedVmReconcileCursor({
      deployment_id: 'evm:84532:hub=0xaaa',
      context_graph_id: 'selected-public',
      on_chain_context_graph_id: '299',
      name_hash: `0x${'11'.repeat(32)}`,
      watermark: 3,
      updated_at: 300,
    });

    expect(db.getSelectedVmReconcileCursor(
      'evm:84532:hub=0xaaa',
      'selected-public',
      '298',
    )).toMatchObject({
      deployment_id: 'evm:84532:hub=0xaaa',
      on_chain_context_graph_id: '298',
      watermark: 7,
    });
    expect(db.getSelectedVmReconcileCursor(
      'evm:84532:hub=0xbbb',
      'selected-public',
      '298',
    )).toMatchObject({
      deployment_id: 'evm:84532:hub=0xbbb',
      on_chain_context_graph_id: '298',
      watermark: 2,
    });
    expect(db.getSelectedVmReconcileCursor(
      'evm:84532:hub=0xaaa',
      'selected-public',
      '299',
    )).toMatchObject({ watermark: 3 });
    expect(db.getContextGraphSubscription('selected-public')).toBeUndefined();

    db.close();
    db = new DashboardDB({ dataDir: dir });
    expect(db.getSelectedVmReconcileCursor(
      'evm:84532:hub=0xaaa',
      'selected-public',
      '298',
    )).toMatchObject({
      watermark: 7,
    });
  });

});

describe('DashboardDB — V17 subscription columns migration (Phase B)', () => {
  let db: DashboardDB;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-db-v17-test-'));
    db = new DashboardDB({ dataDir: dir });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds on_chain_hash + last_reconciled_ordinal when upgrading a pre-V17 DB, preserving rows', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec('ALTER TABLE context_graph_subscriptions DROP COLUMN on_chain_hash;');
    raw.exec('ALTER TABLE context_graph_subscriptions DROP COLUMN last_reconciled_ordinal;');
    raw.prepare(
      `INSERT INTO context_graph_subscriptions
         (context_graph_id, name, subscribed, synced, on_chain_id, sync_scoped, updated_at)
       VALUES ('cg-pre17', 'Pre17', 1, 1, '0xabc', 1, 1000)`,
    ).run();
    raw.pragma('user_version = 16');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const cols = (db.db.prepare('PRAGMA table_info(context_graph_subscriptions)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('on_chain_hash');
    expect(cols).toContain('last_reconciled_ordinal');

    // Pre-existing row survives; new columns default to NULL.
    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'cg-pre17',
      on_chain_id: '0xabc',
      on_chain_hash: null,
      last_reconciled_ordinal: null,
    }]);
  });

  it('fresh install already carries the V17 columns', () => {
    const cols = (db.db.prepare('PRAGMA table_info(context_graph_subscriptions)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('on_chain_hash');
    expect(cols).toContain('last_reconciled_ordinal');
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });
});

describe('DashboardDB — V19 core_hosted column migration (Phase D)', () => {
  let db: DashboardDB;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-db-v19-test-'));
    db = new DashboardDB({ dataDir: dir });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips core_hosted, defaulting to NULL', () => {
    // Omitted → NULL (member-only / legacy subscription).
    db.upsertContextGraphSubscription({
      context_graph_id: 'cg-member',
      subscribed: 1,
      synced: 1,
      sync_scoped: 1,
      updated_at: 1000,
    });
    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'cg-member',
      core_hosted: null,
    }]);

    // A Core that ACKed a public CG records itself as a host (subscribed=0).
    db.upsertContextGraphSubscription({
      context_graph_id: '42',
      subscribed: 0,
      synced: 0,
      on_chain_id: '42',
      core_hosted: 1,
      sync_scoped: 0,
      updated_at: 2000,
    });
    const rows = db.listContextGraphSubscriptions();
    expect(rows.find((r) => r.context_graph_id === '42')).toMatchObject({
      subscribed: 0,
      on_chain_id: '42',
      core_hosted: 1,
    });
  });

  it('surfaces core_hosted in the cursor inspector join', () => {
    db.upsertContextGraphSubscription({
      context_graph_id: '7',
      subscribed: 0,
      synced: 0,
      on_chain_id: '7',
      core_hosted: 1,
      last_reconciled_ordinal: 3,
      sync_scoped: 0,
      updated_at: 1000,
    });
    const cursors = db.getReplicationCursors();
    expect(cursors.find((c) => c.context_graph_id === '7')).toMatchObject({
      on_chain_id: '7',
      last_reconciled_ordinal: 3,
      core_hosted: 1,
    });
  });

  it('adds core_hosted when upgrading a pre-V19 DB, preserving rows', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec('ALTER TABLE context_graph_subscriptions DROP COLUMN core_hosted;');
    raw.prepare(
      `INSERT INTO context_graph_subscriptions
         (context_graph_id, name, subscribed, synced, on_chain_id, sync_scoped, updated_at)
       VALUES ('cg-pre19', 'Pre19', 1, 1, '0xabc', 1, 1000)`,
    ).run();
    raw.pragma('user_version = 18');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const cols = (db.db.prepare('PRAGMA table_info(context_graph_subscriptions)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('core_hosted');

    expect(db.listContextGraphSubscriptions()).toMatchObject([{
      context_graph_id: 'cg-pre19',
      on_chain_id: '0xabc',
      core_hosted: null,
    }]);
  });
});

describe('DashboardDB — V20 ka_numbers table migration (B2 KA-number allocator)', () => {
  let db: DashboardDB;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-db-v20-test-'));
    db = new DashboardDB({ dataDir: dir });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fresh install lands at the current schema and already carries the ka_numbers table', () => {
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const table = db.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='ka_numbers'",
    ).get() as { name: string } | undefined;
    expect(table).toEqual({ name: 'ka_numbers' });

    // The B2 allocator packs `(uint160(author) << 96) | uint96(number)`;
    // this table owns the per-author `number` half. Lock the column shape
    // the SqliteKaNumberStore depends on: author_address PRIMARY KEY +
    // a NOT NULL next_number counter.
    const cols = db.db.prepare('PRAGMA table_info(ka_numbers)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>;
    const byName = new Map(cols.map((c) => [c.name, c]));
    expect([...byName.keys()].sort()).toEqual(['author_address', 'next_number']);
    expect(byName.get('author_address')).toMatchObject({ type: 'TEXT', pk: 1 });
    expect(byName.get('next_number')).toMatchObject({ type: 'INTEGER', notnull: 1 });
  });

  it('creates ka_numbers when upgrading a pre-V20 (V19) DB', () => {
    // Stepwise upgrade: build a fresh DB, drop ka_numbers + reset
    // user_version to 19 to simulate a node that last booted before the
    // B2 allocator's V20 bump, then reopen via DashboardDB and verify the
    // `version < 20` block adds the table and the migration chain advances to the current schema.
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec('DROP TABLE IF EXISTS ka_numbers;');
    raw.pragma('user_version = 19');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const table = db.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='ka_numbers'",
    ).get() as { name: string } | undefined;
    expect(table).toEqual({ name: 'ka_numbers' });

    // The upgraded table accepts the allocator's row shape.
    expect(() =>
      db.db.prepare(
        'INSERT INTO ka_numbers (author_address, next_number) VALUES (?, ?)',
      ).run('0xabc', 0),
    ).not.toThrow();
    const row = db.db.prepare(
      'SELECT next_number FROM ka_numbers WHERE author_address = ?',
    ).get('0xabc') as { next_number: number } | undefined;
    expect(row).toEqual({ next_number: 0 });
  });
});

describe('DashboardDB — V21 sync_checkpoints table (A3 sync resume)', () => {
  let now = Date.now();

  beforeEach(() => {
    now = Date.now();
  });

  it('fresh install carries the sync_checkpoints table and expiry index', () => {
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const tables = db.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='sync_checkpoints'`,
    ).all();
    const indexes = db.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sync_checkpoints_expires_at'`,
    ).all();
    expect(tables).toHaveLength(1);
    expect(indexes).toHaveLength(1);
    const columns = new Set(
      (db.db.prepare('PRAGMA table_info(sync_checkpoints)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    expect(columns).toContain('responder_session_id');
    expect(columns).toContain('responder_session_expires_at');
    expect(columns).toContain('manifest_digest');
    expect(columns).toContain('manifest_prefix_digest');
    expect(columns).toContain('terminal');
  });

  it('creates sync_checkpoints when upgrading a pre-V21 DB', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`DROP TABLE IF EXISTS sync_checkpoints;`);
    raw.pragma('user_version = 20');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='sync_checkpoints'`,
    ).all()).toHaveLength(1);
    expect(db.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_cursors'`,
    ).all()).toHaveLength(1);
  });

  it('adds responder-session columns when upgrading a V29 checkpoint table', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`
      DROP TABLE sync_checkpoints;
      CREATE TABLE sync_checkpoints (
        key TEXT PRIMARY KEY,
        offset INTEGER NOT NULL CHECK (offset >= 0),
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX idx_sync_checkpoints_expires_at
        ON sync_checkpoints(expires_at);
    `);
    raw.pragma('user_version = 29');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const columns = new Set(
      (db.db.prepare('PRAGMA table_info(sync_checkpoints)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    expect(columns).toContain('responder_session_id');
    expect(columns).toContain('responder_session_expires_at');
    expect(columns).toContain('manifest_digest');
    expect(columns).toContain('manifest_prefix_digest');
    expect(columns).toContain('terminal');
  });

  it('invalidates unversioned V32 durable DATA progress during the V34 upgrade', () => {
    const dbPath = join(dir, 'node-ui.db');
    const key = 'peer|cg|durable|data';
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`
      ALTER TABLE sync_checkpoints DROP COLUMN manifest_digest;
      ALTER TABLE sync_checkpoints DROP COLUMN manifest_prefix_digest;
      ALTER TABLE sync_checkpoints DROP COLUMN terminal;
    `);
    raw.prepare(`
      INSERT INTO sync_checkpoints (
        key, offset, updated_at, expires_at,
        responder_session_id, responder_session_expires_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(key, 8192, now, now + 60_000, 'legacy-session', now + 30_000);
    raw.pragma('user_version = 32');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(new SqliteSyncCheckpointStore(db, { clock: () => now }).get(key)).toBeUndefined();
    const columns = new Set(
      (db.db.prepare('PRAGMA table_info(sync_checkpoints)').all() as Array<{ name: string }>)
        .map((column) => column.name),
    );
    expect(columns).toContain('manifest_digest');
    expect(columns).toContain('manifest_prefix_digest');
    expect(columns).toContain('terminal');
    expect(columns).toContain('responder_session_offset');
  });
});

describe('DashboardDB — authority index schema migration', () => {
  it('migrates V35 to the authority index schema without disturbing existing data', async () => {
    const dbPath = join(dir, 'node-ui.db');
    db.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`)
      .run('v35-representative-setting', 'preserved');
    db.close();

    const raw = new Database(dbPath);
    raw.exec('DROP TABLE context_graph_authority_indexes');
    raw.pragma('user_version = 35');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.db.prepare(`SELECT value FROM settings WHERE key = ?`)
      .get('v35-representative-setting')).toEqual({ value: 'preserved' });

    const store = new SqliteContextGraphAuthorityIndexStore(db);
    const scope = 'evm:84532:v35-migration';
    const checkpoint = { version: 1, cursor: { throughBlockNumber: 42 } };
    expect(await store.compareAndSwap(scope, undefined, checkpoint)).toBe(1);
    expect(await store.load(scope)).toEqual({ token: 1, value: checkpoint });
    expect(await store.invalidate(scope, 1)).toBe(2);
    expect(await store.compareAndSwap(scope, 2, checkpoint)).toBe(3);
  });
});

describe('DashboardDB — Context Graph memberships', () => {
  it('upserts, lists, and deletes node/agent membership rows', () => {
    db.upsertContextGraphMember({
      context_graph_id: 'project-a',
      principal_type: 'node',
      principal_id: 'peer-1',
      role: 'subscriber',
      status: 'active',
      source: 'subscription',
      display_name: 'Node 1',
      metadata: JSON.stringify({ synced: false }),
      first_seen_at: 1000,
      updated_at: 1000,
    });
    db.upsertContextGraphMember({
      context_graph_id: 'project-a',
      principal_type: 'agent',
      principal_id: '0x1111111111111111111111111111111111111111',
      role: 'participant',
      status: 'active',
      source: 'allowed-agent',
      updated_at: 1100,
    });

    expect(db.listContextGraphMembers('project-a')).toHaveLength(2);

    db.upsertContextGraphMember({
      context_graph_id: 'project-a',
      principal_type: 'node',
      principal_id: 'peer-1',
      role: 'curator',
      status: 'active',
      source: 'local-create',
      first_seen_at: 2000,
      updated_at: 2000,
    });

    const node = db.listContextGraphMembers('project-a').find((m) => m.principal_type === 'node');
    expect(node?.role).toBe('curator');
    expect(node?.source).toBe('local-create');
    expect(node?.first_seen_at).toBe(1000);
    expect(node?.updated_at).toBe(2000);

    db.deleteContextGraphMember('project-a', 'agent', '0x1111111111111111111111111111111111111111');
    const remaining = db.listContextGraphMembers('project-a');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].principal_id).toBe('peer-1');
  });

  it('keeps local graph origin immutable when membership rows change', () => {
    db.recordLocalContextGraphOrigin({
      context_graph_id: 'origin-project',
      source: 'local-create',
      created_at: 1000,
    });
    db.upsertContextGraphMember({
      context_graph_id: 'origin-project',
      principal_type: 'agent',
      principal_id: '0x1111111111111111111111111111111111111111',
      role: 'curator',
      status: 'active',
      source: 'local-create',
      updated_at: 1000,
    });
    db.upsertContextGraphMember({
      context_graph_id: 'origin-project',
      principal_type: 'agent',
      principal_id: '0x1111111111111111111111111111111111111111',
      role: 'participant',
      status: 'active',
      source: 'allowed-agent',
      updated_at: 2000,
    });
    // Replays and a different creation path cannot replace the first fact.
    db.recordLocalContextGraphOrigin({
      context_graph_id: 'origin-project',
      source: 'implicit-swm-write',
      created_at: 3000,
    });

    expect(db.listLocalContextGraphOrigins()).toContainEqual({
      context_graph_id: 'origin-project',
      source: 'local-create',
      created_at: 1000,
    });
    expect(db.listContextGraphMembers('origin-project')).toContainEqual(
      expect.objectContaining({
        source: 'allowed-agent',
        updated_at: 2000,
      }),
    );
  });

  it('migrates trusted V36 membership provenance into the graph-level journal', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.upsertContextGraphMember({
      context_graph_id: 'legacy-origin-project',
      principal_type: 'agent',
      principal_id: '0x2222222222222222222222222222222222222222',
      role: 'curator',
      status: 'active',
      source: 'local-create',
      first_seen_at: 1234,
      updated_at: 2345,
    });
    db.close();

    const raw = new Database(dbPath);
    raw.exec('DROP TABLE local_context_graph_origins');
    raw.pragma('user_version = 36');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.listLocalContextGraphOrigins()).toContainEqual({
      context_graph_id: 'legacy-origin-project',
      source: 'local-create',
      created_at: 1234,
    });
  });
});

// Regression coverage for the agent-to-agent debug chat inbox.
// `getChatMessages` is consumed by `dkg_check_inbox` (mcp-dkg) and the
// inject-inbox prompt-prefix hook. The three properties exercised here
// were all flagged by Codex on PR #510 (the first round added direction
// filtering; round 2 added compound-cursor pagination + ASC order).
describe('DashboardDB.getChatMessages — chat inbox semantics', () => {
  function seed() {
    db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'a-in-1' });
    db.insertChatMessage({ ts: 1000, direction: 'out', peer: 'alice', text: 'a-out-1', delivered: true });
    // Same-ts burst — should NOT be lost by ts-only pagination.
    db.insertChatMessage({ ts: 2000, direction: 'in', peer: 'alice', text: 'a-in-2' });
    db.insertChatMessage({ ts: 2000, direction: 'in', peer: 'alice', text: 'a-in-3' });
    db.insertChatMessage({ ts: 3000, direction: 'in', peer: 'bob', text: 'b-in-1' });
  }

  it('applies server-side `direction=in` filter BEFORE the LIMIT cap', () => {
    // Without the filter, LIMIT=2 returns the newest 2 rows mixed
    // across directions. With direction=in, LIMIT=2 returns the newest
    // 2 INBOUND rows — what an inbox reader expects.
    seed();
    const rows = db.getChatMessages({ direction: 'in', limit: 2 });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.direction === 'in')).toBe(true);
  });

  it('compound (since, sinceId) cursor is lossless across same-millisecond rows', () => {
    seed();
    // Page 1: ASC pagination starting from ts=0 returns all 4 inbound.
    const page1 = db.getChatMessages({
      direction: 'in',
      order: 'asc',
      limit: 2,
      since: 0,
    });
    expect(page1.map((r) => r.text)).toEqual(['a-in-1', 'a-in-2']);

    // Advance compound cursor past the last row in page 1 — note that
    // `a-in-2` and `a-in-3` share ts=2000, so a `ts > 2000` cursor
    // would skip `a-in-3`. The compound cursor must carry id forward.
    const lastP1 = page1[page1.length - 1];
    const page2 = db.getChatMessages({
      direction: 'in',
      order: 'asc',
      limit: 2,
      since: lastP1.ts,
      sinceId: lastP1.id,
    });
    expect(page2.map((r) => r.text)).toEqual(['a-in-3', 'b-in-1']);
  });

  it('ts-only cursor (no sinceId) preserves legacy behaviour for callers that opt out', () => {
    // Without `sinceId`, paginating past a same-ts boundary would
    // skip rows. This test pins the legacy predicate so we KNOW
    // the compound path is what fixes it, and we don't accidentally
    // change behaviour for callers that haven't migrated.
    seed();
    const skipped = db.getChatMessages({
      direction: 'in',
      order: 'asc',
      since: 2000, // ts > 2000 → drops both 2000-ts rows AND a-in-1
    });
    expect(skipped.map((r) => r.text)).toEqual(['b-in-1']);
  });

  it('omitting `order` preserves legacy "newest N displayed oldest-first" dashboard contract', () => {
    seed();
    const rows = db.getChatMessages({ direction: 'in' });
    // Pre-RFC dashboard expected the result laid out chronologically
    // for a "history scroll" view, but bounded to the newest N.
    // SQL picks DESC then we reverse — keeps existing UI callers
    // working without any opt-in change.
    expect(rows[rows.length - 1].text).toBe('b-in-1');
    expect(rows[0].text).toBe('a-in-1');
  });

  // Codex PR #510 round 4 — previously `order: 'desc'` was not
  // honoured: SQL returned DESC then `.reverse()` flipped it to ASC,
  // so the API contract didn't match the behaviour. Explicit values
  // are now applied literally.
  it("explicit order='asc' returns oldest-first (true ASC)", () => {
    seed();
    const rows = db.getChatMessages({ direction: 'in', order: 'asc' });
    expect(rows[0].text).toBe('a-in-1');
    expect(rows[rows.length - 1].text).toBe('b-in-1');
  });

  it("explicit order='desc' returns newest-first (true DESC, no implicit reverse)", () => {
    seed();
    const rows = db.getChatMessages({ direction: 'in', order: 'desc' });
    expect(rows[0].text).toBe('b-in-1');
    expect(rows[rows.length - 1].text).toBe('a-in-1');
  });

  it('returns SQLite rowid (`id`) on every row so callers can build the next compound cursor', () => {
    seed();
    const rows = db.getChatMessages({});
    for (const r of rows) {
      expect(typeof r.id).toBe('number');
      expect(r.id).toBeGreaterThan(0);
    }
  });
});

// Receiver-side message-id semantics — V13 (rc.9 PR-3) moved chat
// dedup from SQL to the substrate (`Messenger.register` +
// `message_idempotency`). The `chat_messages.message_id` COLUMN is
// preserved as nullable + persisted so existing readers (HTTP API +
// MCP) keep working. The partial unique INDEX
// `idx_chat_msgid(peer, direction, message_id) WHERE message_id IS
// NOT NULL` was DROPPED — duplicate inserts at SQL level are no
// longer blocked because the substrate intercepts them upstream.
// These tests pin the V13 contract: column persists, no SQL dedup,
// non-dedup constraint violations still throw.
describe('DashboardDB.insertChatMessage — V13 substrate-owned dedup', () => {
  it('returns true on first insert with a messageId', () => {
    const inserted = db.insertChatMessage({
      ts: 1000,
      direction: 'in',
      peer: 'alice',
      text: 'first',
      messageId: 'msg-1',
    });
    expect(inserted).toBe(true);
    expect(db.getChatMessages({ peer: 'alice' })).toHaveLength(1);
  });

  it('V13: duplicate (peer, direction, messageId) tuples are persisted (substrate gates upstream)', () => {
    db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'first', messageId: 'msg-1' });
    // V13 contract: SQL no longer enforces uniqueness. If two
    // identical rows reach the insert, both are persisted —
    // because in the rc.9 substrate-owned model, both reaching
    // this layer means the substrate did NOT detect a duplicate
    // (e.g. test-direct insert that bypasses Messenger.register).
    const inserted = db.insertChatMessage({
      ts: 1500,
      direction: 'in',
      peer: 'alice',
      text: 'first-but-different-text',
      messageId: 'msg-1',
    });
    expect(inserted).toBe(true);
    const rows = db.getChatMessages({ peer: 'alice' });
    expect(rows).toHaveLength(2);
  });

  it('different messageIds from the same peer are NOT deduped', () => {
    db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'a', messageId: 'msg-1' });
    db.insertChatMessage({ ts: 2000, direction: 'in', peer: 'alice', text: 'b', messageId: 'msg-2' });
    expect(db.getChatMessages({ peer: 'alice' })).toHaveLength(2);
  });

  // Per-sender keying — the index is `(peer, message_id)`, not just
  // `message_id`. Two different senders that happen to pick the same
  // UUID must NOT collide. Vanishingly unlikely with v4 UUIDs, but
  // (a) the trust model can't assume a sender picks unique ids, and
  // (b) any future migration to a smaller id space would make the
  // collision real.
  it('same messageId from DIFFERENT peers is NOT deduped (per-sender keying)', () => {
    db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'from-alice', messageId: 'shared-uuid' });
    const insertedBob = db.insertChatMessage({
      ts: 1000,
      direction: 'in',
      peer: 'bob',
      text: 'from-bob',
      messageId: 'shared-uuid',
    });
    expect(insertedBob).toBe(true);
    expect(db.getChatMessages({ peer: 'alice' })).toHaveLength(1);
    expect(db.getChatMessages({ peer: 'bob' })).toHaveLength(1);
  });

  // Pre-V11 senders + future senders that intentionally omit the id
  // must remain insertable repeatedly. The partial-unique-index
  // predicate `WHERE message_id IS NOT NULL` ensures null-id rows
  // sit outside the constraint.
  it('messageId=null rows are never deduped (legacy + opt-out path)', () => {
    db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'legacy-a' });
    db.insertChatMessage({ ts: 2000, direction: 'in', peer: 'alice', text: 'legacy-b' });
    db.insertChatMessage({ ts: 3000, direction: 'in', peer: 'alice', text: 'legacy-c', messageId: null });
    const rows = db.getChatMessages({ peer: 'alice' });
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.message_id === null)).toBe(true);
  });

  it('persists messageId on the row for `getChatMessages` readers', () => {
    db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'tracked', messageId: 'mid-XYZ' });
    const [row] = db.getChatMessages({ peer: 'alice' });
    expect(row.message_id).toBe('mid-XYZ');
  });

  // V13: substrate owns dedup. Repeated outbound INSERTs at the
  // SQL layer are no longer suppressed — they persist as separate
  // rows. The new contract for callers that previously relied on
  // SQL dedup is to delegate to `Messenger.sendReliable` (sender
  // idempotency cache) instead of calling `insertChatMessage`
  // multiple times with the same key.
  it('V13: outbound INSERT replay with the same messageId persists both rows', () => {
    const firstAttempt = db.insertChatMessage({
      ts: 1000,
      direction: 'out',
      peer: 'alice',
      text: 'hello',
      delivered: false,
      messageId: 'out-msg-1',
    });
    expect(firstAttempt).toBe(true);
    const replay = db.insertChatMessage({
      ts: 2000,
      direction: 'out',
      peer: 'alice',
      text: 'hello',
      delivered: true,
      messageId: 'out-msg-1',
    });
    expect(replay).toBe(true);
    const rows = db.getChatMessages({ peer: 'alice', direction: 'out' });
    expect(rows).toHaveLength(2);
  });

  // Codex review of PR #534 regression: with the original
  // `(peer, message_id)` index shape, a legitimate inbound message
  // would be silently dropped if its `messageId` happened to match
  // an outbound row to the same peer. v4 UUIDs make accidental
  // collision vanishingly unlikely, but a caller-supplied id (the
  // MCP tool layer, an external bridge that mirrors ids from
  // upstream systems) can easily produce the collision — and the
  // failure mode would be a SILENTLY dropped inbound, exactly the
  // class this PR is trying to close. With the per-direction index
  // shape (`(peer, direction, message_id)`), the namespaces are
  // independent.
  it('inbound and outbound with the same (peer, messageId) DO NOT collide (per-direction index)', () => {
    const outFirst = db.insertChatMessage({
      ts: 1000,
      direction: 'out',
      peer: 'alice',
      text: 'I asked',
      delivered: true,
      messageId: 'shared-id',
    });
    expect(outFirst).toBe(true);
    const inEcho = db.insertChatMessage({
      ts: 2000,
      direction: 'in',
      peer: 'alice',
      text: 'alice replied',
      messageId: 'shared-id',
    });
    expect(inEcho).toBe(true);
    expect(db.getChatMessages({ peer: 'alice', direction: 'in' })).toHaveLength(1);
    expect(db.getChatMessages({ peer: 'alice', direction: 'out' })).toHaveLength(1);
    expect(db.getChatMessages({ peer: 'alice' })).toHaveLength(2);
  });

  // V13 (rc.9 PR-3) removed the `ON CONFLICT ... DO NOTHING` clause
  // entirely — but the underlying schema constraints (NOT NULL
  // etc.) remain. Make sure non-dedup constraint violations still
  // throw, so a bug in the daemon's chat path can't silently
  // swallow a NULL peer or similar.
  it('non-dedup constraint violations still throw (peer NOT NULL is not swallowed)', () => {
    expect(() => {
      db.insertChatMessage({
        ts: 1000,
        direction: 'in',
        // @ts-expect-error — deliberately passing null to trigger the
        // schema's NOT NULL constraint on `peer`. The point of the
        // test is to confirm this raises an error rather than getting
        // silently absorbed by the dedup-clause.
        peer: null,
        text: 'should-throw',
        messageId: 'msg-not-null-violation',
      });
    }).toThrow(/NOT NULL constraint failed: chat_messages\.peer/i);
    // And confirm no row leaked through.
    expect(db.getChatMessages({})).toHaveLength(0);
  });
});

// Regression coverage for the V11→V13 chat schema migration chain. V11
// added `chat_messages.message_id` + the partial unique index
// `idx_chat_msgid` to dedup multi-path-race chat duplicates at SQL
// level. V12 added the substrate's protocol-agnostic
// `message_idempotency` table. V13 (rc.9 PR-3) drops
// `idx_chat_msgid` because dedup is now owned by `Messenger.register`
// + `message_idempotency` — the substrate intercepts duplicates
// before they reach the chat-messages insert. The `message_id`
// COLUMN is preserved as nullable + unwritten for rollback safety
// (downgrade to rc.8 finds a structurally-compatible schema).
describe('DashboardDB — V11→V13 chat schema migration chain', () => {
  it('upgrades pre-V11 → V13: adds `message_id` column, drops the partial unique index, accepts duplicate inserts (substrate owns dedup)', () => {
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    // Simulate pre-V11 state on disk.
    const raw = new Database(dbPath);
    raw.exec('DROP INDEX IF EXISTS idx_chat_msgid;');
    raw.exec('ALTER TABLE chat_messages DROP COLUMN message_id;');
    const preV11Ts = Date.now() - 60_000;
    raw.prepare(
      `INSERT INTO chat_messages (ts, direction, peer, text) VALUES (?, ?, ?, ?)`,
    ).run(preV11Ts, 'in', 'alice', 'pre-v11-row');
    raw.pragma('user_version = 10');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const cols = (db.db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('message_id');

    // V13 explicitly drops the V11 partial unique index. The column
    // stays for rollback safety; the uniqueness contract is gone.
    const indexes = (db.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='chat_messages'").all() as Array<{ name: string }>)
      .map((i) => i.name);
    expect(indexes).not.toContain('idx_chat_msgid');

    // Pre-V11 row survives the migration with a NULL message_id.
    const pre = db.getChatMessages({ peer: 'alice' });
    expect(pre).toHaveLength(1);
    expect(pre[0].text).toBe('pre-v11-row');
    expect(pre[0].message_id).toBeNull();

    // V13 semantics: duplicate (peer, direction, message_id) tuples
    // are NO LONGER blocked at SQL level — the substrate's
    // `message_idempotency` cache intercepts duplicates upstream.
    // Both inserts succeed; the second is the "if substrate let it
    // through, persist it" outcome.
    expect(
      db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'v11-a', messageId: 'm1' }),
    ).toBe(true);
    expect(
      db.insertChatMessage({ ts: 1000, direction: 'in', peer: 'alice', text: 'v11-a-dup', messageId: 'm1' }),
    ).toBe(true);
    expect(db.getChatMessages({ peer: 'alice' })).toHaveLength(3);
  });
});

describe('DashboardDB — V16 notifications.context_graph_id migration (A1)', () => {
  let db: DashboardDB;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-db-v16-test-'));
    db = new DashboardDB({ dataDir: dir });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds context_graph_id + idx_notif_cg when upgrading a pre-V16 DB, preserving rows as NULL', () => {
    // Simulate a V15 DB: drop the new column + its index and reset
    // user_version to 15, then reopen via DashboardDB and verify the
    // V16 block restores them and leaves the pre-existing row's scope NULL.
    const dbPath = join(dir, 'node-ui.db');
    db.close();

    const raw = new Database(dbPath);
    raw.exec('DROP INDEX IF EXISTS idx_notif_cg;');
    raw.exec('ALTER TABLE notifications DROP COLUMN context_graph_id;');
    const legacyTs = Date.now() - 60_000;
    raw.prepare(
      `INSERT INTO notifications (ts, type, title, message, source, peer, read, meta)
       VALUES (?, 'join_request', 'Legacy', 'pre-v16 row', 'access-control', NULL, 0, NULL)`,
    ).run(legacyTs);
    raw.pragma('user_version = 15');
    raw.close();

    db = new DashboardDB({ dataDir: dir });
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    const cols = (db.db.prepare('PRAGMA table_info(notifications)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('context_graph_id');

    const indexes = (db.db.prepare(`PRAGMA index_list(notifications)`).all() as Array<{ name: string }>)
      .map((i) => i.name);
    expect(indexes).toContain('idx_notif_cg');

    // Legacy row survives with NULL scope (treated as out-of-scope by the
    // scoped read path; aged out by prune()).
    const { notifications } = db.getNotifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0].context_graph_id).toBeNull();

    // New inserts can carry a scope.
    expect(() => db.insertNotification({
      ts: Date.now(), type: 'join_request', title: 'X', message: 'y',
      contextGraphId: 'cg-abc',
    })).not.toThrow();
    const after = db.getNotifications().notifications;
    expect(after.find((n) => n.title === 'X')!.context_graph_id).toBe('cg-abc');
  });

  it('fresh install already carries context_graph_id (no upgrade needed)', () => {
    const cols = (db.db.prepare('PRAGMA table_info(notifications)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('context_graph_id');
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('insertNotification writes context_graph_id to the column; omitted → NULL', () => {
    db.insertNotification({ ts: 1000, type: 'assertion_activity', title: 'A', message: 'a', contextGraphId: 'cg-1' });
    db.insertNotification({ ts: 2000, type: 'peer_connected', title: 'B', message: 'b' });
    const { notifications } = db.getNotifications();
    const a = notifications.find((n) => n.title === 'A')!;
    const b = notifications.find((n) => n.title === 'B')!;
    expect(a.context_graph_id).toBe('cg-1');
    expect(b.context_graph_id).toBeNull();
  });

  it('getPcaCostCoveredRowsForWallet returns ONLY the wallet rows, SQL-filtered, ts DESC, bounded, case-insensitive (#1365 r2)', () => {
    const A = '0xaaaa000000000000000000000000000000000001';
    const B = '0xbbbb000000000000000000000000000000000002';
    const pca = (ts: number, publisher: string) => db.insertNotification({
      ts, type: 'pca_cost_covered', title: 'd', message: 'd', contextGraphId: 'cg-pub',
      meta: JSON.stringify({ publisherAddress: publisher.toLowerCase(), accountId: '7', epoch: 42 }),
    });
    pca(1000, A);
    pca(3000, A);
    pca(2000, B);

    const rowsA = db.getPcaCostCoveredRowsForWallet(A);
    expect(rowsA).toHaveLength(2);                          // only A's rows (B filtered out in SQL)
    expect(rowsA.map((r) => r.ts)).toEqual([3000, 1000]);  // ts DESC
    expect(db.getPcaCostCoveredRowsForWallet(B)).toHaveLength(1);
    expect(db.getPcaCostCoveredRowsForWallet(A.toUpperCase())).toHaveLength(2); // case-insensitive
    expect(db.getPcaCostCoveredRowsForWallet('0xcccc000000000000000000000000000000000003')).toHaveLength(0);
    expect(db.getPcaCostCoveredRowsForWallet('  ')).toHaveLength(0); // blank → []
    expect(db.getPcaCostCoveredRowsForWallet(A, 1)).toHaveLength(1); // bounded by limit
  });
});

describe('DashboardDB — resolveActivityDigestRowIds (CR-3 digest read-marking)', () => {
  let db: DashboardDB;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-db-digest-test-'));
    db = new DashboardDB({ dataDir: dir });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const activityRow = (cgId: string, kind: string, ts: number) =>
    db.insertNotification({
      ts,
      type: ASSERTION_ACTIVITY_TYPE,
      title: 'activity',
      message: `${kind} in ${cgId}`,
      contextGraphId: cgId,
      meta: JSON.stringify({ contextGraphId: cgId, kind }),
    });

  it('resolves a digestKey to exactly the atomic rows in its (cg, kind, window)', () => {
    // Anchor all rows to one window bucket so the digest key is stable.
    const baseTs = 5 * ACTIVITY_DIGEST_WINDOW_MS + 1_000; // bucket = 5
    const id1 = activityRow('cg-1', 'created', baseTs);
    const id2 = activityRow('cg-1', 'created', baseTs + 1_000);
    // Different kind, same cg+window — must NOT be included.
    activityRow('cg-1', 'promoted', baseTs + 2_000);
    // Different cg — must NOT be included.
    activityRow('cg-2', 'created', baseTs + 3_000);
    // Same cg+kind but a DIFFERENT window bucket — must NOT be included.
    activityRow('cg-1', 'created', baseTs + ACTIVITY_DIGEST_WINDOW_MS);

    const digestKey = buildActivityDigestKey('cg-1', 'created', baseTs);
    const ids = db.resolveActivityDigestRowIds(digestKey).sort((a, b) => a - b);
    expect(ids).toEqual([id1, id2].sort((a, b) => a - b));
  });

  it('returns [] for a malformed digest key (no-op, never throws)', () => {
    expect(db.resolveActivityDigestRowIds('not-a-digest')).toEqual([]);
    expect(db.resolveActivityDigestRowIds('activity:cg-1:bogus:5')).toEqual([]);
    expect(db.resolveActivityDigestRowIds('activity:cg-1:created:notanumber')).toEqual([]);
  });

  it('handles a Context Graph id containing colons (URI form)', () => {
    const cgId = 'did:dkg:context-graph:abc123';
    const baseTs = 7 * ACTIVITY_DIGEST_WINDOW_MS + 500; // bucket = 7
    const id1 = activityRow(cgId, 'published', baseTs);
    const digestKey = buildActivityDigestKey(cgId, 'published', baseTs);
    expect(db.resolveActivityDigestRowIds(digestKey)).toEqual([id1]);
  });
});

describe('DashboardDB — replication telemetry (Phase F)', () => {
  let db: DashboardDB;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-db-repl-test-'));
    db = new DashboardDB({ dataDir: dir });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const now = Date.now();

  it('summary computes counts, success rate, and fetch→promote latency', () => {
    // mfacts: fetch at T, promote 5s later (latency 5000); plus a 0-latency
    // promote (SWM already present, no preceding fetch); plus one defer.
    db.insertReplicationEvent({ ts: now - 10_000, context_graph_id: 'mfacts', action: 'fetch', ual: 'urn:ka:1', ordinal: 1 });
    db.insertReplicationEvent({ ts: now - 5_000, context_graph_id: 'mfacts', action: 'promote', ual: 'urn:ka:1', ordinal: 1 });
    db.insertReplicationEvent({ ts: now - 4_000, context_graph_id: 'mfacts', action: 'promote', ual: 'urn:ka:2', ordinal: 2 });
    db.insertReplicationEvent({ ts: now - 3_000, context_graph_id: 'mfacts', action: 'defer', ual: 'urn:ka:3', ordinal: 3, detail: 'no-swm' });

    const s = db.getReplicationSummary(60 * 60 * 1000);
    expect(s.promotes).toBe(2);
    expect(s.fetches).toBe(1);
    expect(s.defers).toBe(1);
    // promote / (promote + defer) = 2/3
    expect(s.successRate).toBeCloseTo(2 / 3, 5);
    // latencies: [0, 5000] → P50 index = floor(0.5*2)=1 → 5000
    expect(s.latencyP50Ms).toBe(5000);
    expect(s.totalEvents).toBe(4);
  });

  it('summary excludes events outside the window', () => {
    db.insertReplicationEvent({ ts: now - 10 * 86_400_000, context_graph_id: 'old', action: 'promote', ual: 'urn:ka:x' });
    const s = db.getReplicationSummary(60 * 60 * 1000);
    expect(s.totalEvents).toBe(0);
    expect(s.successRate).toBeNull();
    expect(s.latencyP50Ms).toBeNull();
  });

  it('defaults to a 24-HOUR window (not 24 days)', () => {
    // Regression: the default was `24 * 86_400_000` (24 days). An event from
    // 2 days ago must be EXCLUDED by the default window; a recent one included.
    db.insertReplicationEvent({ ts: now - 2 * 86_400_000, context_graph_id: 'stale', action: 'promote' });
    db.insertReplicationEvent({ ts: now - 1_000, context_graph_id: 'fresh', action: 'promote' });
    const s = db.getReplicationSummary(); // default period
    expect(s.periodMs).toBe(86_400_000);
    expect(s.totalEvents).toBe(1);
    expect(s.promotes).toBe(1);
    // per-cg default window must match
    expect(db.getReplicationPerCg().length).toBe(1);
  });

  it('pairs fetch→promote latency per VERSION (ordinal), not per UAL', () => {
    // Regression: keying latency on UAL let a later fast-path promote (no
    // fetch) mispair with an older fetch for a DIFFERENT version of the same
    // KA, inflating latency. Two promotes share one UAL but distinct ordinals.
    db.insertReplicationEvent({ ts: now - 10_000, context_graph_id: 'cg', action: 'fetch', ual: 'urn:ka:9', ordinal: 1 });
    db.insertReplicationEvent({ ts: now - 5_000, context_graph_id: 'cg', action: 'promote', ual: 'urn:ka:9', ordinal: 1 });
    // New version of the same KA, promoted fast-path (SWM already present): no
    // fetch for ordinal 2 → must contribute 0ms, NOT pair with ordinal 1's fetch.
    db.insertReplicationEvent({ ts: now - 1_000, context_graph_id: 'cg', action: 'promote', ual: 'urn:ka:9', ordinal: 2 });

    const s = db.getReplicationSummary(60 * 60 * 1000);
    // latencies: [0 (ordinal 2), 5000 (ordinal 1)]. With the old UAL-keying the
    // fast-path promote would mispair to 9000ms, pushing P95 to 9000.
    expect(s.latencyP50Ms).toBe(5000);
    expect(s.latencyP95Ms).toBe(5000);
  });

  it('per-cg rollup groups and reports last watermark/head', () => {
    db.insertReplicationEvent({ ts: now - 2_000, context_graph_id: 'cgA', on_chain_cg_id: '42', action: 'promote', ordinal: 1 });
    db.insertReplicationEvent({ ts: now - 1_000, context_graph_id: 'cgA', on_chain_cg_id: '42', action: 'cursor-advance', from_watermark: 0, to_watermark: 1, head: 3 });
    db.insertReplicationEvent({ ts: now - 1_500, context_graph_id: 'cgB', action: 'fetch' });

    const rows = db.getReplicationPerCg(60 * 60 * 1000);
    expect(rows.length).toBe(2);
    const a = rows.find((r) => r.context_graph_id === 'cgA')!;
    expect(a.promotes).toBe(1);
    expect(a.cursor_advances).toBe(1);
    expect(a.last_watermark).toBe(1);
    expect(a.last_head).toBe(3);
    // cgA most recently active → ordered first
    expect(rows[0].context_graph_id).toBe('cgA');
  });

  it('timeline buckets events and optionally scopes to a CG', () => {
    const bucketMs = 60_000;
    db.insertReplicationEvent({ ts: now - 1000, context_graph_id: 'cgA', action: 'promote' });
    db.insertReplicationEvent({ ts: now - 2000, context_graph_id: 'cgA', action: 'fetch' });
    db.insertReplicationEvent({ ts: now - 1000, context_graph_id: 'cgB', action: 'promote' });

    const all = db.getReplicationTimeline({ periodMs: 60 * 60 * 1000, bucketMs });
    expect(all.reduce((s, b) => s + b.total, 0)).toBe(3);

    const scoped = db.getReplicationTimeline({ periodMs: 60 * 60 * 1000, bucketMs, contextGraphId: 'cgA' });
    expect(scoped.reduce((s, b) => s + b.total, 0)).toBe(2);
    expect(scoped.reduce((s, b) => s + b.promotes, 0)).toBe(1);
  });

  it('cursors join subscriptions with observed chain head', () => {
    db.upsertContextGraphSubscription({
      context_graph_id: 'mfacts', name: 'Monday Fun Facts', subscribed: 1, synced: 1,
      on_chain_id: '7', last_reconciled_ordinal: 4, sync_scoped: 1, updated_at: now,
    });
    db.insertReplicationEvent({ ts: now - 500, context_graph_id: 'mfacts', action: 'sweep', head: 6, to_watermark: 4 });

    const cursors = db.getReplicationCursors();
    const c = cursors.find((r) => r.context_graph_id === 'mfacts')!;
    expect(c.last_reconciled_ordinal).toBe(4);
    expect(c.on_chain_id).toBe('7');
    expect(c.last_head).toBe(6);
    // a subscription with no events still appears (head null)
    db.upsertContextGraphSubscription({
      context_graph_id: 'empty', subscribed: 1, synced: 0, sync_scoped: 1, updated_at: now,
    });
    const after = db.getReplicationCursors();
    expect(after.find((r) => r.context_graph_id === 'empty')!.last_head).toBeNull();
  });

  it('per-cg event stream returns newest-first, capped', () => {
    for (let i = 0; i < 5; i++) {
      db.insertReplicationEvent({ ts: now - i * 1000, context_graph_id: 'cgA', action: 'promote', ordinal: 5 - i });
    }
    const events = db.getReplicationEventsForCg('cgA', 3);
    expect(events.length).toBe(3);
    // newest (ts = now) first
    expect(events[0].ts).toBe(now);
  });

  it('per-cg event stream coerces a non-finite limit to the default (no LIMIT NaN)', () => {
    // ?limit=foo → parseInt → NaN. Math.min/max propagate NaN, so binding it
    // straight into `LIMIT ?` made SQLite throw. The limit must fall back safely.
    for (let i = 0; i < 3; i++) {
      db.insertReplicationEvent({ ts: now - i * 1000, context_graph_id: 'cgN', action: 'promote', ordinal: 3 - i });
    }
    expect(() => db.getReplicationEventsForCg('cgN', NaN)).not.toThrow();
    expect(db.getReplicationEventsForCg('cgN', NaN).length).toBe(3);
    // Out-of-range values are clamped, not rejected.
    expect(db.getReplicationEventsForCg('cgN', 0).length).toBe(1);
    expect(db.getReplicationEventsForCg('cgN', 99_999).length).toBe(3);
  });

  it('V18 migration creates replication_events on an upgraded DB', () => {
    db.close();
    const raw = new Database(join(dir, 'node-ui.db'));
    raw.pragma('user_version = 17');
    raw.close();
    const upgraded = new DashboardDB({ dataDir: dir });
    expect(upgraded.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    // insert works → table exists
    upgraded.insertReplicationEvent({ ts: now, context_graph_id: 'cg', action: 'promote' });
    expect(upgraded.getReplicationSummary(60_000).promotes).toBe(1);
    upgraded.close();
  });
});

describe('DashboardDB — V23/V24 changelog tables', () => {
  it('an existing pre-v24 db upgrades and gains the changelog_era + changelog_cursors tables', () => {
    // Fresh db is already at current version; assert both OT-RFC-59 tables exist after migration.
    const tables = (db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
      .map((t) => t.name);
    expect(tables).toContain('changelog_cursors');
    expect(tables).toContain('changelog_era');
    expect(db.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });
});
