// SPDX-License-Identifier: Apache-2.0
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertionLifecycleUri, contextGraphLayerUri,
  contextGraphMetaUri, contextGraphSharedMemoryMetaUri, sparqlString,
} from '@origintrail-official/dkg-core';
import type { Quad, QueryResult, TripleStore } from '@origintrail-official/dkg-storage';
import { readAssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { DEFAULT_CONTROL_GRAPH_URI, knowledgeAssetVmPublishLifecycleKey } from './async-lift-control-plane.js';
import { isHeldForChainProof } from './async-lift-retry-disposition.js';
import { LiftJobStoreSelectors } from './lift-job-store-selectors.js';
import { VM_CURRENT_ASSERTION_PRED, assertionLayerQuad, assertionStateQuad } from './metadata.js';
import { stripOptionalLiteral, stripRdfLiteral } from './sparql-binding-literal.js';

const DKG = 'http://dkg.io/ontology/';
const PROV = 'http://www.w3.org/ns/prov#';
/** What a lifecycle record says about an asset that is in shared memory. */
const SHARED_ROWS = [
  'memoryLayer', 'assertionGraph', 'shareOperationId', 'promoteOperationIntent', 'swmCurrentAssertion', 'wmCurrentAssertion',
].map(name => `${DKG}${name}`);
/** A release that was cut short can have added its own state already. */
const isPromoted = (state: string) => stripOptionalLiteral(state) === 'promoted';

export interface ExpiredShareInput {
  readonly store: TripleStore;
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  /** Shares made before this moment may have expired. */
  readonly sharedBefore: Date;
  readonly graphHasQuads: (graph: string) => Promise<boolean>;
  readonly hasPrivateDraft: () => Promise<boolean>;
}

export interface ExpiredShare {
  /** The rows of the lifecycle record that still place the asset in shared memory. */
  readonly rows: Quad[];
  /** The rows that place it in verifiable memory again, if a version of it is published. */
  readonly publishedRows: Quad[];
  readonly sharedMemoryGraph: string;
}

/**
 * Whether the only thing left of a share is its lifecycle record. The clean-up
 * of shared memory removes an expired share with everything that describes it,
 * and leaves the record, which then refuses every change of the name. An
 * interrupted share can look the same, so each sign has to agree: the share is
 * older than the time limit, nothing in shared memory belongs to the asset, no
 * draft is left, and no publish of it is under way or unaccounted for.
 *
 * Read under the lifecycle write lock. Undefined means: leave the name as it is.
 */
export async function readExpiredShare(input: ExpiredShareInput): Promise<ExpiredShare | undefined> {
  const { store, contextGraphId, name, agentAddress, subGraphName } = input;
  const metaGraph = contextGraphMetaUri(contextGraphId);
  const lifecycle = assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName);
  const { bindings, number, reservedUal } = await readAssertionLifecycleRecord(store, contextGraphId, agentAddress, name, subGraphName);
  const values = (predicate: string) => bindings.filter(row => row.p === predicate).map(row => row.o);
  const only = (predicate: string, expected: string) => {
    const found = values(`${DKG}${predicate}`).map(stripRdfLiteral);
    return found.length === 1 && found[0] === expected;
  };
  if (!only('memoryLayer', MemoryLayer.SharedWorkingMemory)
    || !only('contentScopeVersion', String(GRAPH_KA_CONTENT_SCOPE_VERSION))
    || !values(`${DKG}state`).some(isPromoted)
    || number === undefined || !reservedUal) return undefined;

  const sharedAt = await readShareTime(store, metaGraph, lifecycle, values(`${DKG}promoteOperationIntent`));
  if (sharedAt === undefined || sharedAt >= input.sharedBefore.getTime()) return undefined;

  const graphOf = (layer: MemoryLayer) => contextGraphLayerUri(contextGraphId, layer, agentAddress, number, subGraphName);
  const sharedMemoryGraph = graphOf(MemoryLayer.SharedWorkingMemory);
  const ual = assertSafeIri(reservedUal);
  const inUse = await Promise.all([
    // The head and the operations of the asset. The clean-up keeps both for a copy that this node still owes.
    askOrAssume(store, `ASK { GRAPH <${assertSafeIri(contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName))}> {
      { <${ual}#dkg-swm-head> ?p ?o } UNION { VALUES ?ual { <${ual}> ${sparqlString(ual)} } ?operation <${DKG}kaUal> ?ual }
    } }`),
    input.graphHasQuads(sharedMemoryGraph),
    input.graphHasQuads(graphOf(MemoryLayer.WorkingMemory)),
    input.hasPrivateDraft(),
    publishedOtherwise(store, metaGraph, ual, values(VM_CURRENT_ASSERTION_PRED)),
    publishUnfinished(store, input),
  ]);
  if (inUse.some(Boolean)) return undefined;

  const row = (predicate: string, object: string): Quad => ({ subject: lifecycle, predicate, object, graph: metaGraph });
  return {
    rows: bindings
      .filter(({ p, o }) => SHARED_ROWS.includes(p) || (p === `${DKG}state` && isPromoted(o)))
      .map(({ p, o }) => row(p, o)),
    publishedRows: [
      assertionStateQuad(lifecycle, 'published', metaGraph),
      assertionLayerQuad(lifecycle, MemoryLayer.VerifiableMemory, metaGraph),
      row(`${DKG}assertionGraph`, graphOf(MemoryLayer.VerifiableMemory)),
      row(`${DKG}publishedUal`, sparqlString(ual)),
    ],
    sharedMemoryGraph,
  };
}

