// SPDX-License-Identifier: Apache-2.0
import { transitionGraphScope } from './sparql-query-transition.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { solutionProjectionPlan, isSparqlKeyword, readSparqlQueryBoundaries, variablesInRange, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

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

  for (const [index, { end, sliced, start, wildcard: star, values }] of selects.reverse()) {
    const { where } = readSparqlQueryBoundaries(scope.prepared, scope.structure, {
      operationTokenIndex: index, endTokenIndex: end,
    });
    if (!where) continue;
    const first = tokens[start]!;
    const from = tokens[index]!.start, to = tokens[end]!.start;
    // Only named outputs participate in a replay join. Inputs to an
    // expression such as STR(?s) AS ?key are private to that projection.
    const names = star
      ? variablesInRange(scope.prepared, where.openingTokenIndex, end).map(variable => variable.source)
      : tokens.slice(start, where.openingTokenIndex).flatMap((t, offset) => {
        if (t.kind !== 'variable') return [];
        const i = start + offset;
        return scope.structure.parentheses.depthBefore[i] === scope.structure.parentheses.depthBefore[index]
          || isSparqlKeyword(tokens, i - 1, 'AS') ? [t.raw] : [];
      });
    const head = source.slice(from, first.start);
    const projection = star ? names.join(' ') + ' ' : '';
    const rest = star ? first.end : first.start;
    const body = render(rest, to);
    // Do not generate a second UUID, blank node or random value on replay.
    const volatile = tokens.slice(start, where.closingTokenIndex).some(t =>
      t.kind === 'word' && ['RAND', 'UUID', 'STRUUID', 'BNODE'].includes(t.upper));
    if (!sliced || volatile || !names.length) {
      edits.push({ from, to, text: `${head}${graph} ${projection}${body}` });
      continue;
    }
    // The distinct page owns its slice. Restore the graph of each selected
    // binding by matching the same terms AND the same boundness. Otherwise
    // an unbound winner would also match a losing bound row.
    const flags = names.map(name => `(BOUND(${name}) AS ${allocate('__dkgBound')})`).join(' ');
    const outputs = names.join(' ');
    const winner = `SELECT ${outputs} ${flags} WHERE { { ${head}${projection}${body} } }`;
    const trailing = values === undefined ? '' : source.slice(tokens[values]!.start, to);
    const matches = replaySource(rest, tokens[where.closingTokenIndex]!.end);
    const replay = `SELECT ${graph} ${outputs} ${flags} WHERE {
      { ${head}${graph} ${projection}${matches} ${trailing} }
    }`;
    edits.push({ from, to, text: `{ ${winner} } { ${replay} }` });
  }
  return render(openEnd, close);
}
