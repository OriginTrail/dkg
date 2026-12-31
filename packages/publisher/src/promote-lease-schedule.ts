import { asGraphWriteRevisionSource, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob, PromoteRecoverySummary } from './async-promote-queue-types.js';
import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import { readWorkerSnapshot } from './promote-worker-snapshot.js';
import { damagedLeaseExpiry, type DamagedRecord } from './promote-records.js';
import type { InspectionScan } from './promote-record-inspection.js';

// A queue's hint belongs to its store and graph. Alternate wrappers rely on
// all-writer generation changes. Local coverage may skip scans only during the bounded idle window.
type Hint = { revision: number; next: number };
/** A lease that can't be ended yet is looked at again after this time, not on every poll. */
const RETRY_PENDING_MS = 1_000;
const storeHints = new WeakMap<TripleStore, Map<string, Hint>>();

export class PromoteLeaseSchedule {
  private readonly hints: Map<string, Hint>;
  private readonly revisions;
  private idleUntil = 0;
  private observedExpiry = 0;

  constructor(private readonly store: TripleStore, private readonly graph: string) {
    this.hints = storeHints.get(store) ?? new Map<string, Hint>();
    storeHints.set(store, this.hints);
    this.revisions = asGraphWriteRevisionSource(store);
  }

  private revision(): number | undefined {
    if (this.revisions?.writeRevisionCoverage !== 'all-writers') return;
    const revision = this.revisions.getWriteRevision(this.graph);
    return revision.stable ? revision.generation : undefined;
  }

  wake(): void {
    this.idleUntil = 0;
    this.observedExpiry = 0;
  }

  noteIdle(now: number, jobs: PromoteJob[]): void {
    this.idleUntil = jobs.reduce((deadline, { attempt: { nextRetryAt } }) =>
      nextRetryAt !== undefined && nextRetryAt > now ? Math.min(deadline, nextRetryAt) : deadline, now + 1_000);
  }

  #needsRecovery(now: number, idle: boolean) {
    if (this.revisions?.writeRevisionCoverage !== 'all-writers') return !idle || now >= this.observedExpiry;
    const hint = this.hints.get(this.graph);
    return !hint || now >= hint.next || hint.revision !== this.revision();
  }

  private plan(now: number, scheduled: boolean) {
    const idle = scheduled && now < this.idleUntil && now < this.observedExpiry;
    return { idle, checkRunning: this.#needsRecovery(now, idle) };
  }

  /** Only an unchanged, stable all-writers snapshot can skip the next recovery read. */
  private beginRead() {
    this.hints.delete(this.graph);
    const revision = this.revision();
    return (next: number, changed: boolean) => {
      this.observedExpiry = next;
      if (revision !== undefined && !changed && this.revision() === revision) {
        if (this.hints.size >= 512) this.hints.delete(this.hints.keys().next().value!);
        this.hints.set(this.graph, { revision, next });
      }
    };
  }
  reconcile(now: number, work: RecoveryWork, scan: InspectionScan) {
    const read = async (scope: 'active' | 'running') => {
      const snapshot = await readWorkerSnapshot(this.store, this.graph, scope);
      scan.collect(snapshot.inspection);
      for (const job of snapshot.jobs) work.observe(job);
      return snapshot;
    };
    const reconcile = async (scope: 'running' | 'active') => {
      const finish = this.beginRead();
      const snapshot = await read(scope);
      const summary: PromoteRecoverySummary = { reclaimed: 0, abandoned: 0 };
      // Count after each committed write, including when a later write fails.
      const committed = (outcome: 'reclaimed' | 'abandoned') => {
        summary[outcome]++;
        asyncAdmissionUsage.recordShareLeaseOutcome(outcome);
      };
      if (snapshot.inspection.length) summary.inspection = snapshot.inspection;
      let next = Infinity;
      for (const job of snapshot.recoverable) {
        const expiresAt = job.lease?.expiresAt ?? 0;
        if (expiresAt > now) { next = Math.min(next, expiresAt); continue; }
        const result = await work.recover(job, now);
        if (result === 'pending') { next = Math.min(next, now + RETRY_PENDING_MS); continue; }
        committed(result);
      }
      // A damaged record can be neither cancelled nor cleared, so its lease ends it as well.
      for (const record of snapshot.damaged) {
        const expiresAt = damagedLeaseExpiry(record);
        if (expiresAt > now) { next = Math.min(next, expiresAt); continue; }
        const result = await work.endDamaged(record, now);
        if (result === 'pending') { next = Math.min(next, now + RETRY_PENDING_MS); continue; }
        committed(result);
      }
      const changed = summary.reclaimed + summary.abandoned > 0;
      finish(next, changed);
      return { summary, changed, snapshot };
    };
    return {
      async startup() {
        const { summary } = await reconcile('running');
        scan.complete();
        return summary;
      },
      candidates: async (scheduled: boolean) => {
        const { idle, checkRunning } = this.plan(now, scheduled);
        // Recover due jobs before risking a timeout in the broader scan.
        const recovered = checkRunning && (await reconcile('running')).changed;
        if (idle && !recovered) return null;
        const active = await reconcile('active');
        // A recovery write invalidates the claim view. A fresh read must not
        // publish a lease hint until it has itself been checked for expiry.
        const snapshot = active.changed ? await read('active') : active.snapshot;
        scan.complete();
        return snapshot;
      },
    };
  }
}

export interface RecoveryWork {
  observe(job: PromoteJob): void;
  recover(job: PromoteJob, now: number): Promise<'reclaimed' | 'abandoned' | 'pending'>;
  endDamaged(record: DamagedRecord, now: number): Promise<'reclaimed' | 'abandoned' | 'pending'>;
}
