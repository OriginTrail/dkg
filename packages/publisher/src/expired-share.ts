// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_SEAL_PREDICATES, GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertionLifecycleUri,
  contextGraphAssertionUri, contextGraphLayerUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri, sparqlString,
} from '@origintrail-official/dkg-core';
import { tryReplaceSubjectAtomically, type Quad, type QueryResult, type TripleStore } from '@origintrail-official/dkg-storage';
import { readAssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { describeRetryProjection } from './async-lift-retry-disposition.js';
import { isFailedJob } from './async-lift-publisher-utils.js';
import type { PersistedLiftJob } from './lift-job.js';
import { VM_CURRENT_ASSERTION_PRED, assertionLayerQuad, assertionStateQuad } from './metadata.js';
import { readPublishJobs } from './queued-publish-jobs.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';
import { stripOptionalLiteral, stripRdfLiteral } from './sparql-binding-literal.js';

const DKG = 'http://dkg.io/ontology/';
const PROV = 'http://www.w3.org/ns/prov#';
/** What a lifecycle record says about an asset that is in shared memory. */
const SHARED_ROWS = [
  'memoryLayer', 'assertionGraph', 'shareOperationId', 'promoteOperationIntent', 'swmCurrentAssertion', 'wmCurrentAssertion',
].map(name => `${DKG}${name}`).concat(SWM_SHARE_COMPLETE_PRED);
/** A release that was cut short can have added its own state and layer already. */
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
  /** Whether a publish of the asset, sent without a job, has a transaction that is still open. */
  readonly hasOpenTransaction?: (ual: string) => Promise<boolean>;
  /**
   * Leave the name of an asset without public content as it is. The clean-up
   * keeps its private content, and only sharing it again gives that back.
   */
  readonly keepPrivateOnly?: boolean;
}

export interface ExpiredShare {
  readonly sharedMemoryGraph: string;
  /** The rows that place the asset in verifiable memory again; empty if no version of it is published. */
  readonly publishedRows: readonly Quad[];
}

/**
 * Whether the only thing left of a share is its lifecycle record. The clean-up
 * of shared memory removes an expired share with everything that describes it,
 * and leaves the record, which then refuses every change of the name. An
 * interrupted share can look the same, so each sign has to agree: the share was
 * completed and is older than the time limit, nothing in shared memory belongs
 * to the asset, no draft is left, and no publish of it is under way or
 * unaccounted for.
 *
 * The age does not count when a version with the number of the share, or a later
 * one, was published without the asset's name: by an update through the API, or
 * by another node. That also empties shared memory and leaves the record behind,
 * which can name that version already.
 *
 * Read under the lifecycle write lock. Undefined means: leave the name as it is.
 */
