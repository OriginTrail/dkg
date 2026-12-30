// SPDX-License-Identifier: Apache-2.0
import { expressionCall } from './sparql-filter-purity.js';
import type { GraphAccess } from './sparql-graph-access.js';
import { hasAggregation } from './sparql-solution-set-modifiers.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { isSparqlKeyword, readOrderTerm, readSparqlAssignment, resolveSelectProjection, selectBodyVariables, type SolutionSelect, type ResolvedSelect, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

// One budget for the entire expansion, including copies inside replays.
const MAX_SUBQUERY_BRANCHES = 128;

interface SourceSpan { start: number; end: number }
interface Operand extends SourceSpan {
  plan: SelectPlan;
  /** Original projected domain, including any display-only variable. */
  minus?: string[];
}
interface ScopePlan extends SourceSpan { children: Operand[] }
type SelectPlan = { kind: 'literal'; source: string } | {
  head: SourceSpan;
} & (
  | { kind: 'direct'; projection: string; match: ScopePlan }
  | { kind: 'once'; projection: string; prefix: SourceSpan; body: SourceSpan; closing: SourceSpan;
      names: string[]; trailing: SourceSpan; sort: OriginSort }
  | { kind: 'page'; page: PageProjection; match: ScopePlan;
      modifiers: { before: SourceSpan; order: string; after: SourceSpan }; trailing: SourceSpan }
);

interface PageProjection {
  /** Prefix to the original projection span, including any expansion of *. */
  matchProjection: string;
  keys: string[];
  visible: string[];
  deferred?: DeferredProjection;
}

type Copy = 'original' | 'match';

interface DeferredProjection {
  variable: string;
  expression: string;
  omit: SourceSpan[];
  hidden: string[];
}

/** A generated output used only for display belongs to the winning row.
 * Keep it in place if it can change a filter, join, sort or nested pattern. */
function deferredOutput(scope: PreparedSparqlQuery, select: ResolvedSelect, call: number): DeferredProjection | undefined {
  const { where, entry, outputs } = select;
  if (!where || !outputs.length) return;
  const { tokens } = scope.prepared;
  // Only a standalone fresh identifier preserves the solution key.
  // Evaluate wrappers and conditionals before grouping by their result.
  const open = call - 1;
  if (open < entry.start || tokens[open]!.raw !== '(') return;
  const assignment = readSparqlAssignment(scope, open);
  if (!assignment?.standaloneCall || assignment.expressionStart !== call ||
      tokens[call]!.kind !== 'word' || tokens[call]!.upper === 'RAND') return;
  const close = assignment.closing;
  const variable = outputs.find(output => output.logicalName === assignment.name);
  if (!variable) return;
  const bind = isSparqlKeyword(tokens, open - 1, 'BIND');
  if (bind ? close + 1 !== where.closingTokenIndex : open >= where.openingTokenIndex) return;
  const omit = [{ start: tokens[bind ? open - 1 : open]!.start, end: tokens[close]!.end }];
  for (let i = entry.start; i < entry.end; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'variable' || token.logicalValue.slice(1) !== variable.logicalName || i === assignment.targetIndex) continue;
    if (!bind || i >= where.openingTokenIndex || scope.structure.parentheses.depthBefore[i] !== scope.structure.parentheses.depthBefore[entry.index]) return;
    omit.unshift({ start: token.start, end: token.end });
  }
  const visible = new Set(outputs.map(output => output.logicalName));
  const hidden = selectBodyVariables(scope, select)
    .filter(output => !visible.has(output.logicalName)).map(output => output.source);
  return { hidden, variable: variable.source, expression: scope.source.slice(tokens[open]!.start, tokens[close]!.end), omit };
}

// Scan the outermost replay once. A volatile call anywhere in a child
// (including its ORDER BY) precludes replay of this parent altogether.
// Consequently descendants of a successful replay need no further scan.
function replayCall(scope: PreparedSparqlQuery, select: ResolvedSelect): number | 'unsafe' | undefined {
  const { entry, where, children } = select;
  let call: number | undefined;
  for (let i = entry.start; i < (where?.closingTokenIndex ?? entry.end); i++) {
    if (expressionCall(scope, i) !== 'volatile') continue;
    if (call !== undefined || children.some(child => child.entry.index <= i && i < child.entry.end)) return 'unsafe';
    call = i;
  }
  return call;
}

