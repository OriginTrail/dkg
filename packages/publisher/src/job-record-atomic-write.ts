import { assertQuadLiteralsMutf8Safe, formatSparqlTerm, JAVA_WRITE_UTF_MAX_BYTES } from '@origintrail-official/dkg-core';
import {
  controlStoreOptions,
  findTripleStoreCapability,
  readGraphCapabilitiesOf,
  supportsAtomicSparqlModify,
  tryReplaceSubjectAndInsertAtomically,
  tryUpdateWithTouchedGraphs,
  type Quad,
  type ReadGraphCapableAdapter,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import { CONTROL_CLAIM_TOKEN, CONTROL_PAYLOAD, CONTROL_STATUS, CONTROL_UPDATED_AT, integer, literal, serializeJobRecord } from './async-lift-control-plane.js';
import type { LiftJob, PersistedLiftJob } from './lift-job.js';
import { replaceSubjectAtomicallyOrFallback } from './subject-atomic-write.js';

/** One options object serves every way to write a job: each is one logical write. */
const WRITE_JOB = controlStoreOptions('publisher', 'publisher.asyncLift.writeJob');

/**
 * A string matches the outgoing job’s token and optionally its status.
 * A previous record supplies its own status, update time and (if claimed)
 * token for transitions which change or remove the token. String guards
 * need serial updates. Predecessor guards run on any atomic MODIFY store.
 */
export type ReplacedLiftJobRecord = 'validated' | 'broadcast' | 'any' | { readonly previous: PersistedLiftJob };

/**
 * Can this store tie a write to the record it replaces? Only if it runs updates one at a time (`serialUpdates`).
 * One that runs them side by side can check an update, finish another one, and then apply the first.
 */
export function canFenceLiftJobRecord(store: TripleStore): boolean {
  const adapter = findTripleStoreCapability(store, (candidate): candidate is ReadGraphCapableAdapter =>
    readGraphCapabilitiesOf(candidate) !== undefined);
  return adapter?.readGraphCapabilities.serialUpdates === true && supportsAtomicSparqlModify(store);
}

/**
 * Reassert the immutable request and replace the job without exposing a dangling requestRef.
 * With `over`, and in a store that can check it, only the record it names is replaced.
 */
export async function persistLiftJobRecord(
  store: TripleStore, graphUri: string, job: LiftJob, over?: ReplacedLiftJobRecord,
): Promise<void> {
  // Claims acquire a new token and both back-edges discard one. Match the
  // predecessor, never the new token. Even non-serial MODIFY stores can reject
  // a delayed request once a different state is visible. They cannot prove
  // that concurrently executing requests are ordered (see canFenceLiftJobRecord).
  if (typeof over === 'object' && supportsAtomicSparqlModify(store)) {
    const { previous } = over;
    if (previous.jobId !== job.jobId) throw new Error('Mismatched LiftJob predecessor');
    return replaceNamedLiftJobRecord(store, graphUri, job, [
      { predicate: CONTROL_STATUS, object: literal(previous.status) },
      { predicate: CONTROL_UPDATED_AT, object: integer(previous.timestamps.updatedAt) },
      ...(previous.claim?.claimToken ? [{ predicate: CONTROL_CLAIM_TOKEN, object: literal(previous.claim.claimToken) }] : []),
    ], true);
  }
  const claimToken = job.claim?.claimToken;
  if (typeof over === 'string' && claimToken && canFenceLiftJobRecord(store)) {
    const claim = { predicate: CONTROL_CLAIM_TOKEN, object: literal(claimToken) };
    return replaceNamedLiftJobRecord(store, graphUri, job,
      over === 'any' ? [claim] : [claim, { predicate: CONTROL_STATUS, object: literal(over) }]);
  }
  const { jobRef, jobQuads, requestQuads } = serializeJobRecord(job, graphUri);
  // The storage try helper validates both groups before capability dispatch or refusal,
  // so the fallback also rejects malformed input before request reassertion.
  const replaced = await tryReplaceSubjectAndInsertAtomically(store, graphUri, jobRef, jobQuads, requestQuads, WRITE_JOB);
  if (replaced) return;
  // Only absent capability / clean preflight refusal reaches this existing request-first path.
  // Execution errors propagate: replay after an uncertain commit could overwrite a later claim.
  await store.insert(requestQuads, controlStoreOptions('publisher', 'publisher.asyncLift.writeJobRequest'));
  await replaceSubjectAtomicallyOrFallback(store, graphUri, jobRef, jobQuads, WRITE_JOB);
}

/**
 * One update that changes the job only while the named record is stored. The store checks that when it applies the
 * update, so one that was held up on its way finds the record of a later write and changes nothing. The store does
 * not report that, so the payload is read back: a write that did nothing must not count.
 */
async function replaceNamedLiftJobRecord(
  store: TripleStore, graphUri: string, job: LiftJob, replaced: readonly Pick<Quad, 'predicate' | 'object'>[],
  reassertRequest = false,
): Promise<void> {
  const { jobRef, jobQuads, requestRef, requestQuads } = serializeJobRecord(job, graphUri);
  const quads = reassertRequest ? [...jobQuads, ...requestQuads] : jobQuads;
  // The plain replacement checks this in every adapter, an update in none.
  assertQuadLiteralsMutf8Safe(quads, { maxBytes: JAVA_WRITE_UTF_MAX_BYTES, label: 'persistLiftJobRecord' });
  const row = ({ predicate, object }: Pick<Quad, 'predicate' | 'object'>) =>
    `${formatSparqlTerm(predicate, { position: 'predicate' })} ${formatSparqlTerm(object, { position: 'object' })}`;
  const inJob = (...rows: string[]) => `GRAPH <${graphUri}> { <${jobRef}> ${rows.join(' ;\n')} }`;
  const request = reassertRequest ? `GRAPH <${graphUri}> { <${requestRef}> ${requestQuads.map(row).join(' ;\n')} }` : '';
  await tryUpdateWithTouchedGraphs(store,
    `DELETE { ${inJob('?p ?o')} } INSERT { ${inJob(...jobQuads.map(row))} ${request} } WHERE { ${inJob(...replaced.map(row), '?p ?o')} }`,
    [graphUri], {
      ...WRITE_JOB, writtenGraphs: [graphUri],
      change: { removals: [{ graph: graphUri, subject: jobRef }], quads },
    });
  const payload = jobQuads.filter(({ predicate }) => predicate === CONTROL_PAYLOAD).map(row);
  const kept = await store.query(`ASK { ${inJob(...payload)} }`, controlStoreOptions('publisher', 'publisher.asyncLift.verifyJob'));
  if (kept.type !== 'boolean' || !kept.value) {
    throw new Error(`The ${job.status} record of LiftJob ${job.jobId} was not written: the store holds another one than expected`);
  }
}
