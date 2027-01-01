// SPDX-License-Identifier: Apache-2.0
import type { PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'SAMPLE', 'GROUP_CONCAT']);

export function isAggregateCall(tokens: PreparedSparqlQuery['prepared']['tokens'], i: number): boolean {
  const token = tokens[i], next = tokens[i + 1];
  return token?.kind === 'word' && AGGREGATES.has(token.upper)
    && next?.kind === 'symbol' && next.logicalValue === '(';
}

/**
 * True when a query, or a SELECT nested in it, makes one row out of several:
 * GROUP BY, HAVING, or an aggregate function. Its answer over several parts
 * cannot be put together from the answers for each part.
 *
 * Consume the canonical prepared token stream so active UCHAR spellings are
 * decoded exactly as they will be for execution while strings, comments, and
 * IRI bodies remain opaque. The aggregate check is intentionally broad — any
 * standard aggregate invalidates naive concatenation because per-graph
 * partial aggregates cannot be combined post-hoc.
 */
export function hasAggregation(scope: PreparedSparqlQuery): boolean {
  const { tokens } = scope.prepared;
  return tokens.some((token, index) => {
    if (token.kind !== 'word') return false;
    const next = tokens[index + 1];
    return token.upper === 'HAVING'
      || (token.upper === 'GROUP' && next?.kind === 'word' && next.upper === 'BY')
      || isAggregateCall(tokens, index);
  });
}
