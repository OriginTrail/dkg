import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardDB } from '../src/db.js';
import { NODE_UI_DB_EXPIRY_RULES, NodeUiDbMaintenance } from '../src/db-maintenance.js';

const DAY = 86_400_000;
const noRoutineOverflow = {
  hasOverflow: () => false,
  pruneOverflowBatch: () => ({ deleted: 0, hadOverflow: false, hasMore: false }),
};

let dir: string;
let dashboard: DashboardDB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-db-maintenance-steps-'));
  dashboard = new DashboardDB({ dataDir: dir, retentionDays: 365 });
});

afterEach(() => {
  dashboard.close();
  rmSync(dir, { recursive: true, force: true });
});

function count(sql: string): number {
  return (dashboard.db.prepare(sql).get() as { n: number }).n;
}

describe('NodeUiDbMaintenance steps', () => {
  it('covers the tables prune() has always covered, in the same order', () => {
    expect(NODE_UI_DB_EXPIRY_RULES.map((rule) => rule.table)).toEqual([
      'logs',
      'metric_snapshots',
      'operation_phases',
      'operations',
      'query_history',
      'chat_messages',
      'chat_persistence_jobs',
      'notifications',
      'replication_events',
      'context_graph_join_policy_audit',
      'context_graph_join_approval_ledger',
      'sync_checkpoints',
      'message_idempotency',
    ]);
  });

  it('runs one statement of at most batchRows rows per step', () => {
    const insert = dashboard.db.prepare(
      `INSERT INTO logs (ts, level, module, message) VALUES (?, 'warn', 'test', 'old')`,
    );
    for (let i = 0; i < 250; i += 1) insert.run(Date.now() - 2 * DAY);
    const steps = new NodeUiDbMaintenance(dashboard.db, noRoutineOverflow, () => 1, { batchRows: 100 })
      .pruneSteps(false);

    const remaining: number[] = [];
    while (!steps.next().done) remaining.push(count(`SELECT COUNT(*) AS n FROM logs`));

    // logs is the first rule; its third batch is short, which ends the rule.
    expect(remaining.slice(0, 3)).toEqual([150, 50, 0]);
  });

  it('expires interleaved phases in bounded indexed batches', () => {
    const insert = dashboard.db.prepare(
      `INSERT INTO operation_phases (operation_id, phase, started_at) VALUES ('op', 'p', ?)`,
    );
    dashboard.db.transaction(() => {
      for (let i = 0; i < 1_000; i += 1) insert.run(i % 2 === 0 ? Date.now() - 2 * DAY : Date.now());
    })();
    const steps = new NodeUiDbMaintenance(dashboard.db, noRoutineOverflow, () => 1, {
      batchRows: 30,
    }).pruneSteps(false);

    const remaining: number[] = [1_000];
    while (!steps.next().done) remaining.push(count(`SELECT COUNT(*) AS n FROM operation_phases`));

    const deletedPerStep = remaining.slice(1).map((n, i) => remaining[i] - n).filter((n) => n > 0);
    expect(deletedPerStep).toEqual([...Array(16).fill(30), 20]);
    expect(count(`SELECT COUNT(*) AS n FROM operation_phases WHERE started_at < ${Date.now() - DAY}`)).toBe(0);
  });

  it('installs both expiry indexes on reopen and retains recent and unfinished jobs', () => {
    dashboard.db.exec('DROP INDEX idx_phases_started_at; DROP INDEX idx_chat_persist_status_updated');
    dashboard.close();
    dashboard = new DashboardDB({ dataDir: dir, retentionDays: 365 });
    const db = dashboard.db;
    for (const [table, index] of [
      ['operation_phases', 'idx_phases_started_at'],
      ['chat_persistence_jobs', 'idx_chat_persist_status_updated'],
    ]) {
      const rule = NODE_UI_DB_EXPIRY_RULES.find(r => r.table === table)!;
      const plan = db.prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE rowid IN
        (SELECT rowid FROM ${table} WHERE ${rule.where} LIMIT @limit)`).all({ cutoff: Date.now(), limit: 10 });
      expect(JSON.stringify(plan)).toContain(index);
    }
    const add = db.prepare(`INSERT INTO chat_persistence_jobs
      (turn_id,session_id,user_message,assistant_reply,status,next_attempt_at,queued_at,updated_at)
      VALUES (?, 'session', 'q', 'a', ?, 0, 0, ?)`);
    for (const status of ['stored', 'failed', 'pending']) {
      add.run(status + '-old', status, Date.now() - 2 * DAY);
      add.run(status + '-new', status, Date.now());
    }
    const maintenance = new NodeUiDbMaintenance(db, noRoutineOverflow, () => 1, { batchRows: 1 });
    for (const _step of maintenance.pruneSteps(false)) { /* drain */ }
    expect(db.prepare('SELECT turn_id FROM chat_persistence_jobs ORDER BY turn_id').pluck().all())
      .toEqual(['failed-new', 'pending-new', 'pending-old', 'stored-new']);
  });

  it('continues a single reclaim below the threshold across time and volume slices', () => {
    const db = dashboard.db;
    db.exec('CREATE TABLE scratch (b BLOB)');
    db.exec('WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1300) '
      + 'INSERT INTO scratch SELECT zeroblob(3500) FROM n; DROP TABLE scratch');
    const maintenance = new NodeUiDbMaintenance(db, noRoutineOverflow, () => 1, { vacuumPages: 500, sliceMs: 0 });
    const pages = () => Number(db.pragma('freelist_count', { simple: true }));
    expect(pages()).toBeGreaterThan(1000);
    expect(maintenance.logVolumeStep().status).toBe('more');
    expect(pages()).toBeLessThan(1000);
    for (const _step of maintenance.pruneSteps(false)) { /* drain */ }
    expect(pages()).toBe(0);
    expect(maintenance.logVolumeStep().status).toBe('done-compacted');
    expect(maintenance.logVolumeStep().status).toBe('done');
  });

  it('does not extend the shared reclaim budget when a writer frees more pages each slice', () => {
    const db = dashboard.db;
    db.exec(`CREATE TABLE writer (id INTEGER PRIMARY KEY, payload BLOB);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4000)
      INSERT INTO writer SELECT i, zeroblob(3500) FROM n;
      DELETE FROM writer WHERE id <= 1300;`);
    const pages = () => Number(db.pragma('freelist_count', { simple: true }));
    const maintenance = new NodeUiDbMaintenance(db, noRoutineOverflow, () => 365, { vacuumPages: 500, sliceMs: 0 });
    const steps = maintenance.pruneSteps(false);
    for (const _rule of NODE_UI_DB_EXPIRY_RULES) expect(steps.next().done).toBe(false);
    expect(Math.ceil(pages() / 500) + 1).toBe(4);
    const freeMore = db.prepare('DELETE FROM writer WHERE id <= ?');
    for (let call = 1; call <= 4; call++) {
      const before = pages();
      if (call % 2 === 1) expect(steps.next().done).toBe(false);
      else expect(maintenance.logVolumeStep().status).toBe(call === 4 ? 'done-compacted' : 'more');
      expect(before - pages()).toBe(500);
      if (call < 4) freeMore.run(1300 + 600 * call);
    }
    expect(pages()).toBeGreaterThan(1000);
    const afterBudget = pages();
    expect(steps.next().done).toBe(true);
    expect(pages()).toBe(afterBudget);
  });

  it('deletes every table in one statement at open, when nothing else waits on the event loop', () => {
    const log = dashboard.db.prepare(
      `INSERT INTO logs (ts, level, module, message) VALUES (?, 'warn', 'test', 'old')`,
    );
    const phase = dashboard.db.prepare(
      `INSERT INTO operation_phases (operation_id, phase, started_at) VALUES ('op', 'p', ?)`,
    );
    dashboard.db.transaction(() => {
      for (let i = 0; i < 2_500; i += 1) {
        log.run(Date.now() - 2 * DAY);
        phase.run(Date.now() - 2 * DAY);
      }
    })();
    const steps = new NodeUiDbMaintenance(dashboard.db, noRoutineOverflow, () => 1, {
      batchRows: 100,
    }).pruneSteps(true);

    expect(steps.next().done).toBe(true);
    expect(count(`SELECT COUNT(*) AS n FROM logs`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM operation_phases`)).toBe(0);
  });

  it('checkpoints the WAL every checkpointPages pages during a slice and keeps the connection\'s own setting between', async () => {
    const raw = dashboard.db;
    const insert = raw.prepare(`INSERT INTO logs (ts, level, module, message) VALUES (?, 'warn', 'test', ?)`);
    const message = 'x'.repeat(4_000);
    raw.transaction(() => {
      for (let i = 0; i < 1_000; i += 1) insert.run(Date.now() - 2 * DAY, message);
    })();
    raw.pragma('wal_checkpoint(TRUNCATE)');
    const walPath = join(dir, 'node-ui.db-wal');
    const maintenance = new NodeUiDbMaintenance(raw, noRoutineOverflow, () => 1, {
      batchRows: 10,
      vacuumPages: 16,
      sliceMs: 0,
      pauseMs: 0,
      checkpointPages: 20,
    });

    let largestWal = 0;
    const between: number[] = [];
    let settled = false;
    const run = maintenance.prune().finally(() => { settled = true; });
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      largestWal = Math.max(largestWal, statSync(walPath).size);
      between.push(Number(raw.pragma('wal_autocheckpoint', { simple: true })));
    }
    await run;

    expect(count(`SELECT COUNT(*) AS n FROM logs`)).toBe(0);
    // 1,000 pages of rows left through the WAL, but it never held more than a
    // few dozen pages: one statement past the 20-page checkpoint.
    expect(largestWal).toBeLessThan(100 * 4_096);
    expect(between.length).toBeGreaterThan(10);
    expect(between.every((pages) => pages === 1_000)).toBe(true);
  });

  it('returns vacuumPages free pages to the OS per reclaim step', () => {
    const raw = dashboard.db;
    raw.exec(`CREATE TABLE freed_fixture (payload BLOB NOT NULL)`);
    const insert = raw.prepare(`INSERT INTO freed_fixture (payload) VALUES (zeroblob(4096))`);
    raw.transaction(() => {
      for (let i = 0; i < 2_000; i += 1) insert.run();
    })();
    raw.exec(`DROP TABLE freed_fixture`);
    const freelist = () => Number(raw.pragma('freelist_count', { simple: true }));
    const before = freelist();
    expect(before).toBeGreaterThan(2_000);
    const steps = new NodeUiDbMaintenance(raw, noRoutineOverflow, () => 365, { vacuumPages: 64 })
      .pruneSteps(false);

    let after = before;
    while (after === before && !steps.next().done) after = freelist();

    // One `incremental_vacuum(64)` call: 64 pages, not the single page that a
    // statement stepped only once would return.
    expect(before - after).toBe(64);
  });

  it('never runs a full VACUUM outside the open, even on a legacy file with most of it free', () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'dkg-db-maintenance-legacy-'));
    const legacy = new DashboardDB({ dataDir: legacyDir, retentionDays: 365 });
    try {
      // Rewrite the file as a legacy (auto_vacuum = NONE) one, then free most of it.
      legacy.db.pragma('auto_vacuum = NONE');
      legacy.db.exec('VACUUM');
      expect(Number(legacy.db.pragma('auto_vacuum', { simple: true }))).toBe(0);
      legacy.db.exec(`CREATE TABLE freed_fixture (payload BLOB NOT NULL)`);
      const insert = legacy.db.prepare(`INSERT INTO freed_fixture (payload) VALUES (zeroblob(4096))`);
      legacy.db.transaction(() => {
        for (let i = 0; i < 3_000; i += 1) insert.run();
      })();
      legacy.db.exec(`DROP TABLE freed_fixture`);
      const pages = Number(legacy.db.pragma('page_count', { simple: true }));

      const steps = new NodeUiDbMaintenance(legacy.db, noRoutineOverflow, () => 365).pruneSteps(false);
      while (!steps.next().done) {
        // run every step
      }
      expect(Number(legacy.db.pragma('page_count', { simple: true }))).toBe(pages);

      const atOpen = new NodeUiDbMaintenance(legacy.db, noRoutineOverflow, () => 365).pruneSteps(true);
      while (!atOpen.next().done) {
        // run every step
      }
      expect(Number(legacy.db.pragma('page_count', { simple: true }))).toBeLessThan(pages / 2);
    } finally {
      legacy.close();
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