export async function readExpiredShare(input: ExpiredShareInput): Promise<ExpiredShare | undefined> {
  const { store, contextGraphId, name, agentAddress, subGraphName } = input;
  const metaGraph = contextGraphMetaUri(contextGraphId);
  const lifecycle = assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName);
  const { bindings, number, reservedUal } = await readAssertionLifecycleRecord(store, contextGraphId, agentAddress, name, subGraphName);
  const values = (predicate: string) => bindings.filter(row => row.p === predicate).map(row => row.o);
  const valuesOf = (name: string) => values(`${DKG}${name}`).map(stripRdfLiteral);
  const only = (name: string, expected: string) => valuesOf(name).length === 1 && valuesOf(name)[0] === expected;
  const layers = valuesOf('memoryLayer').filter(layer => layer !== MemoryLayer.VerifiableMemory);
  if (layers.length !== 1 || layers[0] !== MemoryLayer.SharedWorkingMemory
    || !only('contentScopeVersion', String(GRAPH_KA_CONTENT_SCOPE_VERSION))
    || !values(`${DKG}state`).some(isPromoted)
    || number === undefined || !reservedUal) return undefined;

  const ual = assertSafeIri(reservedUal);
  const sharedAt = await readShareTime(store, metaGraph, lifecycle, values(`${DKG}promoteOperationIntent`));
  const published = await readPublishedVersion(store, metaGraph, ual);
  if (published === 'unclear') return undefined;
  let ended = sharedAt !== undefined && sharedAt < input.sharedBefore.getTime();
  const pointers = [...new Set(values(VM_CURRENT_ASSERTION_PRED).map(rootOf))];
  if (pointers.length > 1) return undefined;
  const isNamed = pointers[0] === (published === 'none' ? undefined : published.root);
  const recorded = valuesOf('assertionVersion');
  const isNumber = (version: string) => /^\d+$/.test(version);
  if (!isNamed) {
    const share = await readSealedVersion(store, metaGraph, input);
    // The share itself is published when the roots agree, and only the last step of its publish is missing.
    if (published === 'none' || share === 'unclear' || (share !== 'none' && share.root === published.root)) return undefined;
    // A release that was cut short has removed the seal, or a part of it. The record still has the number of the share.
    const numbers = share === 'none' ? recorded : [String(share.number)];
    if (numbers.length > 1 || !numbers.every(isNumber)) return undefined;
    ended ||= numbers.every(number => published.number >= BigInt(number));
  } else if (!ended && published !== 'none' && recorded.length === 1 && isNumber(recorded[0]!)) {
    // Cut short later, it has written the published version into the record, and the asset still counts as shared.
    // Or another version has taken the place of the share, and the record was brought up to date with that one only.
    const share = await readSealedVersion(store, metaGraph, input);
    ended = published.number >= BigInt(recorded[0]!) && (share === 'none' || (share !== 'unclear'
      && (published.number > share.number || (published.number === share.number && published.root !== share.root))));
  }
  if (!ended) return undefined;

  const graphOf = (layer: MemoryLayer) => contextGraphLayerUri(contextGraphId, layer, agentAddress, number, subGraphName);
  const sharedMemoryGraph = graphOf(MemoryLayer.SharedWorkingMemory);
  const sealed = await sealedPublicContent(store, metaGraph, input);
  if (sealed !== 'some' && (input.keepPrivateOnly || !only('swmShareComplete', 'true'))) return undefined;
  // Without public content the shared graph is always empty, so only the head and the operations show that the share is
  // still there. They count whatever is published: the private content they stand for may be another one.
  const over = sealed !== 'none' && published !== 'none' ? published.number : undefined;
  const inUse = await Promise.all([
    describedInSharedMemory(store, contextGraphId, ual, subGraphName, over),
    input.graphHasQuads(sharedMemoryGraph),
    input.graphHasQuads(graphOf(MemoryLayer.WorkingMemory)),
    input.hasPrivateDraft(),
    input.hasOpenTransaction?.(ual),
    publishUnfinished(store, input),
  ]);
  if (inUse.some(Boolean)) return undefined;

  const row = (predicate: string, object: string): Quad => ({ subject: lifecycle, predicate, object, graph: metaGraph });
  return {
    sharedMemoryGraph,
    publishedRows: published === 'none' ? [] : [
      assertionStateQuad(lifecycle, 'published', metaGraph),
      assertionLayerQuad(lifecycle, MemoryLayer.VerifiableMemory, metaGraph),
      row(`${DKG}assertionGraph`, graphOf(MemoryLayer.VerifiableMemory)),
      row(`${DKG}publishedUal`, sparqlString(ual)),
      row(`${DKG}assertionVersion`, published.version),
      ...(isNamed ? [] : [row(VM_CURRENT_ASSERTION_PRED, sparqlString(published.root))]),
    ],
  };
}

/**
 * The last step of a release: the record no longer places the asset in shared
 * memory, and describes the published version if there is one. Until the shared
 * rows are gone, a release that was cut short starts again.
 */
