// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { createBlankNodeRenamer } from './sparql-rewrite-names.js';
import { scopedSolutionModifiers, isSparqlKeyword, readSparqlQueryBoundaries, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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

function projectionPlan(scope: PreparedSparqlQuery) {
  let modified = false;
  const sliced = new Set<number>();
  for (const { modifier, selectIndex } of scopedSolutionModifiers(scope)) {
    modified = true;
    if (modifier !== 'ORDER BY' && selectIndex !== undefined) sliced.add(selectIndex);
  }
  return { modified, sliced };
}

/** Preserve the combined route's binding deduplication before slicing.
 * DISTINCT is applied to the caller's projection, not to the graph input.
 * Existing aggregate answers already use one read and remain unchanged. */
export function combinedSolutionScope(scope: PreparedSparqlQuery): PreparedSparqlQuery | undefined {
  if (hasAggregation(scope)) return scope;
  const { prepared, source } = scope;
  const { tokens } = prepared;
  const { modified, sliced: projections } = projectionPlan(scope);
  if (!modified) return;
  if (scope.operation !== 'SELECT') return scope;
  projections.add(prepared.prologue.endTokenIndex);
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

// The projection of a wildcard ends at its own closing brace. In particular
// a later outer BIND is allowed to introduce a new name.
function starVariables(scope: PreparedSparqlQuery, start: number, end: number): string {
  const variables = new Map<string, string>();
  for (const token of scope.prepared.tokens.slice(start, end)) {
    if (token.kind === 'variable') variables.set(token.logicalValue.slice(1), token.raw);
  }
  return [...variables.values()].join(' ');
}

/** Keep the active graph in sibling joins, hidden from the final projection. */
export function localSubqueryPattern(scope: PreparedSparqlQuery, graph: string): string | undefined {
  if (!scope.where || hasAggregation(scope)) return;
  const { tokens } = scope.prepared;
  const { sliced } = projectionPlan(scope);
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where;
  const selects = [];
  for (let i = openingTokenIndex + 1; i < closingTokenIndex; i++) {
    if (isSparqlKeyword(tokens, i, 'SELECT')) selects.push(i);
  }
  if (!selects.length || (selects.length === 1 && sliced.has(selects[0]!))) return;
  const replaySource = createBlankNodeRenamer(scope);
  let pattern = scope.source.slice(openEnd, close);
  for (const index of selects.reverse()) {
    const start = index + (isSparqlKeyword(tokens, index + 1, 'DISTINCT')
      || isSparqlKeyword(tokens, index + 1, 'REDUCED') ? 2 : 1);
    const first = tokens[start]!;
    const star = first.kind === 'symbol' && first.logicalValue === '*';
    const end = scope.structure.braces.matchingTokenIndexes[index - 1]!;
    if (end === undefined || end < start) continue;
    const before = first.start - openEnd;
    const visible = star ? starVariables(scope, start, end) : '';
    const projection = graph + ' ' + visible + ' ';
    if (sliced.has(index)) {
      // Slice the original projection once. Rejoin its matches to recover
      // their graph identities without charging duplicates against LIMIT.
      const { where } = readSparqlQueryBoundaries(scope.prepared, scope.structure, {
        operationTokenIndex: index, endTokenIndex: end,
      });
      if (!where) continue;
      const startAt = tokens[index]!.start - openEnd, endAt = tokens[end]!.start - openEnd;
      const replay = scope.source.slice(tokens[index]!.start, first.start) + projection
        + replaySource(star ? first.end : first.start, tokens[where.closingTokenIndex]!.end);
      pattern = pattern.slice(0, startAt) + `{ ${pattern.slice(startAt, endAt)} } { ${replay} }` + pattern.slice(endAt);
    } else {
      pattern = pattern.slice(0, before) + projection + pattern.slice(star ? first.end - openEnd : before);
    }
  }
  return pattern;
}
