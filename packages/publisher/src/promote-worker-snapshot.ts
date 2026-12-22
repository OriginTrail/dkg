import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob } from './async-promote-queue-types.js';
import { ACTIVE_PROMOTE_STATES, PROMOTE_PAYLOAD, PROMOTE_STATE, comparePromoteJobs,
  expectBindings, literal, parseJobPayload } from './async-promote-queue-utils.js';

export async function readWorkerSnapshot(store: TripleStore, graphUri: string, scope: 'active' | 'running') {
  const states = scope === 'active' ? [...ACTIVE_PROMOTE_STATES] : ['running'];
  const source = scope === 'active' ? 'publisher.asyncPromote.claimNext.candidates' : 'publisher.asyncPromote.recoverExpired';
  const result = await store.query(
    `SELECT ?state ?payload WHERE { GRAPH <${graphUri}> { ?job <${PROMOTE_STATE}> ?state ; <${PROMOTE_PAYLOAD}> ?payload . VALUES ?state { ${states.map(state => literal(state)).join(' ')} } } }`,
    controlStoreOptions('share', source),
  );
  const jobs: PromoteJob[] = [];
  const disputed: PromoteJob[] = [];
  for (const row of expectBindings(result)) {
    const job = parseJobPayload(row['payload']);
    if (!job) continue;
    if (row['state'] !== literal(job.state) && row['state'] !== job.state) {
      // Never rewrite inconsistent rows. A running payload still owns its lane.
      if (job.state === 'running') disputed.push(job);
      continue;
    }
    jobs.push(job);
  }
  return { jobs: jobs.sort(comparePromoteJobs), disputed };
}