export async function clearExpiredShareRecord(store: TripleStore, input: ExpiredShareInput, expired: ExpiredShare): Promise<void> {
  const { contextGraphId, name, agentAddress, subGraphName } = input;
  const options = { source: 'publisher.expiredShare.clearRecord' };
  const graph = contextGraphMetaUri(contextGraphId);
  const subject = assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName);
  const { bindings } = await readAssertionLifecycleRecord(store, contextGraphId, agentAddress, name, subGraphName);
  const replaced = new Set([...SHARED_ROWS, ...expired.publishedRows.map(row => row.predicate)]);
  const rows = bindings.map(({ p, o }): Quad => ({ subject, predicate: p, object: o, graph }));
  const kept = rows.filter(row => !replaced.has(row.predicate) && !(row.predicate === `${DKG}state` && isPromoted(row.object)));
  if (await tryReplaceSubjectAtomically(store, graph, subject, [...kept, ...expired.publishedRows], options)) return;

  // Never remove the rows that are kept: they hold the number of the asset. The
  // published version goes first, because the next draft is numbered from it. The
  // rows that say "shared" go last, after the new ones are in: as long as they are
  // there, a release that was cut short starts again.
  const isVersion = (row: Quad) => row.predicate === `${DKG}assertionVersion` || row.predicate === VM_CURRENT_ASSERTION_PRED;
  const same = (one: Quad, other: Quad) => one.predicate === other.predicate && stripRdfLiteral(one.object) === stripRdfLiteral(other.object);
  const old = rows.filter(row => !kept.includes(row));
  const write = async (change: 'delete' | 'insert', quads: Quad[]) => { if (quads.length > 0) await store[change](quads, options); };
  await write('delete', old.filter(isVersion));
  await write('insert', expired.publishedRows.filter(isVersion));
  const added = expired.publishedRows.filter(row => !isVersion(row));
  await write('insert', added);
  await write('delete', old.filter(row => !isVersion(row) && !added.some(other => same(row, other))));
}

/** What tells one share of an asset apart, whatever its lifecycle record says by now. */
export interface GoneShareInput {
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  readonly kaUal: string;
  /** The graph that holds the shared content of the asset. */
  readonly sharedMemoryGraph: string;
}

/**
 * What is left of an asset in shared memory. `in-use`: a head or an operation
 * describes it, or a publish job of it is unfinished. `content`: only its graph
 * still has rows, and nothing says whose they are. It does not ask why the
 * share is gone: a caller that wants expired shares only compares the time of
 * the share as well. The lifecycle record is not asked, because the name may be
 * in use for a new draft already.
 */
export async function remainsOfShare(store: TripleStore, share: GoneShareInput): Promise<'in-use' | 'content' | 'nothing'> {
  // One after the other: a share that is still there costs one read.
  if (await describedInSharedMemory(store, share.contextGraphId, assertSafeIri(share.kaUal), share.subGraphName)) return 'in-use';
  const hasContent = await askOrAssume(store, `ASK { GRAPH <${assertSafeIri(share.sharedMemoryGraph)}> { ?s ?p ?o } }`);
  if (await publishUnfinished(store, share)) return 'in-use';
  return hasContent ? 'content' : 'nothing';
}

/**
 * The head and the operations of the asset. The clean-up keeps both for a copy that this node still owes. With
 * `published`, those up to this version do not count: they hold nothing any more. Once a version is confirmed, only the
 * operation that the head names is removed. A share that an update overtook leaves its own until it expires, and a
 * share whose number another node published leaves its head as well. Only for an asset with public content.
 */
