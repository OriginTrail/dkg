// SPDX-License-Identifier: Apache-2.0
import { isSparqlKeyword, prepareSparql, prepareSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import type { QueryResult } from '../triple-store.js';

// Only prove simple mandatory graph patterns. Expressions, subqueries,
// alternatives and solution modifiers can legitimately leave variables unbound.
function mandatory(source: string): Set<string> {
  const prepared = prepareSparql(source);
  if (prepared.status !== 'valid') return new Set();
  const scope = prepareSparqlQuery(prepared);
  if (scope.operation !== 'SELECT' || !scope.where) return new Set();
  const { tokens } = prepared;
  const { openingTokenIndex, closingTokenIndex } = scope.where;
  const names = new Set<string>();
  for (let i = openingTokenIndex + 1; i < closingTokenIndex; i++) {
    const token = tokens[i]!;
    if (token.kind === 'variable') names.add(token.logicalValue.slice(1));
    else if (token.kind === 'word' && !isSparqlKeyword(tokens, i, 'GRAPH') && token.logicalValue !== 'a') return new Set();
    else if (token.kind === 'symbol' && !['{', '}', '.', ';', ','].includes(token.logicalValue)) return new Set();
  }
  return names;
}

let nextWarning = 0;

/** Buffered SELECT only. No partial answer escapes before a retry. */
export async function readCompleteBlazegraphResult(source: string, read: () => Promise<QueryResult>): Promise<QueryResult> {
  let required: Set<string> | undefined;
  let answer = await read();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (answer.type !== 'bindings' || !answer.variables?.length) break;
    const variables = answer.variables;
    let retry = false;
    for (const row of answer.bindings) {
      for (const key of variables) {
        if (Object.hasOwn(row, key) && row[key] !== undefined) continue;
        required ??= mandatory(source);
        if (!required.size) return answer;
        if (required.has(key)) { retry = true; break; }
      }
      if (retry) break;
    }
    if (!retry) break;
    if (Date.now() >= nextWarning) {
      nextWarning = Date.now() + 60_000;
      console.warn('[BlazegraphStore] Missing a required SELECT binding. Retrying the buffered read.');
    }
    answer = await read();
  }
  return answer;
}
