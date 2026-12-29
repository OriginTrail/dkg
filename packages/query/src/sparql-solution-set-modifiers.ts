// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { solutionProjectionPlan, isSparqlKeyword, readSparqlQueryBoundaries, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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
    const select = tokens[index]!, next = tokens[index + 1];
    if (next?.kind === 'word' && next.upper === 'DISTINCT') continue;
    const end = next?.kind === 'word' && next.upper === 'REDUCED' ? next.end : select.end;
    rewritten = rewritten.slice(0, select.end) + ' DISTINCT ' + rewritten.slice(end);
  }
  return rewritten === source ? scope : transitionGraphScope(scope, rewritten);
}

// A wildcard ends at the enclosing brace. Never introduce names from a
// later sibling or a BIND that belongs to the outer query.
function variableNames(scope: PreparedSparqlQuery, start: number, end: number): string[] {
  const variables = new Map<string, string>();
  for (const token of scope.prepared.tokens.slice(start, end)) {
    if (token.kind === 'variable') variables.set(token.logicalValue.slice(1), token.raw);
  }
  return [...variables.values()];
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
  // Render children before their parents. Only original source coordinates
  // delimit a group, regardless of how much its children grew.
  const edits: { from: number; to: number; text: string }[] = [];
  function render(from: number, to: number): string {
    let text = '', cursor = from;
    while (edits.length && edits.at(-1)!.from < to) {
      const child = edits.pop()!;
      text += source.slice(cursor, child.from) + child.text;
      cursor = child.to;
    }
    return text + source.slice(cursor, to);
  }

  for (const [index, { end, sliced }] of selects.reverse()) {
    const { where } = readSparqlQueryBoundaries(scope.prepared, scope.structure, {
      operationTokenIndex: index, endTokenIndex: end,
    });
    if (!where) continue;
    const start = index + (isSparqlKeyword(tokens, index + 1, 'DISTINCT')
      || isSparqlKeyword(tokens, index + 1, 'REDUCED') ? 2 : 1);
    const first = tokens[start]!;
    const star = first.kind === 'symbol' && first.logicalValue === '*';
    const from = tokens[index]!.start, to = tokens[end]!.start;
    const names = star ? variableNames(scope, where.openingTokenIndex, end)
      : variableNames(scope, start, where.openingTokenIndex);
    const head = source.slice(from, first.start);
    const projection = star ? names.join(' ') + ' ' : '';
    const rest = star ? first.end : first.start;
    const body = render(rest, to);
    // Never repeat a computed projection or a non-deterministic expression.
    const computed = tokens.slice(start, where.openingTokenIndex).some(t => t.kind === 'symbol' && t.logicalValue === '(');
    const volatile = tokens.slice(start, end).some(t => t.kind === 'word' && ['RAND', 'UUID', 'STRUUID', 'BNODE'].includes(t.upper));
    if (!sliced || computed || volatile) {
      edits.push({ from, to, text: `${head}${graph} ${projection}${body}` });
      continue;
    }
    // The distinct page owns its slice. Restore the graph of each selected
    // binding by matching the same terms AND the same boundness. Otherwise
    // an unbound winner would also match a losing bound row.
    const flags = names.map(name => `(BOUND(${name}) AS ${allocate('__dkgBound')})`).join(' ');
    const winner = `${head}${flags} ${projection}${body}`;
    const replay = `${head}${graph} ${flags} ${projection}${replaySource(rest, tokens[where.closingTokenIndex]!.end)}`;
    edits.push({ from, to, text: `{ ${winner} } { ${replay} }` });
  }
  return render(openEnd, close);
}