function replayProjection(scope: PreparedSparqlQuery, select: ResolvedSelect, replayed: boolean) {
  const { entry, where, outputs } = select;
  const call = replayed ? undefined : replayCall(scope, select);
  const deferred = typeof call === 'number' ? deferredOutput(scope, select, call) : undefined;
  const visible = outputs.map(output => output.source);
  const names = visible.filter(name => name !== deferred?.variable);
  const projection = entry.wildcard ? names.join(' ') + ' ' : '';
  // Never evaluate a volatile expression twice.
  // ORDER BY runs only in the winner. Anything volatile in the body
  // must be evaluated once, never included in a graph-keyed DISTINCT.
  const once = call !== undefined && !deferred;
  if (once && (!where || !names.length || select.children.length)) {
    throw new ScopedQueryViolationError('cannot replay a volatile expression in a nested solution page');
  }
  if (once) return { kind: 'once' as const, names, projection };
  // A generated ID distinguishes solutions even when their displayed
  // columns agree. Keep the original solution key inside the page.
  const hidden = deferred?.hidden ?? [];
  const page: PageProjection = {
    visible, keys: names.concat(hidden), deferred,
    matchProjection: (hidden.length ? hidden.join(' ') + ' ' : '') + projection,
  };
  return { kind: 'page' as const, page };
}

/** When the parent is replayed its child pages are evaluated again.
 * Keep the caller's ordering first, then break ties on the projected terms,
 * independently of scan order and the hidden source graph. */
function replayOrder(entry: SolutionSelect, names: string[]): string {
  const keys = names.map(name => `ASC(${name}) ASC(STR(${name})) ASC(LANG(${name})) ASC(STR(DATATYPE(${name})))`);
  return ` ${entry.ordered ? '' : 'ORDER BY '}${keys.join(' ')} `;
}

interface OriginSort { bindings: string; aggregates: string; modifiers: string }

/** ORDER precedes projection. When a group has several hidden sort
 * values, use the first value in the requested direction. */
function originSort(scope: PreparedSparqlQuery, select: ResolvedSelect, end: number, allocate: VariableAllocator): OriginSort {
  const { source, prepared: { tokens } } = scope;
  const where = select.where!;
  const start = tokens[where.closingTokenIndex]!.end;
  const plain = { bindings: '', aggregates: '', modifiers: source.slice(start, end) };
  if (!select.entry.ordered) return plain;
  const visible = new Set(select.outputs.map(output => output.logicalName));
  const stop = select.entry.sliceOffset ?? end;
  const orderStart = select.entry.orderStart;
  if (orderStart === undefined) return plain;
  let hidden: { from: number; to: number; descending: boolean } | undefined;
  for (let i = orderStart; i < select.entry.end && tokens[i]!.start < stop; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'variable' || visible.has(token.logicalValue.slice(1))) continue;
    const term = readOrderTerm(scope, orderStart, i);
    if (hidden || !term || tokens[term.last]!.end > stop) {
      throw new ScopedQueryViolationError('unsupported compound hidden ordering on a volatile nested page');
    }
    const { first, last, descending } = term;
    hidden = { from: tokens[first]!.start, to: tokens[last]!.end, descending };
    i = last;
  }
  if (!hidden) return plain;
  const { from, to, descending } = hidden;
  const value = allocate('__dkgSortValue');
  const key = allocate('__dkgOrder');
  return {
    bindings: `(${source.slice(from, to)} AS ${value})`,
    aggregates: `(${descending ? 'MAX' : 'MIN'}(${value}) AS ${key})`,
    modifiers: source.slice(start, from) + key + source.slice(to, end),
  };
}

/** Keep the active graph in sibling joins, hidden from the final projection. */
export function localSubqueryPattern(scope: PreparedSparqlQuery, graph: string, allocate: VariableAllocator, access: GraphAccess): string | undefined {
  const plan = planLocalSubqueries(scope, allocate);
  return plan && renderLocalSubqueries(plan, scope, graph, allocate, access);
}

