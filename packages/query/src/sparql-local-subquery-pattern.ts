// SPDX-License-Identifier: Apache-2.0
import { hasAggregation } from './sparql-solution-set-modifiers.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { MAX_CALLER_GRAPH_BRANCHES } from './sparql-caller-graph-read.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { solutionProjectionPlan, readSelectProjection, type SolutionSelect, type SparqlQueryVariable, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

interface RenderPlan {
  entry: SolutionSelect;
  names: string[];
  children: RenderPlan[];
  where: PreparedSparqlQuery['where'] | undefined;
  replay: boolean;
}

/** Keep the active graph in sibling joins, hidden from the final projection. */
export function localSubqueryPattern(scope: PreparedSparqlQuery, graph: string, allocate: VariableAllocator): string | undefined {
  if (!scope.where || hasAggregation(scope)) return;
  const { source, prepared: { tokens } } = scope;
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where;
  const { modified, roots } = solutionProjectionPlan(scope);
  if (!modified) return;
  const outer = roots.find(entry => entry.index === scope.prepared.prologue.endTokenIndex);
  const top = (outer?.children ?? roots).filter(child => child.index > openingTokenIndex && child.end <= closingTokenIndex);
  if (!top.length || (top.length === 1 && top[0]!.sliced && !top[0]!.children.length)) return;

  const outputs = new Map<number, readonly SparqlQueryVariable[]>();
  function plan(entry: SolutionSelect): RenderPlan {
    const children = entry.children.map(plan);
    const projection = readSelectProjection(scope, entry, outputs);
    if (projection) outputs.set(entry.index, projection.outputs);
    const names = projection?.outputs.map(output => output.source) ?? [];
    const where = projection?.where;
    // Do not generate a second UUID, blank node or random value on replay.
    const replay = where && entry.sliced && names.length > 0
      && !tokens.slice(entry.start, entry.end).some(t =>
        t.kind === 'word' && ['RAND', 'UUID', 'STRUUID', 'BNODE'].includes(t.upper));
    return { entry, names, children, where, replay: !!replay };
  }
  const replaySource = createBlankNodeRenamer(scope);
  let copies = 0;
  function render(from: number, to: number, children: RenderPlan[], replay: boolean): string {
    const sourcePart = replay ? replaySource : (a: number, b: number) => source.slice(a, b);
    let text = '', cursor = from;
    for (const child of children) {
      const start = tokens[child.entry.index]!.start, end = tokens[child.entry.end]!.start;
      if (start < cursor || end > to) continue;
      text += sourcePart(cursor, start) + renderSelect(child, replay);
      cursor = end;
    }
    return text + sourcePart(cursor, to);
  }

  function renderSelect({ entry, where, names, children, replay }: RenderPlan, replaying: boolean): string {
    const { index, end, start, wildcard: star, values } = entry;
    const first = tokens[start]!;
    const from = tokens[index]!.start, to = tokens[end]!.start;
    if (!where) return source.slice(from, to);
    const head = source.slice(from, first.start);
    const projection = star ? names.join(' ') + ' ' : '';
    const rest = star ? first.end : first.start;
    const body = render(rest, to, children, replaying);
    if (!replay) {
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
    const replayText = `SELECT ${graph} ${outputs} ${flags} WHERE {
      { ${head}${graph} ${projection}${matches} ${trailing} }
    }`;
    return `{ ${winner} } { ${replayText} }`;
  }
  return render(openEnd, close, top.map(plan), false);
}
