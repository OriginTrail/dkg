// SPDX-License-Identifier: Apache-2.0
/**
 * The prover's WAL: a write that fails is logged and dropped, never thrown.
 *
 * The WAL is for diagnostics and future crash recovery; nothing reads it back
 * to decide a proof. A write can still fail, for example with ENOSPC on a full
 * disk. If that failure ended the tick, no proof would be submitted for the
 * period, although the challenge transaction may already have been sent. So
 * the tick goes on without that WAL entry.
 *
 * A failure is logged once per recent proof period. Each tick writes several
 * entries, and the loop retries a period until it ends, so a full disk would
 * otherwise log dozens of identical lines per period.
 */

import type { PeriodKey, ProverWal, ProverWalEntry } from './wal.js';

/** The logging the wrapper needs; the prover's logger provides it. */
export interface WalFailureLog {
  warn(event: string, fields: Record<string, unknown>): void;
}

export class BestEffortProverWal implements ProverWal {
  /** Retain recent periods across interleaved ticks and short reorgs, with bounded memory. */
  private readonly loggedPeriods = new Set<string>();

  constructor(
    private readonly wal: ProverWal,
    private readonly log: WalFailureLog,
  ) {}

  async append(entry: ProverWalEntry): Promise<void> {
    try {
      await this.wal.append(entry);
    } catch (err) {
      const period = `${entry.identityId}:${entry.epoch}:${entry.periodStartBlock}`;
      if (this.loggedPeriods.has(period)) return;
      if (this.loggedPeriods.size >= 64) this.loggedPeriods.delete(this.loggedPeriods.values().next().value!);
      this.loggedPeriods.add(period);
      try {
        const code = (err as { code?: unknown } | null)?.code;
        const warning = this.log.warn('rs.wal.append-failed', {
          status: entry.status,
          epoch: entry.epoch,
          periodStart: entry.periodStartBlock,
          ...(typeof code === 'string' ? { code } : {}),
          err: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
        // A void callback may be async. Never wait for logging on the proof path.
        void Promise.resolve(warning).catch(() => undefined);
      } catch {
        // The warning is best-effort too: a logger that fails, for example
        // on the same full disk, must not stop the proof either.
      }
    }
  }

  readAll(): Promise<ProverWalEntry[]> {
    return this.wal.readAll();
  }

  latestFor(key: PeriodKey): Promise<ProverWalEntry | undefined> {
    return this.wal.latestFor(key);
  }

  close(): Promise<void> {
    return this.wal.close();
  }
}
