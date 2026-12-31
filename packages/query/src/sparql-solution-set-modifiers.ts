// SPDX-License-Identifier: Apache-2.0
import { createVariableAllocator } from './sparql-rewrite-names.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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

/** Preserve the combined route's binding deduplication before slicing.
 * DISTINCT is applied to the caller's projection, not to the graph input.
 * Existing aggregate answers already use one read and remain unchanged. */
export function combinedSolutionScope(scope: PreparedSparqlQuery): PreparedSparqlQuery | undefined {
  if (hasAggregation(scope)) return scope;
  const { prepared, source } = scope;
  const { tokens } = prepared;
  const { modified, selects, outer } = scope.solutionPlan;
  if (!modified) return;
  let rewritten = source;
  // Apply edits in reverse source order to preserve all token coordinates.
  for (const projection of [...selects].reverse()) {
    // ASK and CONSTRUCT can also consume a sliced SELECT. Deduplicate
    // its projected rows before slicing, independently of the outer form.
    const outerSelect = scope.operation === 'SELECT' && projection === outer;
    if (projection.distinct || (!outerSelect && projection.sliceTokenIndex === undefined)) continue;
    const select = tokens[projection.selectTokenIndex]!;
    const end = tokens[projection.projectionTokenIndex - 1]!.end;
    rewritten = rewritten.slice(0, select.end) + ' DISTINCT ' + rewritten.slice(end);
  }
  return rewritten === source ? scope : transitionGraphScope(scope, rewritten);
}

export function adaptCombinedAsk(routed: PreparedSparqlQuery, blazegraph: boolean): PreparedSparqlQuery {
  // Blazegraph rejects solution modifiers on ASK. Oxigraph also rejects
  // aggregate HAVING expressions there. Keep the dataset on the outer ASK.
  if (routed.operation === 'ASK' && routed.where) {
    const tail = routed.prepared.tokens[routed.where.closingTokenIndex + 1];
    if (tail?.kind !== 'word') return routed;
    const grouped = tail.upper === 'GROUP' || tail.upper === 'HAVING';
    if (grouped || (blazegraph && ['ORDER', 'LIMIT', 'OFFSET'].includes(tail.upper))) {
      const { openEnd } = routed.where;
      // SELECT * is invalid with grouping. Keep one row per surviving group
      // so the subquery's OFFSET and LIMIT still apply before ASK.
      const projection = grouped
        ? `(1 AS ${createVariableAllocator(routed)('__dkgAsk')})` : '*';
      return transitionGraphScope(routed,
        `${routed.source.slice(0, openEnd)} { SELECT ${projection} WHERE { ${routed.source.slice(openEnd)}\n} }`);
    }
  }
  return routed;
}
