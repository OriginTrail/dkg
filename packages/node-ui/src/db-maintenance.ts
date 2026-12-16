// node-ui.db maintenance in steps short enough for the daemon's event loop.
//
// better-sqlite3 runs every statement on the daemon's thread, so one large
// DELETE or a VACUUM stops the whole daemon until it ends: a VACUUM of a 2 GB
// node-ui.db took about a minute, long enough for store requests to time out.
// Maintenance therefore runs as a sequence of small steps:
//   - expired rows are deleted a batch at a time;
//   - free pages go back to the OS a few hundred at a time with
//     `PRAGMA incremental_vacuum`, which needs `auto_vacuum = INCREMENTAL`;
//   - a full VACUUM runs only while the database opens, before the daemon
//     serves, and only when at least a quarter of a legacy file is free. It
//     also switches that file to incremental auto-vacuum.
// At runtime the steps run in short slices, with a pause after each slice.
// During a slice SQLite checkpoints the WAL every 250 pages instead of 1,000,
// so a checkpoint inside one of its writes stays short too.

import type Database from 'better-sqlite3';
import type { RoutineLogRetention } from './routine-log-retention.js';
import { VACUUM_FREE_PAGE_THRESHOLD, shouldVacuumNodeUiDb } from './db-vacuum-policy.js';

export interface NodeUiDbMaintenanceOptions {
  /** Rows one DELETE removes. */
  batchRows: number;
  /** Free pages one `incremental_vacuum` call returns to the OS. */
  vacuumPages: number;
  /** How long one slice of runtime maintenance may hold the event loop. */
  sliceMs: number;
  /** Pause after each slice, so other work gets at least as much time. */
  pauseMs: number;
  /**
   * SQLite's automatic WAL checkpoint, in pages, while a slice runs. It runs
   * inside the write that crosses it; at the connection's 1,000 pages it made
   * most of the slowest steps.
   */
  checkpointPages: number;
}

export const DEFAULT_NODE_UI_DB_MAINTENANCE: Readonly<NodeUiDbMaintenanceOptions> = Object.freeze({
  batchRows: 100,
  vacuumPages: 256,
  sliceMs: 20,
  pauseMs: 20,
  checkpointPages: 250,
});

export interface LogVolumePruneResult {
  deleted: number;
  status: 'more' | 'reclaim-pending' | 'done' | 'done-compacted';
}

/** One table's retention: `prune()` deletes the rows matching `where`. */
export interface NodeUiDbExpiryRule {
  table: string;
  where: string;
}

// What prune() deletes, in this order. Per run, @cutoff comes from the
// retention setting; per table, @now is the current time and @messengerCutoff
// is one day ago.
export const NODE_UI_DB_EXPIRY_RULES: readonly NodeUiDbExpiryRule[] = Object.freeze<NodeUiDbExpiryRule[]>([
  { table: 'logs', where: 'ts < @cutoff' },
  { table: 'metric_snapshots', where: 'ts < @cutoff' },
  { table: 'operation_phases', where: 'started_at < @cutoff' },
  { table: 'operations', where: 'started_at < @cutoff' },
  { table: 'query_history', where: 'ts < @cutoff' },
  { table: 'chat_messages', where: 'ts < @cutoff' },
  { table: 'chat_persistence_jobs', where: "updated_at < @cutoff AND status IN ('stored', 'failed')" },
  { table: 'notifications', where: 'ts < @cutoff' },
  { table: 'replication_events', where: 'ts < @cutoff' },
  { table: 'context_graph_join_policy_audit', where: 'ts < @cutoff' },
  // The admission ledger has its own typed lifetime. It intentionally does
  // not depend on whether the corresponding audit rows still exist. Preserve
  // the historical retention envelope for durable commit idempotency while
  // allowing fully expired reservation/commit state to age out.
  {
    table: 'context_graph_join_approval_ledger',
    where: 'reserved_at < @cutoff AND (committed_at IS NULL OR committed_at < @cutoff)',
  },
  { table: 'sync_checkpoints', where: 'expires_at < @now' },
  // Universal Messenger idempotency keys: no realistic dedup window extends
  // beyond a day. The protocol outbox is not pruned here; its max-age is store
  // policy, applied by SqliteProtocolOutboxStore.dropExpired().
  { table: 'message_idempotency', where: 'ts < @messengerCutoff' },
]);

const DAY_MS = 86_400_000;
const AUTO_VACUUM_INCREMENTAL = 2;

type Steps<T = void> = Generator<void, T, void>;
type ReclaimOutcome = 'done' | 'pending' | 'more';

function pragmaNumber(db: Database.Database, name: string): number {
  return Number(db.pragma(name, { simple: true }) ?? 0);
}

/**
 * Owns node-ui.db's time-based retention, the return of free pages to the OS
 * and WAL truncation. `DashboardDB.prune()` and `pruneLogVolumeBatch()`
 * delegate here.
 */
