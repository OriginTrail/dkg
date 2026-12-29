// SPDX-License-Identifier: Apache-2.0
import { hasAggregation } from './sparql-solution-set-modifiers.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { MAX_CALLER_GRAPH_BRANCHES } from './sparql-caller-graph-read.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { isSparqlKeyword, solutionProjectionPlan, resolveSelectProjection, type SolutionSelect, type ResolvedSelect, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

interface RenderPlan {
  entry: SolutionSelect;
  names: string[];
  children: RenderPlan[];
  where: PreparedSparqlQuery['where'] | undefined;
  replay: boolean;
  deferred?: DeferredProjection;
}

interface DeferredProjection {
  variable: string;
  expression: string;
  omit: { start: number; end: number }[];
}

/** A generated output used only for display belongs to the winning row.
 * Keep it in place if it can change a filter, join, sort or nested pattern. */
function deferredOutput(scope: PreparedSparqlQuery, select: ResolvedSelect, call: number): DeferredProjection | undefined {
  const { where, entry, outputs } = select;
  if (!where || outputs.length < 2) return;
  const { tokens } = scope.prepared;
  const open = call - 1, close = call + 5;
  const alias = tokens[call + 4];
  if (alias?.kind !== 'variable' || !isSparqlKeyword(tokens, call + 3, 'AS')
    || scope.structure.parentheses.matchingTokenIndexes[open] !== close
    || scope.structure.parentheses.matchingTokenIndexes[call + 1] !== call + 2) return;
  const variable = outputs.find(output => output.logicalName === alias.logicalValue.slice(1));
  if (!variable) return;
  const bind = isSparqlKeyword(tokens, open - 1, 'BIND');
  if (bind ? close + 1 !== where.closingTokenIndex : open >= where.openingTokenIndex) return;
  const omit = [{ start: tokens[bind ? open - 1 : open]!.start, end: tokens[close]!.end }];
  for (let i = entry.start; i < entry.end; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'variable' || token.logicalValue.slice(1) !== variable.logicalName || i === call + 4) continue;
    if (!bind || i >= where.openingTokenIndex || scope.structure.parentheses.depthBefore[i] !== scope.structure.parentheses.depthBefore[entry.index]) return;
    omit.unshift({ start: token.start, end: token.end });
  }
  return { variable: variable.source, expression: scope.source.slice(tokens[open]!.start, tokens[close]!.end), omit };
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

  function plan(select: ResolvedSelect): RenderPlan {
    const { entry, outputs, where } = select;
    const children = select.children.map(plan);
    const calls: number[] = [];
    for (let i = entry.start; i < entry.end; i++) {
      const t = tokens[i]!;
      if (t.kind === 'word' && ['RAND', 'UUID', 'STRUUID', 'BNODE'].includes(t.upper)
        && scope.structure.parentheses.matchingTokenIndexes[i + 1]! > i) calls.push(i);
    }
    const deferred = entry.sliced && calls.length === 1 ? deferredOutput(scope, select, calls[0]!) : undefined;
    const names = outputs.map(output => output.source).filter(name => name !== deferred?.variable);
    // Never evaluate a volatile expression twice.
    const replay = entry.sliced && names.length > 0 && (calls.length === 0 || !!deferred);
    return { entry, names, children, where, replay, deferred };
  }
  const replaySource = createBlankNodeRenamer(scope);
  let copies = 0;
  function render(from: number, to: number, children: RenderPlan[], replay: boolean, deferred?: DeferredProjection): string {
    const slice = replay ? replaySource : (a: number, b: number) => source.slice(a, b);
    const sourcePart = (a: number, b: number) => {
      let part = '';
      for (const span of deferred?.omit ?? []) {
        if (span.start < a || span.end > b) continue;
        part += slice(a, span.start) + ' ';
        a = span.end;
      }
      return part + slice(a, b);
    };
    let text = '', cursor = from;
    for (const child of children) {
      const start = tokens[child.entry.index]!.start, end = tokens[child.entry.end]!.start;
      if (start < cursor || end > to) continue;
      text += sourcePart(cursor, start) + renderSelect(child, replay);
      cursor = end;
    }
    return text + sourcePart(cursor, to);
  }

  function renderSelect({ entry, where, names, children, replay, deferred }: RenderPlan, replaying: boolean): string {
    const { index, end, start, wildcard: star, values } = entry;
    const first = tokens[start]!;
    const from = tokens[index]!.start, to = tokens[end]!.start;
    if (!where) return source.slice(from, to);
    const head = source.slice(from, first.start);
    const projection = star ? names.join(' ') + ' ' : '';
    const rest = star ? first.end : first.start;
    const body = render(rest, to, children, replaying, deferred);
    if (!replay) {
      return `${head}${graph} ${projection}${body}`;
    }
    // The distinct page owns its slice. Restore the graph of each selected
    // binding by matching the same terms AND the same boundness. Otherwise
    // an unbound winner would also match a losing bound row.
    const flags = names.map(name => `(BOUND(${name}) AS ${allocate('__dkgBound')})`).join(' ');
    const outputs = names.join(' ');
    const winner = `SELECT ${outputs} ${deferred?.expression ?? ''} ${flags} WHERE { { ${head}${projection}${body} } }`;
    const trailing = values === undefined ? '' : source.slice(tokens[values]!.start, to);
    // A parent replay must repeat each child's graph restrictions as well
    // as its page. Bound the number of extra branches even for deep nesting.
    if (++copies > MAX_CALLER_GRAPH_BRANCHES) {
      throw new ScopedQueryViolationError('nested solution pages exceed the graph rewrite branch limit');
    }
    const matches = render(rest, tokens[where.closingTokenIndex]!.end, children, true, deferred);
    const replayText = `SELECT ${graph} ${outputs} ${flags} WHERE {
      { ${head}${graph} ${projection}${matches} ${trailing} }
    }`;
    return `{ ${winner} } { ${replayText} }`;
  }
  return render(openEnd, close, top.map(entry => plan(resolveSelectProjection(scope, entry))), false);
}
