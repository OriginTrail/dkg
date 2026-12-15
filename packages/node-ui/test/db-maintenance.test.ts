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

  it('reads a table without an index on its expiry column scanRows rows at a time, deleting batchRows at most', () => {
    const insert = dashboard.db.prepare(
      `INSERT INTO operation_phases (operation_id, phase, started_at) VALUES ('op', 'p', ?)`,
    );
    dashboard.db.transaction(() => {
      for (let i = 0; i < 1_000; i += 1) insert.run(i % 2 === 0 ? Date.now() - 2 * DAY : Date.now());
    })();
    const steps = new NodeUiDbMaintenance(dashboard.db, noRoutineOverflow, () => 1, {
      batchRows: 30,
      scanRows: 100,
    }).pruneSteps(false);

    const remaining: number[] = [1_000];
    while (!steps.next().done) remaining.push(count(`SELECT COUNT(*) AS n FROM operation_phases`));

    const deletedPerStep = remaining.slice(1).map((n, i) => remaining[i] - n).filter((n) => n > 0);
    // Ten windows of 100 rows, each with 50 expired: a batch of 30, then the last 20.
    expect(deletedPerStep).toEqual(Array.from({ length: 10 }, () => [30, 20]).flat());
    expect(count(`SELECT COUNT(*) AS n FROM operation_phases WHERE started_at < ${Date.now() - DAY}`)).toBe(0);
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
      scanRows: 100,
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
