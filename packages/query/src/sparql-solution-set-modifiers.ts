// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { scopedSolutionModifiers, isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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
  const { tokens } = prepared;
  const projections = new Set<number>();
  for (const { modifier, selectIndex } of scopedSolutionModifiers(scope)) {
    if (scope.operation !== 'SELECT') return scope;
    projections.add(prepared.prologue.endTokenIndex);
    if (selectIndex !== undefined && modifier !== 'ORDER BY') projections.add(selectIndex);
  }
  if (!projections.size) return;
  // Insert from right to left so each coordinate still names the raw token.
  let rewritten = source;
  for (const index of [...projections].sort((a, b) => b - a)) {
    const select = tokens[index]!, next = tokens[index + 1];
    if (next?.kind === 'word' && next.upper === 'DISTINCT') continue;
    const end = next?.kind === 'word' && next.upper === 'REDUCED' ? next.end : select.end;
    rewritten = rewritten.slice(0, select.end) + ' DISTINCT ' + rewritten.slice(end);
  }
  return rewritten === source ? scope : transitionGraphScope(scope, rewritten);
}

/** Keep the active graph in sibling joins, hidden from the final projection.
 * A subquery with its own page must still slice across the whole graph set. */
export function localSubqueryPattern(scope: PreparedSparqlQuery, graph: string): string | undefined {
  if (!scope.where || hasAggregation(scope)) return;
  const { tokens, prologue } = scope.prepared;
  const sliced = new Set<number>();
  for (const { modifier, selectIndex } of scopedSolutionModifiers(scope)) {
    if (selectIndex !== undefined && modifier !== 'ORDER BY') sliced.add(selectIndex);
  }
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where;
  let pattern = scope.source.slice(openEnd, close);
  let changed = false;
  for (let index = closingTokenIndex - 1; index > openingTokenIndex; index--) {
    if (index === prologue.endTokenIndex || sliced.has(index) || !isSparqlKeyword(tokens, index, 'SELECT')) continue;
    const start = index + (isSparqlKeyword(tokens, index + 1, 'DISTINCT')
      || isSparqlKeyword(tokens, index + 1, 'REDUCED') ? 2 : 1);
    const first = tokens[start]!;
    const star = first.kind === 'symbol' && first.logicalValue === '*';
    const before = first.start - openEnd;
    const visible = star ? scope.whereVariables.map(variable => variable.source).join(' ') : '';
    pattern = pattern.slice(0, before) + graph + ' ' + visible + ' ' + pattern.slice(star ? first.end - openEnd : before);
    changed = true;
  }
  return changed ? `GRAPH ${graph} { ${pattern} }` : undefined;
}
