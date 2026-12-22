// SPDX-License-Identifier: Apache-2.0
import { controlStoreOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import type { PromoteJob, PromoteRecordInspection } from './async-promote-queue-types.js';
import { PROMOTE_ENQUEUED_AT, literal, jobSubject, PROMOTE_STATE, PROMOTE_PAYLOAD, expectBindings } from './async-promote-queue-utils.js';
import { promoteKeyPage, promoteKeyQuery, type PromoteListingHost } from './promote-job-page.js';
import { workerRecord } from './promote-worker-snapshot.js';
import { replayRecordTerms } from './promote-records.js';
import { PROMOTE_POST_COMMIT_FAILURE_CODE, PROMOTE_POST_COMMIT_FAILURE_MESSAGE } from './promote-replay-safety.js';
import type { PromoteJobCursor } from './promote-list-cursor.js';

// Group AFTER selecting the keyset. The two predicates contribute independently,
// so N payloads and M states cost N + M bindings and return a single row per key.
// A sample is usable only when its distinct term count is exactly one.
async function readReplayRecords(
  store: TripleStore, graph: string, keys: string, source: string, order: boolean,
) {
  const group = order ? '?job ?enq' : '?job';
  const query = `SELECT ${group}
    (SAMPLE(?s) AS ?state) (COUNT(DISTINCT ?s) AS ?states)
    (SAMPLE(?p) AS ?payload) (COUNT(DISTINCT ?p) AS ?payloads)
    WHERE {
      ${keys}
      OPTIONAL { GRAPH <${graph}> {
        { ?job <${PROMOTE_STATE}> ?s } UNION { ?job <${PROMOTE_PAYLOAD}> ?p }
      } }
    } GROUP BY ${group} ${order ? 'ORDER BY ?enq ?job' : ''}`;
  return expectBindings(await store.query(query, controlStoreOptions('share', source)));
}

function assess(subjects: string[], rows: readonly Record<string, string>[]) {
  const indexed = new Map(rows.map(row => [row.job, row]));
  const jobs: PromoteJob[] = [];
  const inspection: PromoteRecordInspection[] = [];
  for (const subject of new Set(subjects)) {
    const row = indexed.get(subject);
    if (!row) continue;
    const record = replayRecordTerms(row);
    if (!record.stateCount && !record.payloadCount) continue;
    const { job, inspection: problem } = workerRecord(subject, record);
    if (problem) inspection.push(problem);
    if (job?.state === 'failed') jobs.push(job);
  }
  return { jobs, inspection };
}


/** The two spellings of the producer's marker in a payload (JSON text): the code, and the message of rows written before the code existed. */
export const POST_COMMIT_MARKERS = [PROMOTE_POST_COMMIT_FAILURE_CODE, JSON.stringify(PROMOTE_POST_COMMIT_FAILURE_MESSAGE).slice(1, -1)] as const;
export async function readReplayDiscovery(host: PromoteListingHost, pageSize: number, cursor?: PromoteJobCursor) {
  const read = { cursor, pageSize };
  return readReplayPage(host, [
    `?job <${PROMOTE_STATE}> ?state ; <${PROMOTE_ENQUEUED_AT}> ?enq ; <${PROMOTE_PAYLOAD}> ?payload .`,
    `VALUES ?state { "failed" }`,
    `FILTER (${POST_COMMIT_MARKERS.map(text => `CONTAINS(STR(?payload), ${literal(text)})`).join(' || ')})`,
  ], read);
}

async function readReplayPage(
  host: PromoteListingHost, where: string[], page: Parameters<typeof promoteKeyPage>[1],
) {
  const keys = promoteKeyQuery(host.graphUri, where, page);
  const rows = await readReplayRecords(host.store, host.graphUri, `{ ${keys} }`, 'publisher.asyncPromote.recoverPostCommit', true);
  const selected = promoteKeyPage(rows, page);
  return { ...assess(selected.keys.map(key => jobSubject(key.jobId)), rows), next: selected.next };
}

export async function readConsistentFailures(store: TripleStore, graph: string, ids: string[]) {
  const subjects = ids.map(jobSubject);
  const keys = `VALUES ?job { ${subjects.map(id => `<${id}>`).join(' ')} }`;
  return assess(subjects, await readReplayRecords(store, graph, keys, 'publisher.asyncPromote.recoverPostCommit.payloads', false));
}