/** Anything but a clear "no" counts as "yes". */
async function askOrAssume(store: TripleStore, query: string): Promise<boolean> {
  const result: QueryResult = await store.query(query, { source: 'publisher.expiredShare.inSharedMemory' });
  return result.type !== 'boolean' || result.value;
}

/** When the asset was last shared, by its share intent and its promoted events; undefined when they do not tell. */
async function readShareTime(
  store: TripleStore, metaGraph: string, lifecycle: string, intents: readonly string[],
): Promise<number | undefined> {
  const events = await store.query(
    `SELECT ?at WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
      ?event <${PROV}used> <${assertSafeIri(lifecycle)}> ; a <${DKG}AssertionPromoted> ; <${PROV}startedAtTime> ?at
    } }`,
    { source: 'publisher.expiredShare.sharedAt' },
  );
  if (events.type !== 'bindings') return undefined;
  const times = [
    ...intents.map(intentTime),
    ...events.bindings.map(row => Date.parse(stripRdfLiteral(row['at'] ?? ''))),
  ];
  return times.length > 0 && times.every(Number.isFinite) ? Math.max(...times) : undefined;
}

function intentTime(term: string): number {
  try {
    const intent: unknown = JSON.parse(stripOptionalLiteral(term) ?? '');
    const time = (intent as { timestampMs?: unknown } | null)?.timestampMs;
    return typeof time === 'number' && time > 0 ? time : NaN;
  } catch {
    return NaN;
  }
}

/**
 * The record of an asset can be behind its publish: a publish also empties
 * shared memory. Its confirmed version has to be the one the record names.
 */
async function publishedOtherwise(
  store: TripleStore, metaGraph: string, ual: string, pointers: readonly string[],
): Promise<boolean> {
  const result = await store.query(
    `SELECT ?root WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
      <${ual}> <${DKG}status> "confirmed" . OPTIONAL { <${ual}> <${DKG}merkleRoot> ?root }
    } }`,
    { source: 'publisher.expiredShare.confirmedVersion' },
  );
  if (result.type !== 'bindings') return true;
  const root = (term: string | undefined) => stripRdfLiteral(term ?? '').replace(/^0x/i, '').toLowerCase();
  const confirmed = result.bindings.map(row => root(row['root']));
  if (pointers.length === 0) return confirmed.length > 0;
  return pointers.length !== 1 || confirmed.length !== 1 || confirmed[0] !== root(pointers[0]);
}

/** A publish job that is under way, or whose transaction is unaccounted for. */
async function publishUnfinished(store: TripleStore, input: ExpiredShareInput): Promise<boolean> {
  const { contextGraphId, name, subGraphName, agentAddress } = input;
  const jobs = new LiftJobStoreSelectors(store, DEFAULT_CONTROL_GRAPH_URI, job => job);
  // A request that names no author is for the default agent.
  const keys = [agentAddress, undefined].map(author =>
    knowledgeAssetVmPublishLifecycleKey({ contextGraphId, name, subGraphName, agentAddress: author }));
  const found = await Promise.all(keys.map(key => jobs.vmPublishCandidates(key, { source: 'publisher.expiredShare.publishJobs' })));
  return found.flat().some(job => job.status === 'failed' ? isHeldForChainProof(job) : job.status !== 'finalized');
}
