import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { promoteRecordTerms, assessPromoteRecord } from './promote-records.js';
import type { PromoteJob, PromoteRecordInspection } from './async-promote-queue-types.js';
import { ACTIVE_PROMOTE_STATES, PROMOTE_PAYLOAD, PROMOTE_STATE, comparePromoteJobs,
  expectBindings, literal, jobSubject, knownPromoteJob } from './async-promote-queue-utils.js';

function workerRecord(subject: string, record: Parameters<typeof assessPromoteRecord>[1]) {
  const { matches, payloads } = assessPromoteRecord(subject, record, 'worker');
  const readable = payloads.map(knownPromoteJob).filter((job): job is PromoteJob => job !== null);
  const job = readable[0];
  if (matches && job) return { job, readable };
  const reason: PromoteRecordInspection['reason'] = record.states.size > 1 ? 'conflicting-states'
    : record.payloads.size > 1 ? 'conflicting-payloads'
    : !job ? 'unreadable-payload'
    : subject !== jobSubject(job.jobId) ? 'subject-mismatch' : 'state-mismatch';
  return { inspection: { subject, reason }, readable };
}

export async function readWorkerSnapshot(store: TripleStore, graphUri: string, scope: 'active' | 'running') {
  const states = scope === 'active' ? [...ACTIVE_PROMOTE_STATES] : ['running'];
  const source = scope === 'active' ? 'publisher.asyncPromote.claimNext.candidates' : 'publisher.asyncPromote.recoverExpired';
  const result = await store.query(
    `SELECT ?job ?state ?payload WHERE { GRAPH <${graphUri}> {
      VALUES ?indexed { ${states.map(state => literal(state)).join(' ')} }
      ?job <${PROMOTE_STATE}> ?indexed ; <${PROMOTE_STATE}> ?state .
      OPTIONAL { ?job <${PROMOTE_PAYLOAD}> ?payload }
    } }`,
    controlStoreOptions('share', source),
  );
  // The state filter selects subjects. Inspect ALL their states, including any
  // terminal sibling, before letting either recovery or claim rewrite a row.
  const subjects = promoteRecordTerms(expectBindings(result), 'worker');
  const inspection: PromoteRecordInspection[] = [];
  const jobs: PromoteJob[] = [];
  const holders: PromoteJob[] = [];
  const recoverable: PromoteJob[] = [];
  for (const [subject, record] of subjects) {
    const assessed = workerRecord(subject, record);
    if (record.states.has('running') || record.states.has(literal('running'))
      || assessed.readable.some(job => job.state === 'running')) holders.push(...assessed.readable);
    if (assessed.inspection) inspection.push(assessed.inspection);
    if (!assessed.job) continue;
    jobs.push(assessed.job);
    if (assessed.job.state === 'running') recoverable.push(assessed.job);
  }
  return { inspection, jobs: jobs.sort(comparePromoteJobs), holders, recoverable: recoverable.sort(comparePromoteJobs) };
}

/** Recheck all state and payload bindings in bounded decision order under the mutation lock. */
export async function readConsistentFailures(store: TripleStore, graph: string, ids: string[]) {
  const subjects = ids.map(jobSubject);
  const result = await store.query(
    `SELECT ?job ?payload ?state WHERE { GRAPH <${graph}> {
      VALUES ?job { ${subjects.map(id => `<${id}>`).join(' ')} }
      ?job <${PROMOTE_STATE}> ?state .
      OPTIONAL { ?job <${PROMOTE_PAYLOAD}> ?payload }
    } }`,
    controlStoreOptions('share', 'publisher.asyncPromote.recoverPostCommit.payloads'),
  );
  const records = promoteRecordTerms(expectBindings(result), 'worker');
  const jobs: PromoteJob[] = [];
  const inspection: PromoteRecordInspection[] = [];
  for (const subject of subjects) {
    const record = records.get(subject);
    if (!record) continue;
    const { job, inspection: problem } = workerRecord(subject, record);
    if (problem) inspection.push(problem);
    if (job?.state === 'failed') jobs.push(job);
  }
  return { jobs, inspection };
}
