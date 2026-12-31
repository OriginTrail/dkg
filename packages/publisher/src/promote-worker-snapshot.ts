import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { promoteRecordTerms, claimRecord, type DamagedRecord } from './promote-records.js';
import type { PromoteJob, PromoteRecordInspection } from './async-promote-queue-types.js';
import { ACTIVE_PROMOTE_STATES, PROMOTE_PAYLOAD, PROMOTE_STATE, comparePromoteJobs,
  expectBindings, literal } from './async-promote-queue-utils.js';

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
  const damaged: DamagedRecord[] = [];
  for (const [subject, record] of subjects) {
    const assessed = claimRecord(subject, record);
    holders.push(...assessed.holders);
    if (assessed.inspection) inspection.push(assessed.inspection);
    if (assessed.damaged) damaged.push(assessed.damaged);
    if (!assessed.job) continue;
    jobs.push(assessed.job);
    if (assessed.job.state === 'running') recoverable.push(assessed.job);
  }
  return { inspection, damaged, jobs: jobs.sort(comparePromoteJobs), holders, recoverable: recoverable.sort(comparePromoteJobs) };
}
