// SPDX-License-Identifier: Apache-2.0
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import { assertSafeIri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import type { TripleStore, QueryOptions, AtomicWriteGuard } from '@origintrail-official/dkg-storage';

const ASSERTION_VERSION = 'http://dkg.io/ontology/assertionVersion';

/** Read under the caller-owned lock after its graph/UAL validation. Decode lazily so
 * stale-write callers can retain their early-return policy without inspecting later rows. */
export async function readStoredAssertionVersions(
  store: TripleStore,
  metaGraph: string,
  ual: string,
  options?: QueryOptions,
): Promise<Iterable<bigint>> {
  const result = await store.query(`
    SELECT ?version WHERE {
      GRAPH <${metaGraph}> {
        <${ual}> <${ASSERTION_VERSION}> ?version .
      }
    }
  `, options);
  if (result.type !== 'bindings') return [];
  return decodeAssertionVersions(result.bindings, ual);
}

function* decodeAssertionVersions(rows: readonly Record<string, string>[], ual: string): Iterable<bigint> {
  for (const row of rows) {
    const raw = row.version;
    const lexical = raw?.match(/^"([^"\\]*(?:\\.[^"\\]*)*)"(?:\^\^.*|@.*)?$/)?.[1] ?? raw;
    if (lexical === undefined || !/^\d+$/.test(lexical)) {
      throw new Error(`Invalid stored assertionVersion metadata for ${ual}: ${raw ?? '<missing>'}`);
    }
    yield BigInt(lexical);
  }
}

/** Return the greatest stored assertion version; callers own materialization locking and repair policy. */
export async function readCurrentAssertionVersion(
  store: TripleStore,
  metaGraph: string,
  ual: string,
  options?: QueryOptions,
): Promise<bigint | undefined> {
  assertSafeIri(metaGraph);
  assertSafeIri(ual);
  let latest: bigint | undefined;
  for (const version of await readStoredAssertionVersions(store, metaGraph, ual, options)) {
    if (latest === undefined || version > latest) latest = version;
  }
  return latest;
}

/** Editing requires a single confirmed integer version. Materialization's
 * permissive legacy maximum would let ambiguous evidence authorize an edit. */
export async function readConfirmedAssertionVersion(
  store: TripleStore, contextGraphId: string, ual: string,
): Promise<{ version: string; root: string; guard: Extract<AtomicWriteGuard, { kind: 'subject' }> } | undefined> {
  const result = await store.query(`SELECT ?status ?version ?root WHERE {
    GRAPH <${assertSafeIri(contextGraphMetaUri(contextGraphId))}> {
      <${assertSafeIri(ual)}> <http://dkg.io/ontology/status> ?status ;
        <${ASSERTION_VERSION}> ?version ;
        <http://dkg.io/ontology/merkleRoot> ?root .
    }
  }`);
  if (result.type !== 'bindings' || result.bindings.length !== 1) return undefined;
  const row = result.bindings[0];
  if (row?.status !== '"confirmed"' || typeof row.version !== 'string') return undefined;
  const version = parseRdfLiteralTerm(row.version);
  if (version?.kind !== 'typed' || version.datatype !== 'http://www.w3.org/2001/XMLSchema#integer') return undefined;
  if (typeof row.root !== 'string' || !/^"[0-9a-f]{64}"$/.test(row.root)) return undefined;
  const bindings = [
    { p: 'http://dkg.io/ontology/status', o: row.status },
    { p: ASSERTION_VERSION, o: row.version },
    { p: 'http://dkg.io/ontology/merkleRoot', o: row.root },
  ];
  return { version: version.value, root: row.root,
    guard: { kind: 'subject', graph: contextGraphMetaUri(contextGraphId), subject: ual,
      predicates: bindings.map(term => term.p), bindings },
  };
}
