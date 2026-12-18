// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { createGraphKnowledgeAssetScope, type GraphKnowledgeAssetScope, assertSafeIri, contextGraphAssertionUri, assertionLifecycleUri, contextGraphMetaUri, escapeSparqlLiteral, MAX_ROOTLESS_KA_NUMBER_V1 } from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import { SWM_CURRENT_ASSERTION_PRED, VM_CURRENT_ASSERTION_PRED } from './metadata.js';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

export interface AssertionLifecycleRecord {
  readonly bindings: ReadonlyArray<Readonly<{ p: string; o: string }>>;
  readonly hasKaId: boolean;
  readonly number?: bigint;
  readonly reservedUal?: string;
}

// Source preference only. The current VM root, version, reservation, signature
// and payload must still verify independently before a draft can be replaced.
export const DRAFT_VM_BASE = 'http://dkg.io/ontology/draftVmBase';
export const PUBLIC_DRAFT_STORED_RECEIPT = 'http://dkg.io/ontology/publicDraftStoredDigest';
export const PUBLIC_DRAFT_RECEIPT = 'http://dkg.io/ontology/publicDraftDigest';

function single(record: AssertionLifecycleRecord, predicate: string) {
  const rows = record.bindings.filter(row => row.p === predicate);
  if (rows.length > 1) throw new Error('Cannot verify confirmed VM or shared assertion with ambiguous lifecycle field ' + predicate);
  return rows[0]?.o;
}

/** Reopening a shared seal needs no marketplace replacement receipt. */
export function sharedLifecycleFacts(record: AssertionLifecycleRecord) {
  const raw = single(record, 'http://dkg.io/ontology/state');
  const phase = raw === '"created"' ? 'created' : raw === '"promoted"' ? 'promoted'
    : raw === '"discarded"' ? 'discarded' : 'other';
  return { phase, swm: single(record, SWM_CURRENT_ASSERTION_PRED) } as const;
}

export function publicDraftFacts(record: AssertionLifecycleRecord) {
  return { ...sharedLifecycleFacts(record), vm: single(record, VM_CURRENT_ASSERTION_PRED),
    receipt: single(record, PUBLIC_DRAFT_RECEIPT), storedReceipt: single(record, PUBLIC_DRAFT_STORED_RECEIPT),
    vmBase: single(record, DRAFT_VM_BASE) } as const;
}

export type DraftLifecycle = AssertionLifecycleRecord & (
  { kind: 'absent' } | { kind: 'reserved' } | { kind: 'unreserved'; oldGraph: string }
);

