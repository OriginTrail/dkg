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
  for (let i = openingTokenIndex + 1; i < closingTokenIndex; i++) {
    const token = tokens[i]!;
    if (token.kind === 'word' && !isSparqlKeyword(tokens, i, 'GRAPH') && token.logicalValue !== 'a') return new Set();
    else if (token.kind === 'symbol' && !['{', '}', '.', ';', ','].includes(token.logicalValue)) return new Set();
  }
  const names = new Set(scope.whereVariables.map(variable => variable.logicalName));
  const projected = new Set<string>();
  for (let i = prepared.prologue.endTokenIndex; i < openingTokenIndex; i++) {
    const token = tokens[i];
    if (!token || scope.structure.parentheses.depthBefore[i] !== 0) continue;
    if (token.kind === 'symbol' && token.logicalValue === '*') return names;
    if (token.kind === 'variable' && names.has(token.logicalValue.slice(1))) projected.add(token.logicalValue.slice(1));
  }
  return projected;
}

let nextWarning = 0;

/** Buffered SELECT only. No partial answer escapes before a retry. */
export async function readCompleteBlazegraphResult(source: string, read: () => Promise<QueryResult>): Promise<QueryResult> {
  let required: Set<string> | undefined;
  const needsRetry = (answer: QueryResult): boolean => {
    if (answer.type !== 'bindings' || !answer.bindings.length) return false;
    // A truncated header can omit the very variable missing from every row.
    required ??= mandatory(source);
    if (!required.size) return false;
    for (const row of answer.bindings) {
      for (const key of required) {
        if (!Object.hasOwn(row, key) || row[key] === undefined) return true;
      }
    }
    return false;
  };
  let answer = await read();
  for (let attempt = 0; attempt < 2 && needsRetry(answer); attempt++) {
    if (Date.now() >= nextWarning) {
      nextWarning = Date.now() + 60_000;
      console.warn('[BlazegraphStore] Missing a required SELECT binding. Retrying the buffered read.');
    }
    answer = await read();
  }
  return answer;
}
