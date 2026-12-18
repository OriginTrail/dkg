// SPDX-License-Identifier: Apache-2.0
import { formatSparqlTerm } from '@origintrail-official/dkg-core';
import type { QueryOptions, TripleStore } from './triple-store.js';

// Only the exact VALUES query constructed below can opt out of blob
// rewriting. Keep this marker private to the operation, including when a
// decorator forwards the options to another query.
const lexicalRead = Symbol('normalizeLiteralTerms');
export function isLiteralNormalization(sparql: string, options?: QueryOptions): boolean {
  return (options as (QueryOptions & { [lexicalRead]?: string }) | undefined)?.[lexicalRead] === sparql;
}

/** Ask the backend for its own lexical forms without reading any graph.
 * Match rows by input ID, never by backend ordering or JS numeric coercion. */
export async function normalizeLiteralTerms(store: TripleStore, terms: readonly string[]) {
  const normalized = new Map<string, string>();
  for (let start = 0; start < terms.length; start += 64) {
    const batch = terms.slice(start, start + 64);
    const rows = batch.map((term, i) => `(<urn:term:${i}> ${formatSparqlTerm(term, { position: 'object' })})`).join(' ');
    const sparql = `SELECT ?id ?value WHERE { VALUES (?id ?value) { ${rows} } }`;
    const options = { [lexicalRead]: sparql, source: 'storage.normalizeLiteralTerms' };
    const result = await store.query(sparql, options);
    if (result.type !== 'bindings' || result.bindings.length !== batch.length) throw new Error('Cannot resolve stored literal terms');
    for (const [index, term] of batch.entries()) {
      const value = result.bindings.find(row => row.id === 'urn:term:' + index)?.value;
      if (typeof value !== 'string') throw new Error('Cannot resolve stored literal term');
      normalized.set(term, value);
    }
  }
  return normalized;
}