export class NodeUiDbMaintenance {
  private readonly opts: NodeUiDbMaintenanceOptions;
  private queue: Promise<void> = Promise.resolve();
  // A reclaim that started above the page floor runs until the freelist is
  // empty, also when the log-volume cleanup spreads it over several calls.
  private remainingVacuumCalls = 0;
  private completedReclaims = 0;
  private logVolumeReclaimed = false;

  constructor(
    private readonly db: Database.Database,
    private readonly routineLogs: Pick<RoutineLogRetention, 'hasOverflow' | 'pruneOverflowBatch'>,
    private readonly retentionDays: () => number,
    opts: Partial<NodeUiDbMaintenanceOptions> = {},
  ) {
    this.opts = { ...DEFAULT_NODE_UI_DB_MAINTENANCE, ...opts };
  }

  /**
   * Run on a new connection before `journal_mode = WAL`: SQLite fixes a new
   * file's auto-vacuum mode when it writes the first page. An existing legacy
   * file keeps its mode, and its next VACUUM converts it.
   */
  static requestIncrementalAutoVacuum(db: Database.Database): void {
    db.pragma('auto_vacuum = INCREMENTAL');
  }

  /** Retrofitted at open, including on existing databases at the current schema version. */
  static ensureExpiryIndexes(db: Database.Database): void {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_phases_started_at ON operation_phases(started_at);
      CREATE INDEX IF NOT EXISTS idx_chat_persist_status_updated ON chat_persistence_jobs(status, updated_at);`);
  }

  /**
   * The prune while the database opens, before the daemon serves: every step
   * at once, and a full VACUUM of a legacy file with a quarter of it free.
   */
  pruneAtOpen(): void {
    const steps = this.pruneSteps(true);
    while (!steps.next().done) {
      // Startup: nothing else is waiting on the event loop yet.
    }
  }

  /**
   * The runtime prune: the same retention, in slices of `sliceMs`. It never
   * rewrites the file. Calls run one after another.
   */
  prune(): Promise<void> {
    const run = this.queue.then(() => this.runInSlices(this.pruneSteps(false)));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * One step of the log-volume cleanup: a batch of routine rows over the count
   * cap, or, once none are left, one slice of free pages back to the OS.
   */
  logVolumeStep(): LogVolumePruneResult {
    return this.inSlice(() => this.logVolumeSlice());
  }

  private logVolumeSlice(): LogVolumePruneResult {
    const batch = this.routineLogs.pruneOverflowBatch();
    if (batch.hasMore) return { deleted: batch.deleted, status: 'more' };
    // A step that deleted rows does not also return pages: they wait for the next step.
    if (batch.hadOverflow && this.reclaimDue()) return { deleted: batch.deleted, status: 'more' };
    const until = performance.now() + this.opts.sliceMs;
    let reclaim: ReclaimOutcome;
    do {
      reclaim = this.reclaimStep(false, true);
    } while (reclaim === 'more' && performance.now() < until);
    if (reclaim !== 'done') {
      return { deleted: batch.deleted, status: reclaim === 'pending' ? 'reclaim-pending' : 'more' };
    }
    this.truncateWal('log-volume prune');
    const compacted = this.logVolumeReclaimed;
    this.logVolumeReclaimed = false;
    return { deleted: batch.deleted, status: compacted ? 'done-compacted' : 'done' };
  }

  /**
   * Every step of one prune. At runtime each does one bounded statement. At
   * open nothing else waits yet, so each table takes one statement.
   */
  *pruneSteps(atOpen: boolean): Steps {
    const cutoff = Date.now() - this.retentionDays() * DAY_MS;
    for (const rule of NODE_UI_DB_EXPIRY_RULES) {
      if (atOpen) this.expireAll(rule, cutoff);
      else yield* this.expireSteps(rule, cutoff);
    }
    // While routine rows above the count cap are still live, the volume pruner
    // is about to free more pages; it returns them when it is done.
    if (!this.routineLogs.hasOverflow()) {
      // A log-volume slice can finish this pass between two yields. Stop
      // here rather than starting another pass for newly freed pages.
      const completed = this.completedReclaims;
      while (completed === this.completedReclaims && this.reclaimStep(atOpen, false) === 'more') yield;
    }
    // A TRUNCATE checkpoint returns the WAL file itself to the OS. It runs even
    // when nothing was deleted: an idle node still wants its -wal reclaimed.
    this.truncateWal('prune');
  }

  private bindings(cutoff: number) {
    const now = Date.now();
    return { cutoff, now, messengerCutoff: now - DAY_MS, limit: this.opts.batchRows };
  }

  private expireAll({ table, where }: NodeUiDbExpiryRule, cutoff: number): void {
    this.db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(this.bindings(cutoff));
  }

  private *expireSteps(rule: NodeUiDbExpiryRule, cutoff: number): Steps {
    const { table, where } = rule;
    yield* this.deleteInBatches(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT @limit)`,
      this.bindings(cutoff),
    );
  }

  /** Run a DELETE of at most `params.limit` rows until one deletes fewer. */
  private *deleteInBatches(sql: string, params: Record<string, number> & { limit: number }): Steps {
    const del = this.db.prepare(sql);
    for (;;) {
      const { changes } = del.run(params);
      yield;
      if (changes < params.limit) return;
    }
  }

  /**
   * Return free pages to the OS. An incremental file gives them back
   * `vacuumPages` at a time. A legacy file can only shrink by a full VACUUM,
   * which copies every live page: that runs only at open, when at least a
   * quarter of the file is free, and it converts the file to incremental.
   */
  private reclaimStep(atOpen: boolean, forLogVolume: boolean): ReclaimOutcome {
    if (this.isIncremental()) {
      const before = pragmaNumber(this.db, 'freelist_count');
      if (before === 0) {
        if (this.remainingVacuumCalls > 0) this.completedReclaims++;
        this.remainingVacuumCalls = 0;
        return 'done';
      }
      if (this.remainingVacuumCalls === 0) {
        if (before <= VACUUM_FREE_PAGE_THRESHOLD) return 'done';
        // Share one bounded pass across both callers, even if writers free more pages.
        this.remainingVacuumCalls = Math.ceil(before / this.opts.vacuumPages) + 1;
      }
      try {
        // exec runs the whole statement. A simple pragma would only step one page.
        this.db.exec(`PRAGMA incremental_vacuum(${this.opts.vacuumPages})`);
      } catch {
        return 'pending';
      }
      this.remainingVacuumCalls -= 1;
      const after = pragmaNumber(this.db, 'freelist_count');
      if (forLogVolume && after < before) this.logVolumeReclaimed = true;
      // Yield after each successful write, including the last, before truncating the WAL.
      if (this.remainingVacuumCalls > 0) return 'more';
      this.completedReclaims++;
      return 'done';
    }
    const free = pragmaNumber(this.db, 'freelist_count');
    if (!atOpen || !shouldVacuumNodeUiDb(free, pragmaNumber(this.db, 'page_count'), false)) {
      return 'done';
    }
    try {
      this.db.exec('VACUUM');
    } catch {
      // A failed exclusive-lock/disk attempt is retried at the next open and
      // never prevents the node from running.
      return 'pending';
    }
    return 'done';
  }

  private isIncremental(): boolean {
    return pragmaNumber(this.db, 'auto_vacuum') === AUTO_VACUUM_INCREMENTAL;
  }

  /** An incremental file has pages to return: past the floor, or a return under way. */
  private reclaimDue(): boolean {
    return this.isIncremental()
      && (this.remainingVacuumCalls > 0 || pragmaNumber(this.db, 'freelist_count') > VACUUM_FREE_PAGE_THRESHOLD);
  }

  private async runInSlices(steps: Steps): Promise<void> {
    try {
      for (;;) {
        if (!this.db.open) return;
        const finished = this.inSlice(() => {
          const sliceEnd = performance.now() + this.opts.sliceMs;
          do {
            if (steps.next().done) return true;
          } while (performance.now() < sliceEnd);
          return false;
        });
        if (finished) return;
        await new Promise((resolve) => setTimeout(resolve, this.opts.pauseMs));
      }
    } finally {
      steps.return();
    }
  }

  /** One slice, with the smaller checkpoint; other writes keep the connection's. */
  private inSlice<T>(slice: () => T): T {
    const connectionPages = pragmaNumber(this.db, 'wal_autocheckpoint');
    this.db.pragma(`wal_autocheckpoint = ${this.opts.checkpointPages}`);
    try {
      return slice();
    } finally {
      this.db.pragma(`wal_autocheckpoint = ${connectionPages}`);
    }
  }

  private truncateWal(reason: string): void {
    // Another connection's open read makes a TRUNCATE checkpoint wait for the
    // busy timeout, 5 s by default, on this thread. Do not wait: report busy
    // and let the next prune retry.
    const busyTimeout = pragmaNumber(this.db, 'busy_timeout');
    this.db.pragma('busy_timeout = 0');
    try {
      // wal_checkpoint signals reader contention through its result row
      // (`busy = 1`), NOT by throwing, so a busy checkpoint leaves the WAL
      // un-truncated while looking like success. Surface it, so that a
      // silently failing reclaim is observable rather than indistinguishable
      // from a real one.
      const [checkpoint] = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{
        busy: number;
        log: number;
        checkpointed: number;
      }>;
      if (checkpoint?.busy) {
        console.warn(
          `[DashboardDB] wal_checkpoint(TRUNCATE) busy — WAL not reclaimed during ${reason} ` +
            `(log=${checkpoint.log}, checkpointed=${checkpoint.checkpointed}); retried next prune`,
        );
      }
    } catch (err) {
      // Reaching here means the pragma threw, which is distinct from the
      // handled busy case above. Log it (don't swallow) so that if a future
      // SQLite / better-sqlite3 change turns lock or I/O errors into throws,
      // the stalled WAL reclaim is visible in the daemon log instead of only
      // showing up later as unexplained disk growth. Never block prune.
      console.warn(
        `[DashboardDB] wal_checkpoint(TRUNCATE) failed — WAL not reclaimed during ${reason}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.db.pragma(`busy_timeout = ${busyTimeout}`);
    }
  }
}
