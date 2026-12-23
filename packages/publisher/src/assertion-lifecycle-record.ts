// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { assertSafeIri, assertionLifecycleUri, contextGraphMetaUri, escapeSparqlLiteral, MAX_ROOTLESS_KA_NUMBER_V1 } from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { TripleStore } from '@origintrail-official/dkg-storage';

export interface AssertionLifecycleRecord {
  readonly bindings: ReadonlyArray<Readonly<{ p: string; o: string }>>;
  readonly hasKaId: boolean;
  readonly number?: bigint;
  readonly reservedUal?: string;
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

/** Only the address is case-insensitive. The graph, subgraph and name must match byte for byte. */
function lifecycleAddressMatch(contextGraphId: string, author: string, name: string, subGraphName?: string) {
  const expected = assertSafeIri(assertionLifecycleUri(contextGraphId, author, name, subGraphName));
  const suffix = `:${name}`;
  const prefix = expected.slice(0, -author.length - suffix.length);
  return {
    filter: `(STRSTARTS(STR(?subject), "${escapeSparqlLiteral(prefix)}")
      && STRENDS(STR(?subject), "${escapeSparqlLiteral(suffix)}")
      && LCASE(STR(?subject)) = "${escapeSparqlLiteral(expected.toLowerCase())}")`,
    spelling(subject: string) {
      if (subject.length !== expected.length || !subject.startsWith(prefix) || !subject.endsWith(suffix)) return;
      const address = subject.slice(prefix.length, -suffix.length);
      return address.toLowerCase() === author.toLowerCase() ? address : undefined;
    },
  };
}

async function loadLifecycleRows(
  store: TripleStore, contextGraphId: string, name: string, subGraphName: string | undefined,
  authors: readonly string[], discoverAliases: boolean,
) {
  const candidates = authors.flatMap(assertionLifecycleAuthorCandidates).map(address => ({ author: address,
    subject: assertSafeIri(assertionLifecycleUri(contextGraphId, address, name, subGraphName)) }));
  const graph = assertSafeIri(contextGraphMetaUri(contextGraphId));
  // The exact subjects also catch partial lifecycles with no assertionName.
  // Signed requests may carry a different spelling from a historical draft.
  // Discover those subjects and their reservation fields in the same read.
  const values = candidates.map(c => `<${c.subject}>`).join(' ');
  const expected = authors.filter(value => /^0x[0-9a-fA-F]{40}$/.test(value))
    .map(address => lifecycleAddressMatch(contextGraphId, address, name, subGraphName));
  const aliases = discoverAliases && expected.length ? `UNION { GRAPH <${graph}> {
    ?subject <http://dkg.io/ontology/assertionName> "${escapeSparqlLiteral(name)}" .
    FILTER(${expected.map(match => match.filter).join(' || ')})
    ?subject ?p ?o
  } }` : '';
  const result = await store.query(`SELECT DISTINCT ?subject ?p ?o WHERE {
    { VALUES ?subject { ${values} } GRAPH <${graph}> { ?subject ?p ?o } } ${aliases}
  }`, { source: 'publisher.lifecycle.candidates' });
  if (discoverAliases && result.type === 'bindings') {
    for (const { subject } of result.bindings) {
      if (!subject || candidates.some(c => c.subject === subject)) continue;
      for (const match of expected) {
        const spelling = match.spelling(subject);
        if (spelling) candidates.push({ author: spelling, subject });
      }
    }
  }
  if (result.type !== 'bindings' || result.bindings.some(r => typeof r.subject !== 'string'
    || typeof r.p !== 'string' || typeof r.o !== 'string'
    || !candidates.some(c => c.subject === r.subject))) {
    throw Object.assign(new Error('Lifecycle facts unavailable'), { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  }
  return candidates.flatMap(candidate => {
    const bindings = result.bindings.filter(r => r.subject === candidate.subject) as Array<{ p: string; o: string }>;
    return bindings.length ? [{ ...candidate, bindings }] : [];
  });
}

/** Guarded finalize and queued repair always require a complete reservation. */
export async function readAssertionLifecycleCandidates(
  store: TripleStore, contextGraphId: string, author: string, name: string, subGraphName?: string,
) {
  const rows = await loadLifecycleRows(store, contextGraphId, name, subGraphName, [author], false);
  return rows.map(({ bindings, ...candidate }) => ({
    ...candidate, record: decodeAssertionLifecycleRecord(bindings, 'strict-reservation'),
  }));
}

/** Only first-time signed finalization may stamp an unnumbered lane.
 * A partial reservation, malformed number or duplicate still fails closed. */
export async function readSignedFinalizeCandidates(
  store: TripleStore, contextGraphId: string, author: string, name: string, subGraphName?: string, fallback?: string,
) {
  const authors = fallback && fallback.toLowerCase() !== author.toLowerCase() ? [author, fallback] : [author];
  const rows = await loadLifecycleRows(store, contextGraphId, name, subGraphName, authors, true);
  return rows.map(({ bindings, ...candidate }) => {
    const unnumbered = !bindings.some(({ p }) =>
      p === 'http://dkg.io/ontology/kaId' || p === 'http://dkg.io/ontology/reservedUal');
    const states = bindings.filter(row => row.p === 'http://dkg.io/ontology/state');
    const raw = states.length === 1 ? states[0]?.o : undefined;
    const phase = raw === '"created"' ? 'created' as const : raw === '"discarded"' ? 'discarded' as const : 'other' as const;
    return { ...candidate, phase, record: decodeAssertionLifecycleRecord(bindings,
      unnumbered ? 'legacy' : 'strict-reservation') };
  });
}

/** Resolve historical lifecycle spelling without changing stored subjects or mutation lanes. */
export async function resolveAssertionReadAuthor(
  store: TripleStore, contextGraphId: string, author: string, name: string, subGraphName?: string,
): Promise<string> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(author)) return author;
  const match = lifecycleAddressMatch(contextGraphId, author, name, subGraphName);
  const corrupt = () => Object.assign(new Error('Cannot resolve an unambiguous working-memory lifecycle author'),
    { code: 'KA_WM_LIFECYCLE_CORRUPT' });
  // Bound by the assertion-name predicate/value and exact meta graph. Only the
  // EVM segment is case-insensitive: graph IDs, names and subgraphs retain case.
  const result = await store.query(`SELECT DISTINCT ?subject WHERE {
    GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      ?subject <http://dkg.io/ontology/assertionName> "${escapeSparqlLiteral(name)}" .
      FILTER(${match.filter})
    }
  }`, { source: 'publisher.assertion.read-author' });
  if (result.type !== 'bindings') throw corrupt();
  const authors = new Set<string>();
  for (const row of result.bindings) {
    const storedAuthor = typeof row.subject === 'string' && match.spelling(row.subject);
    if (!storedAuthor) throw corrupt();
    authors.add(storedAuthor);
  }
  if (authors.size > 1) throw corrupt();
  // An absent lifecycle retains the existing exact legacy-graph read behavior.
  return authors.values().next().value ?? author;
}
