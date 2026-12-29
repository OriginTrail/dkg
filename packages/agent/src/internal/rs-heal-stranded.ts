// SPDX-License-Identifier: Apache-2.0

/**
 * Which assets the proof repair of a graph still has to look at, page by page:
 * the question to the store, the place where the next pass goes on, and what a
 * pass came to.
 */
import { GRAPH_KA_CONTENT_SCOPE_VERSION, isSafeIri, sparqlString } from '@origintrail-official/dkg-core';
import type { QueryOptions, SelectResult, TripleStore } from '@origintrail-official/dkg-storage';

/** Graph-scoped KA metadata marker; its presence names the metadata graph. */
export const GRAPH_KA_CONTENT_SCOPE_VERSION_PREDICATE = 'http://dkg.io/ontology/contentScopeVersion';

export function rsHealStoreOptions(operation: string, signal?: AbortSignal): QueryOptions {
  return {
    priority: 'background',
    source: `agent.swm.rsHeal.${operation}`,
    ...(signal ? { signal } : {}),
  };
}

export type RsHealPassResult =
  | { status: 'completed'; inspected: number }
  | { status: 'skipped'; reason: 'not-current' | 'unsupported-store' | 'no-work' | 'invalid-result' | 'failed' }
  | { status: 'deferred'; reason: 'store-busy' };

/**
 * Assets (`?ual`, `?b`) whose scoped copy is missing or incomplete. Graph-scoped
 * assets never need that copy: proofs find them through the graph's own `_meta`.
 */
export function rsHealStrandedPattern(legacyMeta: string, scopedMeta: string): string {
  const DKG = 'http://dkg.io/ontology/';
  return `GRAPH <${legacyMeta}> { ?ual <${DKG}batchId> ?b }
       FILTER NOT EXISTS { GRAPH <${legacyMeta}> { ?ual <${GRAPH_KA_CONTENT_SCOPE_VERSION_PREDICATE}> ${GRAPH_KA_CONTENT_SCOPE_VERSION} } }
       FILTER NOT EXISTS { GRAPH <${scopedMeta}> { ?ual <${DKG}batchId> ?b ; <${DKG}materializedVersion> ?version } }`;
}

export async function readRsHealStrandedPage(
  store: TripleStore,
  legacyMeta: string,
  scopedMeta: string,
  cursor: string | undefined,
  batchSize: number,
  signal?: AbortSignal,
): Promise<SelectResult | null> {
  const result = await store.query(
    `SELECT ?ual ?b WHERE {
       ${rsHealStrandedPattern(legacyMeta, scopedMeta)}
       FILTER(isIRI(?ual))
       ${cursor ? `FILTER(STR(?ual) > ${sparqlString(cursor)})` : ''}
     }
     ORDER BY STR(?ual)
     LIMIT ${batchSize}`,
    rsHealStoreOptions('enumerate', signal),
  );
  return result.type === 'bindings' ? result : null;
}

export function advanceRsHealCursor(
  cursorMap: Map<string, string>,
  cursorKey: string,
  bindings: SelectResult['bindings'],
  batchSize: number,
  maxEntries: number,
): void {
  if (bindings.length === 0 || bindings.length < batchSize) {
    cursorMap.delete(cursorKey);
    return;
  }
  const lastUal = stripBindingQuotes(bindings[bindings.length - 1]?.['ual'] ?? '');
  if (!lastUal || !isSafeIri(lastUal)) {
    // The query constrains ?ual to an IRI, but fail open to a fresh scan rather
    // than pinning a corrupt cursor if an adapter returns malformed bindings.
    cursorMap.delete(cursorKey);
    return;
  }
  cursorMap.delete(cursorKey);
  cursorMap.set(cursorKey, lastUal);
  while (cursorMap.size > maxEntries) {
    const oldest = cursorMap.keys().next().value;
    if (oldest === undefined) break;
    cursorMap.delete(oldest);
  }
}

/**
 * Strip surrounding quotes from a SPARQL SELECT binding value — mirrors
 * `ka-extractor.ts:stripQuotes` verbatim so the RS-heal resolves the SAME
 * `?ual`/`?root` strings the prover does. IRIs come back bare from both store
 * adapters (oxigraph/sparql-http), so this is a no-op for them; it only peels
 * the `"..."` / `"value"^^<dt>` literal wrappers some result formats apply.
 */
export function stripBindingQuotes(v: string): string {
  if (v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1);
  }
  const ix = v.indexOf('"^^');
  if (v.startsWith('"') && ix !== -1) {
    return v.slice(1, ix);
  }
  return v;
}
