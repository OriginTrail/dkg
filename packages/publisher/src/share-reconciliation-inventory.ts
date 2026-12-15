import { createHash } from 'node:crypto';
import { controlStoreOptions, isStoreResponseTooLargeError, type TripleStore } from '@origintrail-official/dkg-storage';
import { PROMOTE_CONTEXT_GRAPH_ID, PROMOTE_PAYLOAD, jobSubject, parseJobPayload, parseLiteral } from './async-promote-queue-utils.js';
import type { PromoteJob } from './async-promote-queue-types.js';
import { isSafeJobId } from './job-id.js';

export const RECONCILIATION_BATCH_SIZE = 256;
// Full payloads and compact (subject, digest) directories have different wire costs.
const BODY_RESPONSE_BYTES = 16 * 1024 * 1024;
const DIRECTORY_RESPONSE_BYTES = 64 * 1024 * 1024;
type Failure = 'incomplete_inventory' | 'conflicting_evidence' | 'unavailable';
type Locked = <T>(read: () => Promise<T>) => Promise<T>;
const stringType = '<http://www.w3.org/2001/XMLSchema#string>';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Hydrate canonical jobs in bounded requests. A final, single store snapshot
 * certifies that exactly these bodies and context indexes coexist. This also
 * covers writers outside the process-local queue mutex. The final read holds
 * the mutex so it cannot see the delete half of a fallback replacement.
 */
export async function readReconciliationInventory(
  store: TripleStore, graph: string, locked: Locked, observe: (job: PromoteJob) => void,
): Promise<Failure | undefined> {
  const signal = AbortSignal.timeout(10_000);
  const options = { ...controlStoreOptions('share', 'publisher.asyncPromote.reconcile'), signal };
  const bodyOptions = { ...options, maxResponseBytes: BODY_RESPONSE_BYTES };
  const directoryOptions = { ...options, maxResponseBytes: DIRECTORY_RESPONSE_BYTES };
  const subjects = `SELECT DISTINCT ?job WHERE { GRAPH <${graph}> { ?job ?p ?o } }`;
  const fingerprints = new Map<string, string>();
  function inspect(row: Record<string, string>, certify: boolean): Failure | undefined {
    if (fingerprints.has(row.job)) return 'conflicting_evidence';
    const job = parseJobPayload(row.payload);
    if (!job || !isSafeJobId(job.jobId) || jobSubject(job.jobId) !== row.job) return 'incomplete_inventory';
    let ctx: unknown;
    try { ctx = parseLiteral(row.ctx); } catch { return 'incomplete_inventory'; }
    if (typeof ctx !== 'string' || ctx !== job.request.contextGraphId) return 'incomplete_inventory';
    // parseJobPayload has already checked the plain string literal and decoded its JSON.
    fingerprints.set(row.job, certify ? sha256(sha256(ctx) + parseLiteral(row.payload)) : '');
    observe(job);
  }

  try {
    const small = await locked(() => store.query(`SELECT DISTINCT ?job ?payload ?ctx WHERE { GRAPH <${graph}> {
      ?job ?p ?o .
      OPTIONAL { ?job <${PROMOTE_PAYLOAD}> ?payload }
      OPTIONAL { ?job <${PROMOTE_CONTEXT_GRAPH_ID}> ?ctx }
    } } LIMIT ${RECONCILIATION_BATCH_SIZE + 1}`, bodyOptions)).catch(error => {
      if (isStoreResponseTooLargeError(error)) return undefined;
      throw error;
    });
    if (small && small.type !== 'bindings') return 'incomplete_inventory';
    if (small && small.bindings.length <= RECONCILIATION_BATCH_SIZE) {
      for (const row of small.bindings) {
        const failure = inspect(row, false);
        if (failure) return failure;
      }
      return;
    }

    // This first directory only schedules work. It carries no proof authority.
    const directory = await locked(() => store.query(subjects, directoryOptions));
    if (directory.type !== 'bindings') return 'incomplete_inventory';
    const prefix = jobSubject('');
    const keys = directory.bindings.map(row => row.job);
    if (keys.some(key => !key?.startsWith(prefix) || !isSafeJobId(key.slice(prefix.length)))) return 'incomplete_inventory';

    let batchSize = RECONCILIATION_BATCH_SIZE;
    for (let offset = 0; offset < keys.length;) {
      signal.throwIfAborted();
      const batch = keys.slice(offset, offset + batchSize);
      const result = await store.query(`SELECT ?job ?payload ?ctx WHERE {
        VALUES ?job { ${batch.map(key => `<${key}>`).join(' ')} }
        GRAPH <${graph}> { ?job <${PROMOTE_PAYLOAD}> ?payload ; <${PROMOTE_CONTEXT_GRAPH_ID}> ?ctx }
      } LIMIT ${batch.length + 1}`, bodyOptions).catch(error => {
        if (isStoreResponseTooLargeError(error) && batch.length > 1) return undefined;
        throw error;
      });
      if (!result) { batchSize = Math.ceil(batch.length / 2); continue; }
      if (result.type !== 'bindings') return 'incomplete_inventory';
      const pending = new Set(batch);
      for (const row of result.bindings) {
        const failure = inspect(row, true);
        if (failure) return failure;
        if (!pending.delete(row.job)) return 'incomplete_inventory';
      }
      if (pending.size) return 'incomplete_inventory';
      offset += batch.length;
    }

    return await locked(async () => {
      signal.throwIfAborted();
      // The inner DISTINCT includes subjects lacking either required triple.
      // Preserve distinct RDF terms, even when they have the same lexical form.
      const snapshot = await store.query(`SELECT ?job ?fingerprint WHERE {
        { ${subjects} }
        OPTIONAL { GRAPH <${graph}> { ?job <${PROMOTE_PAYLOAD}> ?payload } }
        OPTIONAL { GRAPH <${graph}> { ?job <${PROMOTE_CONTEXT_GRAPH_ID}> ?ctx } }
        BIND(IF(isIRI(?job) && DATATYPE(?payload) = ${stringType} && DATATYPE(?ctx) = ${stringType},
          SHA256(CONCAT(SHA256(STR(?ctx)), STR(?payload))), "") AS ?fingerprint)
      } LIMIT ${fingerprints.size + 1}`, directoryOptions);
      if (snapshot.type !== 'bindings' || snapshot.bindings.length !== fingerprints.size) return 'incomplete_inventory';
      for (const { job, fingerprint } of snapshot.bindings) {
        const expected = fingerprints.get(job);
        if (!expected || !fingerprint || parseLiteral(fingerprint) !== expected) return 'incomplete_inventory';
        fingerprints.delete(job);
      }
      signal.throwIfAborted();
      return fingerprints.size ? 'incomplete_inventory' : undefined;
    });
  } catch (error) { return isStoreResponseTooLargeError(error) ? 'incomplete_inventory' : 'unavailable'; }
}
