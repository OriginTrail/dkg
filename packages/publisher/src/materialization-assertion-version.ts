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

// Keep the observation and its guard inseparable. Even an empty or partial
// observation must block an archive change if a confirmation arrives later.
export async function readVmConfirmationSnapshot(
  store: TripleStore, contextGraphId: string, ual: string,
) {
  const graph = contextGraphMetaUri(contextGraphId);
  const status = 'http://dkg.io/ontology/status';
  const root = 'http://dkg.io/ontology/merkleRoot';
  const predicates = [status, ASSERTION_VERSION, root];
  const result = await store.query(`SELECT ?p ?o WHERE {
    GRAPH <${assertSafeIri(graph)}> {
      VALUES ?p { <${status}> <${ASSERTION_VERSION}> <${root}> }
      <${assertSafeIri(ual)}> ?p ?o .
    }
  }`);
  if (result.type !== 'bindings') throw new Error('Cannot verify VM confirmation metadata');
  const bindings = result.bindings.map(({ p, o }) => {
    if (typeof p !== 'string' || typeof o !== 'string') throw new Error('Incomplete VM confirmation metadata');
    return { p, o };
  });
  const guard: Extract<AtomicWriteGuard, { kind: 'subject' }> = { kind: 'subject', graph, subject: ual, predicates, bindings };
  const single = (key: string) => {
    const matches = bindings.filter(row => row.p === key);
    return matches.length === 1 ? matches[0]!.o : undefined;
  };
  const raw = single(ASSERTION_VERSION);
  const version = raw && parseRdfLiteralTerm(raw);
  const hash = single(root);
  const confirmed = single(status) === '"confirmed"' && version && version.kind === 'typed'
    && version.datatype === 'http://www.w3.org/2001/XMLSchema#integer' && hash && /^"[0-9a-f]{64}"$/.test(hash)
    ? { version: version.value, root: hash } : undefined;
  return { confirmed, guard };
}
