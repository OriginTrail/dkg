import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { promoteRecordTerms, recordValues, workerRecord } from './promote-records.js';
import type { PromoteLeaseSchedule } from './promote-lease-schedule.js';
import { countLeaseRecovery } from './async-promote-recovery-policy.js';
import type { PromoteJob, PromoteRecordInspection, PromoteRecoverySummary } from './async-promote-queue-types.js';
import { ACTIVE_PROMOTE_STATES, PROMOTE_PAYLOAD, PROMOTE_STATE, comparePromoteJobs,
  expectBindings, literal, classifyJobPayload, knownPromoteJob } from './async-promote-queue-utils.js';

export async function readWorkerSnapshot(store: TripleStore, graphUri: string, scope: 'active' | 'running') {
  const states = scope === 'active' ? [...ACTIVE_PROMOTE_STATES] : ['running'];
  const source = scope === 'active' ? 'publisher.asyncPromote.claimNext.candidates' : 'publisher.asyncPromote.recoverExpired';
  // Keep the state join in one graph. Blazegraph can lose bindings when a
  // DISTINCT subject subquery feeds a UNION. Outer DISTINCT collapses multiple
  // active matches without multiplying states by payloads.
  const result = await store.query(
    `SELECT DISTINCT ?job ?state ?payload WHERE {
      GRAPH <${graphUri}> {
        VALUES ?indexed { ${states.map(state => literal(state)).join(' ')} }
        ?job <${PROMOTE_STATE}> ?indexed .
        { { ?job <${PROMOTE_STATE}> ?state } UNION { ?job <${PROMOTE_PAYLOAD}> ?payload } }
      }
    }`,
    controlStoreOptions('share', source),
  );
  // The state filter selects subjects. Inspect ALL their states, including any
  // terminal sibling, before letting either recovery or claim rewrite a row.
  const subjects = promoteRecordTerms(expectBindings(result));
  const inspection: PromoteRecordInspection[] = [];
  const jobs: PromoteJob[] = [];
  const holders: PromoteJob[] = [];
  const recoverable: PromoteJob[] = [];
  for (const [subject, record] of subjects) {
    const assessed = workerRecord(subject, recordValues(record));
    const readable = assessed.job ? [assessed.job] : [...record.payloads].map(term => knownPromoteJob(classifyJobPayload(term)))
      .filter((job): job is PromoteJob => job !== null);
    if (record.states.has('running') || record.states.has(literal('running'))
      || readable.some(job => job.state === 'running')) holders.push(...readable);
    if (assessed.inspection) inspection.push(assessed.inspection);
    if (!assessed.job) continue;
    jobs.push(assessed.job);
    if (assessed.job.state === 'running') recoverable.push(assessed.job);
  }
  return { inspection, jobs: jobs.sort(comparePromoteJobs), holders, recoverable: recoverable.sort(comparePromoteJobs) };
}

export interface RecoveryWork {
  collect?(records: readonly PromoteRecordInspection[]): void;
  complete?(scope: 'active' | 'running'): void;
  observe(job: PromoteJob): void;
  recover(job: PromoteJob, now: number): Promise<'reclaimed' | 'abandoned' | 'pending'>;
}

export function leaseReconciliation(store: TripleStore, graph: string, leases: PromoteLeaseSchedule, now: number, work: RecoveryWork) {
  const read = async (scope: 'active' | 'running') => {
    const snapshot = await readWorkerSnapshot(store, graph, scope);
    work.collect?.(snapshot.inspection);
    work.complete?.(scope);
    for (const job of snapshot.jobs) work.observe(job);
    return snapshot;
  };
  const reconcile = async (scope: 'running' | 'active') => {
    const finish = leases.beginRead();
    const snapshot = await read(scope);
    const summary: PromoteRecoverySummary = { reclaimed: 0, abandoned: 0 };
    if (snapshot.inspection.length) summary.inspection = snapshot.inspection;
    let next = Infinity;
    for (const job of snapshot.recoverable) {
      const expiresAt = job.lease?.expiresAt ?? 0;
      if (expiresAt > now) { next = Math.min(next, expiresAt); continue; }
      const result = await work.recover(job, now);
      if (result === 'pending') { next = 0; continue; }
      countLeaseRecovery(summary, result);
    }
    const changed = summary.reclaimed + summary.abandoned > 0;
    finish(next, changed);
    return { summary, changed, snapshot };
  };
  return {
    recoverRunning: () => reconcile('running'),
    async candidates() {
      const active = await reconcile('active');
      // A recovery write invalidates the claim view. A fresh read must not
      // publish a lease hint until it has itself been checked for expiry.
      return active.changed ? read('active') : active.snapshot;
    },
  };
}
