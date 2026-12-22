import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob } from './async-promote-queue-types.js';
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
  const subjects = new Map<string, { payloads: Set<string>; states: Set<string> }>();
  for (const row of expectBindings(result)) {
    const id = row['job'];
    if (!id || !row['state'] || !row['payload']) continue;
    const record = subjects.get(id) ?? { payloads: new Set<string>(), states: new Set<string>() };
    record.states.add(row['state']);
    record.payloads.add(row['payload']);
    subjects.set(id, record);
  }
  const jobs: PromoteJob[] = [];
  const holders: PromoteJob[] = [];
  const recoverable: PromoteJob[] = [];
  for (const [subject, record] of subjects) {
    for (const payload of record.payloads) {
      const job = parseJobPayload(payload);
      if (!job) continue;
      const running = job.state === 'running';
      if (running || record.states.has('running') || record.states.has(literal('running'))) holders.push(job);
      if (record.states.size !== 1 || record.payloads.size !== 1 || subject !== jobSubject(job.jobId)) continue;
      if (!record.states.has(job.state) && !record.states.has(literal(job.state))) continue;
      jobs.push(job);
      if (running) recoverable.push(job);
    }
  }
  return { jobs: jobs.sort(comparePromoteJobs), holders, recoverable: recoverable.sort(comparePromoteJobs) };
}
