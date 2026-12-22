import { asGraphWriteRevisionSource, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob, PromoteRecoverySummary, PromoteWorkScheduler } from './async-promote-queue-types.js';

import { readWorkerSnapshot } from './promote-worker-snapshot.js';
import { countLeaseRecovery } from './async-promote-recovery-policy.js';

export interface RecoveryWork {
  observe(job: PromoteJob): void;
  recover(job: PromoteJob, now: number): Promise<'reclaimed' | 'abandoned' | 'pending'>;
}

// A queue's hint belongs to its store and graph. Alternate wrappers rely on
// all-writer generation changes. Local coverage may skip scans only during the bounded idle window.
type Hint = { revision: number; next: number };
const storeHints = new WeakMap<TripleStore, Map<string, Hint>>();

export class PromoteLeaseSchedule {
  private readonly hints: Map<string, Hint>;
  private readonly revisions;
  private idleUntil = 0;
  private observedExpiry = 0;
  private reported = new Map<string, string>();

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

  async claimSnapshot(now: number, work: RecoveryWork, scheduler?: PromoteWorkScheduler) {
    const idle = !!scheduler && now < this.idleUntil;
    const hint = this.hints.get(this.graph);
    const revision = this.revision();
    const due = revision === undefined
      ? this.revisions?.writeRevisionCoverage === 'all-writers' || !idle || now >= this.observedExpiry
      : !hint || now >= hint.next || hint.revision !== revision;
    if (due) {
      const summary = await this.recoverRunning(now, work);
      if (idle && !summary.reclaimed && !summary.abandoned) return null;
    } else if (idle) return null;
    const { snapshot, changed } = await this.#scan('active', now, work);
    if (scheduler?.onInspectionRequired) {
      const previous = this.reported;
      this.reported = new Map();
      for (const record of snapshot.inspection) {
        if (previous.get(record.subject) !== record.reason) {
          try { scheduler.onInspectionRequired(record); } catch { /* Diagnostics cannot block valid jobs. */ }
        }
        this.reported.set(record.subject, record.reason);
      }
    }
    // A reclaimed lease can turn the very same row into a candidate.
    return changed ? this.#read('active', work) : snapshot;
  }

  async recoverRunning(now: number, work: RecoveryWork): Promise<PromoteRecoverySummary> {
    return (await this.#scan('running', now, work)).summary;
  }

  async #read(scope: 'active' | 'running', work: RecoveryWork) {
    const snapshot = await readWorkerSnapshot(this.store, this.graph, scope);
    for (const job of snapshot.jobs) work.observe(job);
    return snapshot;
  }

  async #scan(scope: 'active' | 'running', now: number, work: RecoveryWork) {
    this.hints.delete(this.graph);
    const revision = this.revision();
    const snapshot = await this.#read(scope, work);
    const { next, changed, summary } = await this.#reconcile(now, snapshot.recoverable, work);
    this.observedExpiry = next;
    if (snapshot.inspection.length) summary.inspection = snapshot.inspection;
    if (revision !== undefined && !changed && this.revision() === revision) {
      if (this.hints.size >= 512) this.hints.delete(this.hints.keys().next().value!);
      this.hints.set(this.graph, { revision, next });
    }
    return { snapshot, summary, changed };
  }

  async #reconcile(now: number, running: PromoteJob[], work: RecoveryWork) {
    const summary: PromoteRecoverySummary = { reclaimed: 0, abandoned: 0 };

    let next = Infinity;
    let changed = false;
    for (const job of running) {
      const expiresAt = job.lease?.expiresAt ?? 0;
      if (expiresAt > now) { next = Math.min(next, expiresAt); continue; }
      const result = await work.recover(job, now);
      if (result === 'pending') { next = 0; continue; }
      countLeaseRecovery(summary, result);
      changed = true;
    }
    return { next, summary, changed };
  }
}
