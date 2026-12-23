// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { assertSafeIri, assertionLifecycleUri, contextGraphMetaUri, escapeSparqlLiteral, MAX_ROOTLESS_KA_NUMBER_V1 } from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import { SWM_CURRENT_ASSERTION_PRED, VM_CURRENT_ASSERTION_PRED } from './metadata.js';
import { stripOptionalLiteral } from './sparql-binding-literal.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';

export interface AssertionLifecycleRecord {
  readonly bindings: ReadonlyArray<Readonly<{ p: string; o: string }>>;
  readonly hasKaId: boolean;
  readonly number?: bigint;
  readonly reservedUal?: string;
}

// Called with the assertion lifecycle lock held. A SWM root matching VM is inherited.
export function preserveCommittedSwm(record: AssertionLifecycleRecord, root?: string): AssertionLifecycleRecord {
  if (!root) return record;
  const bindings = record.bindings.filter(row => row.p !== SWM_CURRENT_ASSERTION_PRED);
  const vm = bindings.find(row => row.p === VM_CURRENT_ASSERTION_PRED);
  if (stripOptionalLiteral(vm?.o)?.toLowerCase().replace(/^0x/, '') !== root) {
    bindings.push({ p: SWM_CURRENT_ASSERTION_PRED, o: JSON.stringify(root) });
  }
  return { ...record, bindings };
}

/** One identity decoder. Reservations require exact RDF integers; ordinary
 * legacy reads retain their historical permissive numeric-literal policy. */
export async function readAssertionLifecycleRecord(
  store: TripleStore, contextGraphId: string, author: string, name: string,
  subGraphName?: string, policy: 'legacy' | 'strict-reservation' = 'legacy',
): Promise<AssertionLifecycleRecord> {
  const lifecycle = assertSafeIri(assertionLifecycleUri(contextGraphId, author, name, subGraphName));
  const result = await store.query(`SELECT ?p ?o WHERE { GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> { <${lifecycle}> ?p ?o } }`);
  const corrupt = () => Object.assign(new Error('Cannot verify the existing lifecycle KA reservation'), { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  if (result.type !== 'bindings' && policy === 'strict-reservation') throw corrupt();
  const bindings = result.type === 'bindings' ? result.bindings.filter((r): r is { p: string; o: string } => typeof r.p === 'string' && typeof r.o === 'string') : [];
  if (result.type === 'bindings' && policy === 'strict-reservation' && bindings.length !== result.bindings.length) throw corrupt();
  return decodeAssertionLifecycleRecord(bindings, policy);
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
