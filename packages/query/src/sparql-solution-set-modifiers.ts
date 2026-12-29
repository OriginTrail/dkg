// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { MAX_CALLER_GRAPH_BRANCHES } from './sparql-caller-graph-read.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { solutionProjectionPlan, readSelectProjection, type SolutionSelect, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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
  const { modified, selects } = solutionProjectionPlan(scope);
  if (!modified) return;
  if (scope.operation !== 'SELECT') return scope;
  const projections = [...selects].filter(([index, entry]) =>
    index === prepared.prologue.endTokenIndex || entry.sliced).map(([index]) => index);
  // Insert from right to left so each coordinate still names the raw token.
  let rewritten = source;
  for (const index of projections.reverse()) {
    const select = tokens[index]!, projection = selects.get(index)!;
    if (projection.distinct) continue;
    const end = tokens[projection.start - 1]!.end;
    rewritten = rewritten.slice(0, select.end) + ' DISTINCT ' + rewritten.slice(end);
  }
  return rewritten === source ? scope : transitionGraphScope(scope, rewritten);
}

/** Keep the active graph in sibling joins, hidden from the final projection. */
export function localSubqueryPattern(scope: PreparedSparqlQuery, graph: string, allocate: VariableAllocator): string | undefined {
  if (!scope.where || hasAggregation(scope)) return;
  const { source, prepared: { tokens } } = scope;
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where;
  const selects = [...solutionProjectionPlan(scope).selects]
    .filter(([i]) => i > openingTokenIndex && i < closingTokenIndex);
  if (!selects.length || (selects.length === 1 && selects[0]![1].sliced)) return;

  const replaySource = createBlankNodeRenamer(scope);
  const top = selects.map(([, child]) => child)
    .filter(child => child.parentIndex === undefined || child.parentIndex < openingTokenIndex);
  let copies = 0;
  function render(from: number, to: number, children: SolutionSelect[], replay: boolean): string {
    const sourcePart = replay ? replaySource : (a: number, b: number) => source.slice(a, b);
    let text = '', cursor = from;
    for (const child of children) {
      const start = tokens[child.index]!.start, end = tokens[child.end]!.start;
      if (start < cursor || end > to) continue;
      text += sourcePart(cursor, start) + renderSelect(child, replay);
      cursor = end;
    }
    return text + sourcePart(cursor, to);
  }

  function renderSelect(entry: SolutionSelect, replaying: boolean): string {
    const { index, end, sliced, start, wildcard: star, values, children } = entry;
    const first = tokens[start]!;
    const from = tokens[index]!.start, to = tokens[end]!.start;
    const projectionInfo = readSelectProjection(scope, entry);
    if (!projectionInfo) return source.slice(from, to);
    const { where, names } = projectionInfo;
    const head = source.slice(from, first.start);
    const projection = star ? names.join(' ') + ' ' : '';
    const rest = star ? first.end : first.start;
    const body = render(rest, to, children, replaying);
    // Do not generate a second UUID, blank node or random value on replay.
    const volatile = tokens.slice(start, where.closingTokenIndex).some(t =>
      t.kind === 'word' && ['RAND', 'UUID', 'STRUUID', 'BNODE'].includes(t.upper));
    if (!sliced || volatile || !names.length) {
      return `${head}${graph} ${projection}${body}`;
    }
    // The distinct page owns its slice. Restore the graph of each selected
    // binding by matching the same terms AND the same boundness. Otherwise
    // an unbound winner would also match a losing bound row.
    const flags = names.map(name => `(BOUND(${name}) AS ${allocate('__dkgBound')})`).join(' ');
    const outputs = names.join(' ');
    const winner = `SELECT ${outputs} ${flags} WHERE { { ${head}${projection}${body} } }`;
    const trailing = values === undefined ? '' : source.slice(tokens[values]!.start, to);
    // A parent replay must repeat each child's graph restrictions as well
    // as its page. Bound the number of extra branches even for deep nesting.
    if (++copies > MAX_CALLER_GRAPH_BRANCHES) {
      throw new ScopedQueryViolationError('nested solution pages exceed the graph rewrite branch limit');
    }
    const matches = render(rest, tokens[where.closingTokenIndex]!.end, children, true);
    const replay = `SELECT ${graph} ${outputs} ${flags} WHERE {
      { ${head}${graph} ${projection}${matches} ${trailing} }
    }`;
    return `{ ${winner} } { ${replay} }`;
  }
  return render(openEnd, close, top, false);
}
