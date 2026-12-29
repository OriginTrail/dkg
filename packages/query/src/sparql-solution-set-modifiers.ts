// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { solutionModifierAt, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'SAMPLE', 'GROUP_CONCAT']);

/**
 * True when a query or nested SELECT groups or aggregates its solutions.
 * Its answer over several parts
 * cannot be put together from the answers for each part.
 *
 * Consume the canonical prepared token stream so active UCHAR spellings are
 * decoded exactly as they will be for execution while strings, comments, and
 * IRI bodies remain opaque. The aggregate check is intentionally broad — any
 * standard aggregate invalidates naive concatenation because per-graph
 * partial aggregates cannot be combined post-hoc.
 */
function hasAggregation(scope: PreparedSparqlQuery): boolean {
  const { tokens } = scope.prepared;
  return tokens.some((token, index) => {
    if (token.kind !== 'word') return false;
    const next = tokens[index + 1];
    return token.upper === 'HAVING'
      || (token.upper === 'GROUP' && next?.kind === 'word' && next.upper === 'BY')
      || (AGGREGATES.has(token.upper) && next?.kind === 'symbol' && next.logicalValue === '(');
  });
}

/** Preserve the combined route's binding deduplication before slicing.
 * DISTINCT is applied to the caller's projection, not to the graph input.
 * Existing aggregate answers already use one read and remain unchanged. */
export function combinedSolutionScope(scope: PreparedSparqlQuery): PreparedSparqlQuery | undefined {
  if (hasAggregation(scope)) return scope;
  const { prepared, source } = scope;
  if (!prepared.tokens.some((_, i) => solutionModifierAt(prepared, i))) return;
  if (scope.operation !== 'SELECT') return scope;
  const index = prepared.prologue.endTokenIndex;
  const select = prepared.tokens[index]!, next = prepared.tokens[index + 1];
  if (next?.kind === 'word' && next.upper === 'DISTINCT') return scope;
  const end = next?.kind === 'word' && next.upper === 'REDUCED' ? next.end : select.end;
  return transitionGraphScope(scope, source.slice(0, select.end) + ' DISTINCT ' + source.slice(end));
}
