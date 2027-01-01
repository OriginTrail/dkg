// SPDX-License-Identifier: Apache-2.0
import { createVariableAllocator } from './sparql-rewrite-names.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { groupBindingVariables, isSparqlKeyword, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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

// Graph injection introduces a shared variable even for a disjoint MINUS.
// Drop only top-level, non-subquery operands with no possible common
// binding, before the private graph key is introduced.
function removeDisjointMinus(scope: PreparedSparqlQuery): PreparedSparqlQuery {
  const { where, prepared: { tokens } } = scope;
  if (!where || scope.solutionPlan.nested.length) return scope;
  let source = scope.source;
  const spans: { start: number; end: number }[] = [];
  for (let i = where.openingTokenIndex + 1; i < where.closingTokenIndex; i++) {
    if (tokens[i]?.raw === '{') {
      i = scope.structure.braces.matchingTokenIndexes[i] ?? i;
      continue;
    }
    if (!isSparqlKeyword(tokens, i, 'MINUS') || tokens[i + 1]?.raw !== '{') continue;
    const end = scope.structure.braces.matchingTokenIndexes[i + 1];
    if (end === undefined || end === null || end <= i || end >= where.closingTokenIndex) continue;
    const left = groupBindingVariables(scope, where.openingTokenIndex, i, []).names;
    const right = groupBindingVariables(scope, i + 1, end, []).names;
    if (![...right.keys()].some(name => left.has(name))) {
      spans.push({ start: tokens[i]!.start, end: tokens[end + 1]?.raw === '.' ? tokens[end + 1]!.end : tokens[end]!.end });
    }
    i = end;
  }
  for (const { start, end } of spans.reverse()) source = source.slice(0, start) + ' ' + source.slice(end);
  return spans.length ? transitionGraphScope(scope, source) : scope;
}

/** Preserve the combined route's binding deduplication before slicing.
 * DISTINCT is applied to the caller's projection, not to the graph input.
 * Existing aggregate answers already use one read and remain unchanged. */
export function combinedSolutionScope(scope: PreparedSparqlQuery): PreparedSparqlQuery | undefined {
  if (!scope.solutionPlan.modified && !hasAggregation(scope)) return;
  scope = removeDisjointMinus(scope);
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
