import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { promoteRecordTerms } from './promote-records.js';
import type { PromoteJob, PromoteRecordInspection } from './async-promote-queue-types.js';
import { ACTIVE_PROMOTE_STATES, PROMOTE_PAYLOAD, PROMOTE_STATE, comparePromoteJobs,
  expectBindings, literal, parseJobPayload, jobSubject } from './async-promote-queue-utils.js';

export async function readWorkerSnapshot(store: TripleStore, graphUri: string, scope: 'active' | 'running') {
  const states = scope === 'active' ? [...ACTIVE_PROMOTE_STATES] : ['running'];
  const source = scope === 'active' ? 'publisher.asyncPromote.claimNext.candidates' : 'publisher.asyncPromote.recoverExpired';
  const result = await store.query(
    `SELECT ?job ?state ?payload WHERE { GRAPH <${graphUri}> {
      VALUES ?indexed { ${states.map(state => literal(state)).join(' ')} }
      ?job <${PROMOTE_STATE}> ?indexed ; <${PROMOTE_STATE}> ?state ; <${PROMOTE_PAYLOAD}> ?payload .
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
    const indexedRunning = record.states.has('running') || record.states.has(literal('running'));
    const parsed = [...record.payloads].map(parseJobPayload).filter((job): job is PromoteJob => !!job);
    const disputedRunning = indexedRunning || parsed.some(job => job.state === 'running');
    if (disputedRunning) holders.push(...parsed);
    const job = parsed[0];
    if (job && record.states.size === 1 && record.payloads.size === 1 && subject === jobSubject(job.jobId)
      && (record.states.has(job.state) || record.states.has(literal(job.state)))) {
      jobs.push(job);
      if (job.state === 'running') recoverable.push(job);
    } else if (disputedRunning) {
      const reason = record.states.size > 1 ? 'conflicting-states'
        : record.payloads.size > 1 ? 'conflicting-payloads'
        : !job ? 'unreadable-payload'
        : subject !== jobSubject(job.jobId) ? 'subject-mismatch' : 'state-mismatch';
      inspection.push({ subject, reason });
    }
  }
  return { inspection, jobs: jobs.sort(comparePromoteJobs), holders, recoverable: recoverable.sort(comparePromoteJobs) };
}
