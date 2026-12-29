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
  const { prepared, source, structure } = scope;
  const { tokens } = prepared;
  const selectAtDepth = new Map<number, number>();
  const projections = new Set<number>();
  const outer = prepared.prologue.endTokenIndex;
  if (scope.operation === 'SELECT') selectAtDepth.set(0, outer);
  for (const [index, token] of tokens.entries()) {
    const depth = structure.braces.depthBefore[index]!;
    if (token.kind === 'symbol' && token.logicalValue === '{') {
      const next = tokens[index + 1];
      if (next?.kind === 'word' && next.upper === 'SELECT') selectAtDepth.set(depth + 1, index + 1);
      else selectAtDepth.delete(depth + 1);
    }
    const modifier = solutionModifierAt(prepared, index);
    if (!modifier) continue;
    if (scope.operation !== 'SELECT') return scope;
    projections.add(outer);
    const owner = selectAtDepth.get(depth);
    if (owner !== undefined && modifier !== 'ORDER BY') projections.add(owner);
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