function describedInSharedMemory(
  store: TripleStore, contextGraphId: string, ual: string, subGraphName?: string, published?: bigint,
): Promise<boolean> {
  const unlessOver = (subject: string) => (published === undefined ? ''
    : `FILTER NOT EXISTS { ${subject} <${DKG}assertionVersion> ?version FILTER(?version <= ${published}) }`);
  return askOrAssume(store, `ASK { GRAPH <${assertSafeIri(contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName))}> {
      { <${ual}#dkg-swm-head> ?p ?o ${unlessOver(`<${ual}#dkg-swm-head>`)} } UNION {
        VALUES ?ual { <${ual}> ${sparqlString(ual)} } ?operation <${DKG}kaUal> ?ual
        ${unlessOver('?operation')}
      }
    } }`);
}

/** Anything but a clear "no" counts as "yes". */
async function askOrAssume(store: TripleStore, query: string): Promise<boolean> {
  const result: QueryResult = await store.query(query, { source: 'publisher.expiredShare.inSharedMemory' });
  return result.type !== 'boolean' || result.value;
}

/**
 * Whether the asset was sealed with public content. An interrupted share of
 * public content still has it in the draft, so there the checks above are
 * enough. Without any, only the completion marker tells an interrupted share
 * from an expired one. A share that is tried again after it has expired removes
 * the marker, so it cannot be asked of every asset. `unknown`: there is no
 * seal, as after a release that was cut short, which has removed it.
 */
async function sealedPublicContent(store: TripleStore, metaGraph: string, input: ExpiredShareInput): Promise<'some' | 'none' | 'unknown'> {
  const seal = contextGraphAssertionUri(input.contextGraphId, input.agentAddress, input.name, input.subGraphName);
  const result = await store.query(
    `SELECT ?count WHERE { GRAPH <${assertSafeIri(metaGraph)}> { <${assertSafeIri(seal)}> <${ASSERTION_SEAL_PREDICATES.PUBLIC_TRIPLE_COUNT}> ?count } }`,
    { source: 'publisher.expiredShare.publicContent' },
  );
  if (result.type !== 'bindings') return 'none';
  if (result.bindings.length === 0) return 'unknown';
  return result.bindings.some(row => Number(stripRdfLiteral(row['count'] ?? '')) > 0) ? 'some' : 'none';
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

interface AssetVersion { readonly number: bigint; readonly root: string }
const rootOf = (term: string | undefined) => stripRdfLiteral(term ?? '').replace(/^0x/i, '').toLowerCase();

function versionOf(root: string | undefined, version: string | undefined): AssetVersion | undefined {
  const [hex, number] = [rootOf(root), stripRdfLiteral(version ?? '')];
  return /^[0-9a-f]{64}$/.test(hex) && /^\d+$/.test(number) ? { number: BigInt(number), root: hex } : undefined;
}

/** The published version that the record goes back to, with the term of its number. */
async function readPublishedVersion(
  store: TripleStore, metaGraph: string, ual: string,
): Promise<AssetVersion & { readonly version: string } | 'none' | 'unclear'> {
  const result = await store.query(
    `SELECT ?root ?version WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
      <${ual}> <${DKG}status> "confirmed" .
      OPTIONAL { <${ual}> <${DKG}merkleRoot> ?root } OPTIONAL { <${ual}> <${DKG}assertionVersion> ?version }
    } }`,
    { source: 'publisher.expiredShare.confirmedVersion' },
  );
  if (result.type !== 'bindings') return 'unclear';
  const [confirmed, ...more] = result.bindings;
  if (!confirmed) return 'none';
  const published = versionOf(confirmed['root'], confirmed['version']);
  return published && more.length === 0 ? { ...published, version: confirmed['version']! } : 'unclear';
}

/** The version that the seal of the share commits to. `none`: it isn't whole. `unclear`: there is more than one, or it can't be read. */
async function readSealedVersion(
  store: TripleStore, metaGraph: string, { contextGraphId, agentAddress, name, subGraphName }: ExpiredShareInput,
): Promise<AssetVersion | 'none' | 'unclear'> {
  const seal = assertSafeIri(contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName));
  const result = await store.query(
    `SELECT ?root ?version WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
      { <${seal}> <${ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT}> ?root }
      UNION { <${seal}> <${ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION}> ?version }
    } }`,
    { source: 'publisher.expiredShare.sealedVersion' },
  );
  if (result.type !== 'bindings') return 'unclear';
  const [[root, otherRoot], [version, otherVersion]] = (['root', 'version'] as const)
    .map(name => result.bindings.flatMap(row => row[name] ?? [])) as [string[], string[]];
  if (otherRoot !== undefined || otherVersion !== undefined) return 'unclear';
  return root === undefined || version === undefined ? 'none' : versionOf(root, version) ?? 'unclear';
}

/**
 * Whether the node still works on this job. A failed one counts while the queue
 * will take it up again by itself, for example after a shortage of funds, or
 * has yet to learn what became of its transaction.
 */
function isUnfinished(job: PersistedLiftJob): boolean {
  if (!isFailedJob(job)) return job.status !== 'finalized';
  // Whether this node retries jobs at all is not known here: a retry that is due counts.
  const { waitingReason } = describeRetryProjection(job, { autoRetryEnabled: true });
  return waitingReason === 'backoff' || waitingReason === 'recovery' || waitingReason === 'pending_chain_proof';
}

/** A publish job that is under way, waits for its next attempt, or whose transaction is unaccounted for. */
async function publishUnfinished(
  store: TripleStore, input: Pick<ExpiredShareInput, 'contextGraphId' | 'name' | 'subGraphName' | 'agentAddress'>,
): Promise<boolean> {
  return (await readPublishJobs(store, input, 'publisher.expiredShare.publishJobs')).some(isUnfinished);
}