function planLocalSubqueries(scope: PreparedSparqlQuery, allocate: VariableAllocator): ScopePlan | undefined {
  if (!scope.where || hasAggregation(scope)) return;
  const { source, prepared: { tokens } } = scope;
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where;
  const { modified, nested: top } = scope.solutionPlan;
  if (!modified || !top.length) return;
  // Hide the graph at a page boundary only when the page fills the whole
  // outer group. Ordinary triple patterns on either side also need its key.
  function operand(entry: SolutionSelect) {
    let open = entry.index - 1, close = entry.end;
    while (open > openingTokenIndex && scope.structure.braces.matchingTokenIndexes[open - 1] === close + 1) {
      open--;
      close++;
    }
    return { open, close };
  }
  if (top.length === 1 && top[0]!.sliceOffset !== undefined && !top[0]!.children.length) {
    const span = operand(top[0]!);
    if (span.open === openingTokenIndex && span.close === closingTokenIndex) return;
  }

  function planOperand(select: ResolvedSelect, replayed = false): Operand {
    const { entry, outputs } = select;
    const { open, close } = operand(entry);
    if (isSparqlKeyword(tokens, open - 1, 'MINUS')) {
      // Replace the operator and all its braces. An empty domain can
      // never remove a solution, so there is no right side to render.
      const minus = outputs.map(output => output.source);
      return { start: tokens[open - 1]!.start, end: tokens[close]!.end,
        minus, plan: minus.length ? planSelect(select, replayed) : { kind: 'literal', source: '' } };
    }
    return { start: tokens[entry.index]!.start, end: tokens[entry.end]!.start, plan: planSelect(select, replayed) };
  }

  function planSelect(select: ResolvedSelect, replayed: boolean): SelectPlan {
    const { entry, where } = select;
    const { index, end, start, wildcard: star, values } = entry;
    const from = tokens[index]!.start, to = tokens[end]!.start;
    if (!where) return { kind: 'literal', source: source.slice(from, to) };
    const first = tokens[start]!;
    const head = { start: from, end: first.start };
    const rest = star ? first.end : first.start;
    const planChildren = () => select.children.map(child => planOperand(child, replayed || entry.sliceOffset !== undefined));
    if (entry.sliceOffset === undefined) return { head, kind: 'direct',
      projection: star ? select.outputs.map(output => output.source).join(' ') + ' ' : '',
      match: { start: rest, end: to, children: planChildren() } };
    const route = replayProjection(scope, select, replayed);
    const trailing = { start: values === undefined ? to : tokens[values]!.start, end: to };
    const opening = tokens[where.openingTokenIndex]!, closing = tokens[where.closingTokenIndex]!;
    if (route.kind === 'once') return { head, ...route, trailing,
      sort: originSort(scope, select, trailing.start, allocate),
      prefix: { start: rest, end: opening.end },
      body: { start: opening.end, end: closing.start },
      closing: { start: closing.start, end: closing.end },
    };
    const { keys: names } = route.page;
    const matchEnd = closing.end;
    const order = replayed && names.length ? replayOrder(entry, names) : '';
    const insert = order ? entry.sliceOffset : to;
    return { head, ...route, trailing,
      match: { start: rest, end: matchEnd, children: planChildren() },
      modifiers: { before: { start: matchEnd, end: insert }, order, after: { start: insert, end: to } },
    };
  }

  return { start: openEnd, end: close, children: top.map(entry => planOperand(resolveSelectProjection(scope, entry))) };
}