export async function readPublicDraftLifecycle(
  store: TripleStore, contextGraphId: string, author: string, name: string,
): Promise<DraftLifecycle> {
  const bindings = await readLifecycleBindings(store, contextGraphId, author, name);
  if (!bindings.length) return { kind: 'absent', bindings, hasKaId: false };
  const field = (key: string) => bindings.filter(row => row.p === 'http://dkg.io/ontology/' + key);
  const oldGraph = contextGraphAssertionUri(contextGraphId, author, name);
  // Only a name-keyed lifecycle without reservation or sharing evidence
  // can predate allocation. Numbered drafts require their original KA.
  const states = field('state');
  if (states.length === 1 && (states[0]?.o === '"created"' || states[0]?.o === '"discarded"')
    && field('assertionGraph').length === 1 && field('assertionGraph')[0]?.o === oldGraph
    && !['kaId', 'reservedUal', 'assertionVersion', 'swmCurrentAssertion', 'vmCurrentAssertion',
      'wmCurrentAssertion', 'publicDraftCommit', 'publicDraftDigest', 'publicDraftStoredDigest', 'draftVmBase'].some(key => field(key).length)) {
    return { kind: 'unreserved', oldGraph, bindings, hasKaId: false };
  }
  const record = decodeAssertionLifecycleRecord(bindings, 'strict-reservation');
  const corrupt = () => Object.assign(new Error('Cannot verify the existing lifecycle KA reservation'),
    { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  if (field('reservedUal').length !== 1 || !record.reservedUal) throw corrupt();
  let scope: GraphKnowledgeAssetScope;
  try { scope = createGraphKnowledgeAssetScope(record.reservedUal, 1); }
  catch { throw corrupt(); }
  if (record.number !== BigInt(scope.kaNumber)) throw corrupt();
  return { ...record, kind: 'reserved' };
}

export function matchesReservation(record: AssertionLifecycleRecord, scope: GraphKnowledgeAssetScope): boolean {
  const uals = record.bindings.filter(row => row.p === 'http://dkg.io/ontology/reservedUal');
  return uals.length === 1 && record.reservedUal === scope.ual && record.number === BigInt(scope.kaNumber);
}

/** One identity decoder. Reservations require exact RDF integers; ordinary
 * legacy reads retain their historical permissive numeric-literal policy. */
export async function readAssertionLifecycleRecord(
  store: TripleStore, contextGraphId: string, author: string, name: string,
  subGraphName?: string, policy: 'legacy' | 'strict-reservation' = 'legacy',
): Promise<AssertionLifecycleRecord> {
  const bindings = await readLifecycleBindings(store, contextGraphId, author, name, subGraphName, policy);
  return decodeAssertionLifecycleRecord(bindings, policy);
}

export async function readLifecycleBindings(
  store: TripleStore, contextGraphId: string, author: string, name: string,
  subGraphName?: string, policy: 'legacy' | 'strict-reservation' = 'strict-reservation',
) {
  const lifecycle = assertSafeIri(assertionLifecycleUri(contextGraphId, author, name, subGraphName));
  const result = await store.query(`SELECT ?p ?o WHERE { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { <${lifecycle}> ?p ?o } }`);
  const corrupt = () => Object.assign(new Error('Cannot verify the existing lifecycle KA reservation'), { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  if (result.type !== 'bindings' && policy !== 'legacy') throw corrupt();
  const bindings = result.type === 'bindings' ? result.bindings.filter((r): r is { p: string; o: string } => typeof r.p === 'string' && typeof r.o === 'string') : [];
  if (result.type === 'bindings' && policy !== 'legacy' && bindings.length !== result.bindings.length) throw corrupt();
  return bindings;
}

export function decodeAssertionLifecycleRecord(
  bindings: AssertionLifecycleRecord['bindings'], policy: 'legacy' | 'strict-reservation' = 'legacy',
): AssertionLifecycleRecord {
  const corrupt = () => Object.assign(new Error('Cannot verify the existing lifecycle KA reservation'), { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  const ids = bindings.filter(r => r.p === 'http://dkg.io/ontology/kaId');
  const raw = ids[0]?.o;
  let number: bigint | undefined;
  if (policy === 'strict-reservation' && bindings.length > 0) {
    const literal = raw === undefined ? null : parseRdfLiteralTerm(raw);
    const value = literal?.value ?? raw;
    if (ids.length !== 1 || value === undefined || value !== value.trim() || !/^(0|[1-9][0-9]*)$/.test(value)
      || literal?.kind === 'language'
      || (literal?.kind === 'typed' && literal.datatype !== 'http://www.w3.org/2001/XMLSchema#integer')) throw corrupt();
    number = BigInt(value);
    if (number > MAX_ROOTLESS_KA_NUMBER_V1) throw corrupt();
  } else {
    const match = raw?.match(/(\d+)/);
    if (match) number = BigInt(match[1]);
  }
  const ual = bindings.find(r => r.p === 'http://dkg.io/ontology/reservedUal')?.o;
  return { bindings, hasKaId: ids.length > 0, number,
    reservedUal: ual?.replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, '').trim() };
}

/** Legacy lifecycle subjects preserve caller spelling; layer graphs do not. */
export function assertionLifecycleAuthorCandidates(author: string): string[] {
  return /^0x[0-9a-fA-F]{40}$/.test(author)
    ? [...new Set([author, ethers.getAddress(author.toLowerCase()), author.toLowerCase()])]
    : [author];
}

/** Read every case-equivalent subject in one snapshot so repair can reject ambiguity. */
export async function readAssertionLifecycleCandidates(
  store: TripleStore, contextGraphId: string, author: string, name: string, subGraphName?: string,
): Promise<Array<{ author: string; subject: string; record: AssertionLifecycleRecord }>> {
  const candidates = assertionLifecycleAuthorCandidates(author).map(address => ({ author: address,
    subject: assertSafeIri(assertionLifecycleUri(contextGraphId, address, name, subGraphName)) }));
  // sparql-scan-allow: R4 -- VALUES binds at most three exact lifecycle subjects (address case aliases); never a graph-wide scan.
  const result = await store.query(`SELECT ?subject ?p ?o WHERE {
    VALUES ?subject { ${candidates.map(c => `<${c.subject}>`).join(' ')} }
    GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { ?subject ?p ?o }
  }`, { source: 'publisher.lifecycle.candidates' });
  if (result.type !== 'bindings' || result.bindings.some(r => typeof r.subject !== 'string'
    || typeof r.p !== 'string' || typeof r.o !== 'string'
    || !candidates.some(c => c.subject === r.subject))) {
    throw Object.assign(new Error('Lifecycle facts unavailable'), { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  }
  return candidates.flatMap(candidate => {
    const bindings = result.bindings.filter(r => r.subject === candidate.subject) as Array<{ p: string; o: string }>;
    return bindings.length ? [{ ...candidate, record: decodeAssertionLifecycleRecord(bindings, 'strict-reservation') }] : [];
  });
}

/** Resolve historical lifecycle spelling without changing stored subjects or mutation lanes. */
export async function resolveAssertionReadAuthor(
  store: TripleStore, contextGraphId: string, author: string, name: string, subGraphName?: string,
): Promise<string> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(author)) return author;
  const expected = assertSafeIri(assertionLifecycleUri(contextGraphId, author, name, subGraphName));
  const suffix = `:${name}`;
  const prefix = expected.slice(0, -author.length - suffix.length);
  const corrupt = () => Object.assign(new Error('Cannot resolve an unambiguous working-memory lifecycle author'),
    { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  // Bound by the assertion-name predicate/value and exact meta graph. Only the
  // EVM segment is case-insensitive: graph IDs, names and subgraphs retain case.
  const result = await store.query(`SELECT DISTINCT ?subject WHERE {
    GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      ?subject <http://dkg.io/ontology/assertionName> "${escapeSparqlLiteral(name)}" .
      FILTER(STRSTARTS(STR(?subject), "${escapeSparqlLiteral(prefix)}"))
      FILTER(STRENDS(STR(?subject), "${escapeSparqlLiteral(suffix)}"))
      FILTER(LCASE(STR(?subject)) = "${escapeSparqlLiteral(expected.toLowerCase())}")
    }
  }`, { source: 'publisher.assertion.read-author' });
  if (result.type !== 'bindings') throw corrupt();
  const authors = new Set<string>();
  for (const row of result.bindings) {
    const subject = row.subject;
    if (typeof subject !== 'string' || subject.length !== expected.length
      || !subject.startsWith(prefix) || !subject.endsWith(suffix)) throw corrupt();
    const storedAuthor = subject.slice(prefix.length, -suffix.length);
    if (storedAuthor.toLowerCase() !== author.toLowerCase()) throw corrupt();
    authors.add(storedAuthor);
  }
  if (authors.size > 1) throw corrupt();
  // An absent lifecycle retains the existing exact legacy-graph read behavior.
  return authors.values().next().value ?? author;
}

export function draftVmBaseQuad(subject: string, graph: string, root: string): Quad {
  return { subject, graph, predicate: DRAFT_VM_BASE, object: JSON.stringify(ethers.hexlify(root).slice(2)) };
}
