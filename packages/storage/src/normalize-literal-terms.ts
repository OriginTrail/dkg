// SPDX-License-Identifier: Apache-2.0
import { formatSparqlTerm } from '@origintrail-official/dkg-core';
import type { TripleStore } from './triple-store.js';

/** Ask the backend for its own lexical forms without reading any graph.
 * Match rows by input ID, never by backend ordering or JS numeric coercion. */
export async function normalizeLiteralTerms(store: TripleStore, terms: readonly string[]) {
  const normalized = new Map<string, string>();
  for (let start = 0; start < terms.length; start += 64) {
    const batch = terms.slice(start, start + 64);
    const rows = batch.map((term, i) => `(<urn:term:${i}> ${formatSparqlTerm(term, { position: 'object' })})`).join(' ');
    const result = await store.query(`SELECT ?id ?value WHERE { VALUES (?id ?value) { ${rows} } }`,
      { valuesOnly: true, source: 'storage.normalizeLiteralTerms' });
    if (result.type !== 'bindings' || result.bindings.length !== batch.length) throw new Error('Cannot resolve stored literal terms');
    for (const [index, term] of batch.entries()) {
      const value = result.bindings.find(row => row.id === 'urn:term:' + index)?.value;
      if (typeof value !== 'string') throw new Error('Cannot resolve stored literal term');
      normalized.set(term, value);
    }
  }
  return normalized;
}