function renderLocalSubqueries(
  root: ScopePlan, scope: PreparedSparqlQuery, graph: string, allocate: VariableAllocator, access: GraphAccess,
): string {
  const { source } = scope;
  const replaySource = createBlankNodeRenamer(scope);
  let remaining = MAX_SUBQUERY_BRANCHES;
  function reserve(count: number, kind: string) {
    remaining -= count;
    if (remaining < 0) throw new ScopedQueryViolationError(`nested ${kind} exceed the graph rewrite branch limit`);
  }
  function renderOperand(operand: Operand, copy: Copy): string {
    const { plan, minus } = operand;
    if (!minus) return renderSelect(plan, copy);
    if (!minus.length) return '';
    reserve(minus.length, 'MINUS alternatives');
    // Graph identity alone cannot make two disjoint domains overlap.
    // Each emitted copy needs private marks, even inside a parent replay.
    const domain = minus.map(name => ({ name, flag: allocate('__dkgShared') }));
    const mark = domain.map(({ name, flag }) => `BIND(BOUND(${name}) AS ${flag})`).join(' ');
    const choices = domain.map(({ flag }) => `{ VALUES ${flag} { true } }`).join(' UNION ');
    const overlap = domain.map(({ name, flag }) => `(BOUND(${flag}) && BOUND(${name}))`).join(' || ');
    return ` ${mark} MINUS { { ${renderSelect(plan, copy)} } { ${choices} } FILTER(${overlap}) } `;
  }
  function render(from: number, to: number, children: Operand[], copy: Copy, deferred?: DeferredProjection): string {
    const slice = copy === 'match' ? replaySource : (a: number, b: number) => source.slice(a, b);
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
      if (child.start < cursor || child.end > to) continue;
      text += sourcePart(cursor, child.start) + renderOperand(child, copy);
      cursor = child.end;
    }
    return text + sourcePart(cursor, to);
  }

  function renderSelect(plan: SelectPlan, copy: Copy): string {
    if (plan.kind === 'literal') return plan.source;
    const part = ({ start, end }: SourceSpan) => render(start, end, [], copy);
    const head = part(plan.head);
    if (plan.kind === 'direct') {
      return `${head}${graph} ${plan.projection}${render(plan.match.start, plan.match.end, plan.match.children, copy)}`;
    }
    reserve(1, 'solution pages');
    const trailing = part(plan.trailing);
    if (plan.kind === 'once') {
      const { projection, names } = plan;
      // Evaluate volatile filters once. Page the projected bindings with
      // their contributing graph IRIs and expand only the winning groups.
      // SPARQL IRIs cannot contain literal spaces.
      const origins = allocate('__dkgOrigins');
      const outputs = names.join(' ');
      const origin = allocate('__dkgOrigin');
      const { bindings, aggregates, modifiers } = plan.sort;
      const matches = part(plan.prefix) + ' ' + access.origins(part(plan.body), origin) + ' ' + part(plan.closing);
      return `{ SELECT ${graph} ${outputs} WHERE {
        { SELECT ${outputs} ${aggregates} (GROUP_CONCAT(DISTINCT STR(${origin}); SEPARATOR=" ") AS ${origins}) WHERE {
          { ${head}${origin} ${bindings} ${projection}${matches} ${trailing} }
        } GROUP BY ${outputs} ${modifiers} }
        ${access.expand(graph)}
        FILTER(CONTAINS(CONCAT(" ", ${origins}, " "), CONCAT(" ", STR(${graph}), " ")))
      } }`;
    }
    const { match, modifiers } = plan;
    const { keys: names, visible, matchProjection, deferred } = plan.page;
    const matchBody = (mode: Copy) => render(match.start, match.end, match.children, mode, deferred);
    const body = matchBody(copy) + part(modifiers.before) + modifiers.order + part(modifiers.after);
    // The distinct page owns its slice. Restore the graph of each selected
    // binding by matching the same terms AND the same boundness. Otherwise
    // an unbound winner would also match a losing bound row.
    // A fixed pattern pages one empty mapping. The constant gives
    // it an internal key without making the graph part of the slice.
    const unit = names.length ? '' : `(1 AS ${allocate('__dkgUnit')}) `;
    const flags = names.map(name => `(BOUND(${name}) AS ${allocate('__dkgBound')})`).join(' ');
    const outputs = names.join(' ');
    const page = `${head}${unit}${matchProjection}${body}`;
    const winner = names.length ? `SELECT ${outputs} ${deferred?.expression ?? ''} ${flags} WHERE { { ${page} } }` : page;
    const matches = matchBody('match');
    const replay = `${head}${graph} ${matchProjection}${matches} ${trailing}`;
    const replayText = names.length ? `SELECT ${graph} ${outputs} ${flags} WHERE { { ${replay} } }` : replay;
    const joined = `{ ${winner} } { ${replayText} }`;
    if (!names.length) return `SELECT ${graph} ${deferred?.expression ?? ''} WHERE { ${joined} }`;
    if (!deferred?.hidden.length) return joined;
    return `SELECT ${graph} ${visible.join(' ')} WHERE { ${joined} }`;
  }
  return render(root.start, root.end, root.children, 'original');
}
