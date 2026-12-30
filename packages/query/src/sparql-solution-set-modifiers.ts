// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { hasNestedSelect } from './sparql-graph-dataset.js';
import { isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'SAMPLE', 'GROUP_CONCAT']);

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
      || (AGGREGATES.has(token.upper) && next?.kind === 'symbol' && next.logicalValue === '(');
  });
}

/**
 * The query to ask once over published and shared data together: one that groups, or one with an ORDER BY, whose
 * order, LIMIT and OFFSET then cover both. Two separate answers hold equal rows once, so a sorted SELECT gives
 * DISTINCT rows of its projection. `undefined` leaves the query to a read of each part:
 * - A LIMIT without an ORDER BY names no rows, and callers rely on getting rows of both parts.
 * - A nested SELECT without an aggregate is answered over all graphs of a part, and its rows join patterns in any of them.
 * - A MINUS that shares no bound variable with a row keeps it, which a graph variable around both would change.
 * - A DESCRIBE describes what it finds in a part from that part.
 */
export function combinedSolutionScope(scope: PreparedSparqlQuery): PreparedSparqlQuery | undefined {
  if (hasAggregation(scope)) return scope;
  const { tokens, prologue: { endTokenIndex: select } } = scope.prepared;
  if (!scope.solutionModifiers.hasOrderBy || scope.operation === 'DESCRIBE' || hasNestedSelect(scope)
    || tokens.some((_token, index) => isSparqlKeyword(tokens, index, 'MINUS'))) return undefined;
  if (scope.operation !== 'SELECT' || isSparqlKeyword(tokens, select + 1, 'DISTINCT')) return scope;
  const last = tokens[isSparqlKeyword(tokens, select + 1, 'REDUCED') ? select + 1 : select];
  return transitionGraphScope(scope, `${scope.source.slice(0, tokens[select].end)} DISTINCT ${scope.source.slice(last.end)}`);
}

/** Whether the query gives DISTINCT rows of plain variables, not grouped: equal matches then need no DISTINCT before it. */
export function answersDistinctRows(scope: PreparedSparqlQuery): boolean {
  if (scope.operation !== 'SELECT' || !scope.where || hasAggregation(scope)) return false;
  const { tokens, prologue: { endTokenIndex: select } } = scope.prepared;
  return isSparqlKeyword(tokens, select + 1, 'DISTINCT')
    && !tokens.slice(select + 2, scope.where.openingTokenIndex).some(token => token.kind === 'symbol' && token.logicalValue === '(');
}
