// SPDX-License-Identifier: Apache-2.0
import { expressionCall } from './sparql-filter-purity.js';
import type { GraphAccess } from './sparql-graph-access.js';
import { hasAggregation } from './sparql-solution-set-modifiers.js';
import { createBlankNodeRenamer, type VariableAllocator } from './sparql-rewrite-names.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { isSparqlKeyword, orderExpressions, groupBindingVariables, projectedAssignment, resolveSelectProjection, selectBodyVariables, type SolutionSelect, type ResolvedSelect, type PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';

// One budget for the entire expansion, including copies inside replays.
const MAX_SUBQUERY_BRANCHES = 128;

interface SourceSpan { start: number; end: number }
type Operand = SourceSpan & (
  | { kind: 'omit' }
  | { kind: 'join'; plan: SelectPlan }
  | { kind: 'minus'; body: ScopePlan; domain: string[] }
);
interface ScopePlan extends SourceSpan { children: Operand[] }
interface SelectLayout {
  head: SourceSpan;
  prefix: SourceSpan;
  closing: SourceSpan;
  order: SourceSpan;
  slice: SourceSpan;
  trailing: SourceSpan;
}
type Once = { kind: 'once'; body: SourceSpan; checks: SourceSpan[]; names: string[]; projection: string;
  sort: OriginSort; labeledBlank?: SourceSpan; tieBreak: string };
type Page = { kind: 'page'; body: ScopePlan; page: PageProjection; tieBreak: string };
type SelectPlan = { volatile: boolean } & ({ kind: 'literal'; source: string } | SelectLayout & (
  | { kind: 'direct'; body: ScopePlan; projection: string } | Once | Page
));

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
  // VALUES and UNION can repeat an identical binding in a single graph.
  // Generate its ID per occurrence, before DISTINCT and the page boundary.
  for (let i = where.openingTokenIndex + 1; i < entry.endTokenIndex; i++) {
    if (isSparqlKeyword(tokens, i, 'VALUES') || isSparqlKeyword(tokens, i, 'UNION')) return;
  }
  // Only a standalone fresh identifier preserves the solution key.
  // Evaluate wrappers and conditionals before grouping by their result.
  // readSparqlAssignment marks only zero-argument calls as standalone.
  const open = call - 1;
  if (open < entry.projectionTokenIndex || tokens[open]!.raw !== '(') return;
  const assignment = projectedAssignment(scope, select, open);
  if (!assignment?.standaloneCall || assignment.expressionStart !== call ||
      expressionCall(scope, call) !== 'fresh') return;
  const close = assignment.closing;
  const variable = outputs.find(output => output.logicalName === assignment.name);
  if (!variable) return;
  if (assignment.references.some(ref => !assignment.bind || !ref.projected)) return;
  const omit = [...assignment.references, assignment.span];
  const visible = new Set(outputs.map(output => output.logicalName));
  const hidden = selectBodyVariables(scope, select)
    .filter(output => !visible.has(output.logicalName)).map(output => output.source);
  return { hidden, variable: variable.source, expression: scope.source.slice(tokens[open]!.start, tokens[close]!.end), omit };
}

// ORDER BY runs only in the winner, but rerunning the entire SELECT
// would evaluate that order again. Skip tokens owned by child plans.
function localCalls(scope: PreparedSparqlQuery, select: ResolvedSelect) {
  const { children } = select;
  const { entry, where } = select;
  const through = where?.closingTokenIndex ?? entry.endTokenIndex;
  const calls: number[] = [];
  let volatile = false, child = 0, blanks = 0;
  let labeledBlank: SourceSpan | undefined;
  for (let i = entry.projectionTokenIndex; i < entry.endTokenIndex; i++) {
    const nested = children[child];
    if (nested && i === nested.entry.selectTokenIndex) {
      child++;
      i = nested.entry.endTokenIndex;
      continue;
    }
    const kind = expressionCall(scope, i);
    if (kind !== 'fresh' && kind !== 'volatile') continue;
    volatile = true;
    if (isSparqlKeyword(scope.prepared.tokens, i, 'BNODE')) {
      blanks++;
      const end = scope.structure.parentheses.matchingTokenIndexes[i + 1];
      if (end !== undefined && end > i + 2 && i < through) {
        labeledBlank = { start: scope.prepared.tokens[i]!.start, end: scope.prepared.tokens[end]!.end };
      }
    }
    if (i < through) calls.push(i);
  }
  return { volatile, calls, labeledBlank: blanks === 1 ? labeledBlank : undefined };
}

function pageProjection(select: ResolvedSelect, deferred?: DeferredProjection): PageProjection {
  const visible = select.outputs.map(output => output.source);
  const names = visible.filter(name => name !== deferred?.variable);
  const projection = select.entry.wildcard ? names.join(' ') + ' ' : '';
  const hidden = deferred?.hidden ?? [];
  return { visible, keys: names.concat(hidden), deferred,
    matchProjection: (hidden.length ? hidden.join(' ') + ' ' : '') + projection };
}

/** When the parent is replayed its child pages are evaluated again.
 * Keep the caller's ordering first, then break ties on the projected terms,
 * independently of scan order and the hidden source graph. */
function replayOrder(entry: SolutionSelect, names: string[]): string {
  const keys = names.map(name => `ASC(${name}) ASC(STR(${name})) ASC(LANG(${name})) ASC(STR(DATATYPE(${name})))`);
  return ` ${entry.orderTokenIndex !== undefined ? '' : 'ORDER BY '}${keys.join(' ')} `;
}

type OriginSort = { kind: 'visible' } | {
  kind: 'hidden'; start: number; from: number; to: number; descending: boolean;
  inputs: string[]; checks: SourceSpan[]; aliases: (SourceSpan & { variable: string })[];
};

// Capture whole EXISTS operands, including NOT, without inspecting text
// inside literals or nested graph patterns.
function existenceChecks(scope: PreparedSparqlQuery, from: number, to: number): SourceSpan[] {
  const { tokens } = scope.prepared;
  const checks: SourceSpan[] = [];
  for (let i = from; i < to; i++) {
    if (!isSparqlKeyword(tokens, i, 'EXISTS') || tokens[i + 1]?.raw !== '{') continue;
    const end = scope.structure.braces.matchingTokenIndexes[i + 1];
    if (end == null || end >= to) throw new ScopedQueryViolationError('invalid projected EXISTS group');
    const first = isSparqlKeyword(tokens, i - 1, 'NOT') ? i - 1 : i;
    checks.push({ start: tokens[first]!.start, end: tokens[end]!.end });
    i = end;
  }
  return checks;
}

function originSort(scope: PreparedSparqlQuery, select: ResolvedSelect): OriginSort | { kind: 'compound' } {
  const visible = new Set(select.outputs.map(output => output.logicalName));
  const { orderTokenIndex, sliceTokenIndex, valuesTokenIndex, endTokenIndex } = select.entry;
  const graphChecks = orderTokenIndex === undefined ? [] :
    existenceChecks(scope, orderTokenIndex, sliceTokenIndex ?? valuesTokenIndex ?? endTokenIndex);
  let hidden: OriginSort | undefined;
  for (const { variables, expression } of orderExpressions(scope, select.entry)) {
    const hiddenNames = variables.filter(name => !visible.has(name));
    // EXISTS depends on the candidate graph even with only constants
    // or projected variables. It cannot be reevaluated after grouping.
    const checks = expression
      ? graphChecks.filter(check => check.start >= expression.from && check.end <= expression.to) : [];
    if (!hiddenNames.length && !checks.length) continue;
    if (hidden || !expression) return { kind: 'compound' };
    // Mixed expressions can depend on projection aliases. Carry the other
    // inputs through the projection before evaluating that sort key.
    const outside = checks.length ? scope.prepared.tokens.filter(t =>
      t.start >= expression.from && t.end <= expression.to && !checks.some(c => t.start >= c.start && t.end <= c.end))
      .flatMap(t => t.kind === 'variable' ? [t.logicalValue.slice(1)] : []) : variables;
    const inputs = outside.some(name => visible.has(name))
      ? [...new Set(outside.filter(name => !visible.has(name)))].map(name => '?' + name) : [];
    const aliases: (SourceSpan & { variable: string })[] = [];
    if (checks.length && select.where) {
      const assignments = [];
      for (let i = select.entry.projectionTokenIndex; i < select.where.openingTokenIndex; i++) {
        const assignment = projectedAssignment(scope, select, i);
        if (!assignment || assignment.bind) continue;
        assignments.push({ assignment, opening: i });
        i = assignment.closing;
      }
      // Resolve dependencies backwards, then emit BINDs in SELECT order.
      // Without this, a moved alias can read an earlier, still unbound alias.
      const needed: SourceSpan[] = [...checks];
      for (const { assignment, opening } of assignments.reverse()) {
        if (!assignment.references.some(ref => needed.some(c => ref.start >= c.start && ref.end <= c.end))) continue;
        if (existenceChecks(scope, opening, assignment.closing).length) return { kind: 'compound' };
        needed.push(assignment.span);
        aliases.push({ ...assignment.span, variable: '?' + assignment.name });
      }
      aliases.reverse();
    }
    hidden = { kind: 'hidden', ...expression, inputs, checks, aliases };
  }
  return hidden ?? { kind: 'visible' };
}

/** ORDER precedes DISTINCT. The first hidden value in the requested
 * direction determines the position of each projected group. */
function renderOriginSort(
  source: string, order: SourceSpan, hidden: OriginSort, allocate: VariableAllocator,
  expression: (span: SourceSpan, checks: SourceSpan[]) => string,
) {
  const { start, end } = order;
  if (hidden.kind === 'visible') return { bindings: '', aggregates: '', order: source.slice(start, end) };
  const { from, to, descending } = hidden;
  const value = allocate('__dkgSortValue');
  const key = allocate('__dkgOrder');
  const bindings = `(${expression({ start: from, end: to }, hidden.checks)} AS ${value})`;
  if (descending) return {
    bindings, aggregates: `(MAX(${value}) AS ${key})`,
    order: source.slice(start, from) + key + source.slice(to, end),
  };
  // ASC puts unbound values first. MIN can drop them, so use a separate
  // rank and tie all groups with a missing value on this sort component.
  const rank = allocate('__dkgBoundOrder');
  const missing = `COUNT(${value}) < COUNT(*)`;
  return {
    bindings,
    aggregates: `(IF(${missing}, 0, 1) AS ${rank}) (IF(${missing}, 0, MIN(${value})) AS ${key})`,
    order: source.slice(start, hidden.start) + ` ASC(${rank}) ` + source.slice(hidden.start, from) + key + source.slice(to, end),
  };
}

/** Keep the active graph in sibling joins, hidden from the final projection. */
export function localSubqueryPattern(scope: PreparedSparqlQuery, graph: string, allocate: VariableAllocator, access: GraphAccess): string | undefined {
  const plan = planLocalSubqueries(scope);
  return plan && renderLocalSubqueries(plan, scope, graph, allocate, access);
}

function planLocalSubqueries(scope: PreparedSparqlQuery): ScopePlan | undefined {
  if (!scope.where || hasAggregation(scope)) return;
  const { source, prepared: { tokens } } = scope;
  const { openEnd, close, openingTokenIndex, closingTokenIndex } = scope.where;
  const { modified, nested: top } = scope.solutionPlan;
  if (!modified || !top.length) return;
  // Hide the graph at a page boundary only when the page fills the whole
  // outer group. Ordinary triple patterns on either side also need its key.
  function operand(entry: SolutionSelect) {
    let open = entry.selectTokenIndex - 1, close = entry.endTokenIndex;
    while (open > openingTokenIndex && scope.structure.braces.matchingTokenIndexes[open - 1] === close + 1) {
      open--;
      close++;
    }
    return { open, close };
  }
  if (top.length === 1 && top[0]!.sliceTokenIndex !== undefined && !top[0]!.children.length) {
    const span = operand(top[0]!);
    if (span.open === openingTokenIndex && span.close === closingTokenIndex) return;
  }

  // A MINUS may contain multiple subqueries and ordinary patterns. Guard
  // the entire right group, using its public domain before graph injection.
  function planGroup(nodes: ResolvedSelect[], open: number, close: number, willReplay: boolean): Operand[] {
    if (!nodes.length) return [];
    const nested = new Map(nodes.map(node => [node.entry.selectTokenIndex, node]));
    const operands: Operand[] = [];
    for (let i = open + 1; i < close; i++) {
      const child = nested.get(i);
      if (child) {
        const end = child.entry.endTokenIndex;
        operands.push({ kind: 'join', start: tokens[i]!.start, end: tokens[end]!.start, plan: planSelect(child, willReplay) });
        i = end;
        continue;
      }
      if (!isSparqlKeyword(tokens, i, 'MINUS') || tokens[i + 1]?.raw !== '{') continue;
      const last = scope.structure.braces.matchingTokenIndexes[i + 1];
      if (last == null || last >= close) throw new ScopedQueryViolationError('invalid MINUS operand');
      const inside = nodes.filter(({ entry }) => entry.selectTokenIndex > i && entry.selectTokenIndex < last);
      if (inside.length) {
        const { names } = groupBindingVariables(scope, i + 1, last, inside);
        const span = { start: tokens[i]!.start, end: tokens[last]!.end };
        if (names.size) {
          const body = { start: tokens[i + 1]!.end, end: tokens[last]!.start,
            children: planGroup(inside, i + 1, last, willReplay) };
          operands.push({ ...span, kind: 'minus', domain: [...names.values()].map(output => output.source), body });
        } else {
          // Removing the empty-domain group must consume its separator too.
          const separator = tokens[last + 1];
          operands.push({ ...span, end: separator?.raw === '.' ? separator.end : span.end, kind: 'omit' });
        }
      }
      i = last;
    }
    return operands;
  }

  function isVolatile(child: Operand): boolean {
    if (child.kind === 'minus') return child.body.children.some(isVolatile);
    return child.kind === 'join' && child.plan.volatile;
  }

  function strategyFor(select: ResolvedSelect, replay: boolean, local: ReturnType<typeof localCalls>) {
    const { entry, where } = select;
    const sliced = entry.sliceTokenIndex !== undefined;
    const deferred = where && sliced && local.calls.length === 1 ? deferredOutput(scope, select, local.calls[0]!) : undefined;
    if (replay && local.volatile && !deferred) throw new ScopedQueryViolationError('cannot replay a volatile expression in a nested solution page');
    if (!where) return { kind: 'literal' } as const;
    if (!sliced) return { kind: 'direct', where } as const;
    if (!replay && !select.children.length && select.outputs.length && !deferred) {
      const sort = originSort(scope, select);
      if (sort.kind !== 'compound') return { kind: 'once', sort, where } as const;
      if (local.volatile) throw new ScopedQueryViolationError('unsupported compound hidden ordering on a volatile nested page');
    }
    if (local.volatile && !deferred) throw new ScopedQueryViolationError('cannot replay a volatile expression in a nested solution page');
    return { kind: 'page', where, deferred } as const;
  }

  function planSelect(select: ResolvedSelect, willReplay: boolean): SelectPlan {
    const { entry } = select;
    const from = tokens[entry.selectTokenIndex]!.start, to = tokens[entry.endTokenIndex]!.start;
    const local = localCalls(scope, select);
    const strategy = strategyFor(select, willReplay, local);
    if (strategy.kind === 'literal') return { kind: 'literal', source: source.slice(from, to), volatile: local.volatile };
    const { where } = strategy;
    const first = tokens[entry.projectionTokenIndex]!;
    const opening = tokens[where.openingTokenIndex]!, closing = tokens[where.closingTokenIndex]!;
    const trailing = entry.valuesTokenIndex === undefined ? to : tokens[entry.valuesTokenIndex]!.start;
    const slice = entry.sliceTokenIndex === undefined ? trailing : tokens[entry.sliceTokenIndex]!.start;
    const names = select.outputs.map(output => output.source);
    const projection = entry.wildcard ? names.join(' ') + ' ' : '';
    const order = { start: closing.end, end: slice };
    const bodySpan = { start: opening.end, end: closing.start };
    const layout: SelectLayout = {
      head: { start: from, end: first.start },
      prefix: { start: entry.wildcard ? first.end : first.start, end: opening.end },
      closing: { start: closing.start, end: closing.end },
      order,
      slice: { start: slice, end: trailing },
      trailing: { start: trailing, end: to },
    };
    if (strategy.kind === 'once') {
      return { ...layout, kind: 'once', body: bodySpan, volatile: local.volatile,
        sort: strategy.sort, names, projection, labeledBlank: local.labeledBlank,
        tieBreak: local.volatile || entry.orderTokenIndex === undefined ? '' : replayOrder(entry, names),
        checks: existenceChecks(scope, entry.projectionTokenIndex, where.openingTokenIndex) };
    }
    const children = planGroup(select.children, where.openingTokenIndex, where.closingTokenIndex, willReplay || strategy.kind === 'page');
    const body = { ...bodySpan, children };
    const descendant = children.some(isVolatile);
    const volatile = local.volatile || descendant;
    if (strategy.kind === 'direct') return { ...layout, body, kind: 'direct', projection, volatile };
    if (descendant) throw new ScopedQueryViolationError('cannot replay a volatile expression in a nested solution page');
    const page = pageProjection(select, strategy.deferred);
    const tieBreak = (willReplay || entry.orderTokenIndex !== undefined) && page.keys.length ? replayOrder(entry, page.keys) : '';
    return { ...layout, body, kind: 'page', volatile, page, tieBreak };
  }

  const children = planGroup(top.map(entry => resolveSelectProjection(scope, entry)), openingTokenIndex, closingTokenIndex, false);
  return { start: openEnd, end: close, children };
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
    if (operand.kind === 'omit') return '';
    if (operand.kind === 'join') return renderSelect(operand.plan, copy);
    const { body, domain: minus } = operand;
    reserve(minus.length, 'MINUS alternatives');
    // Graph identity alone cannot make two disjoint domains overlap.
    // Each emitted copy needs private marks, even inside a parent replay.
    const domain = minus.map(name => ({ name, flag: allocate('__dkgShared') }));
    const mark = domain.map(({ name, flag }) => `BIND(BOUND(${name}) AS ${flag})`).join(' ');
    const choices = domain.map(({ flag }) => `{ VALUES ${flag} { true } }`).join(' UNION ');
    const overlap = domain.map(({ name, flag }) => `(BOUND(${flag}) && BOUND(${name}))`).join(' || ');
    const right = render(body.start, body.end, body.children, copy);
    // Keep computed bindings local to the right operand before testing
    // domain overlap. A backend may otherwise lift a BIND out of MINUS.
    const scoped = `SELECT ${graph} ${minus.join(' ')} WHERE { ${right} }`;
    return ` ${mark} MINUS { { ${scoped} } { ${choices} } FILTER(${overlap}) } `;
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
    const trailing = part(plan.trailing);
    const slice = part(plan.slice);
    if (plan.kind === 'once') {
      reserve(1, 'solution pages');
      return renderOnce(plan, part);
    }
    const matchBody = (mode: Copy, deferred?: DeferredProjection) =>
      render(plan.prefix.start, plan.closing.end, plan.body.children, mode, deferred);
    if (plan.kind === 'direct') {
      return `${head}${graph} ${plan.projection}${matchBody(copy)}${part(plan.order)}${slice}${trailing}`;
    }
    reserve(1, 'solution pages');
    return renderReplay(plan, copy, part, matchBody);
  }

  type Part = (span: SourceSpan) => string;
  function renderOnce(plan: SelectLayout & Once, part: Part) {
    const head = part(plan.head), trailing = part(plan.trailing), slice = part(plan.slice);
    const { projection, sort, names } = plan;
    // Evaluate volatile filters once. Page the projected bindings with
    // their contributing graph IRIs and expand only the winning groups.
    // SPARQL IRIs cannot contain literal spaces.
    const origins = allocate('__dkgOrigins');
    const outputs = names.join(' ');
    const origin = allocate('__dkgOrigin');
    // Some stores intern BNODE(label) across all input solutions.
    // Preserve argument errors and allocate once per occurrence. Multiple
    // calls may share a label within a solution and must stay together.
    const original = (span: SourceSpan) => {
      const call = plan.labeledBlank;
      if (!call || call.start < span.start || call.end > span.end) return part(span);
      return source.slice(span.start, call.start) + `IF(isBlank(${part(call)}), BNODE(STRUUID()), (1 / 0))`
        + source.slice(call.end, span.end);
    };
    // Blazegraph can leave an EXISTS in a SELECT expression unbound.
    // Compute its truth with a correlated left join inside the same
    // active graph. The optional marker yields at most one row.
    let predicates = '';
    const inputs = sort.kind === 'hidden' ? [...sort.inputs] : [];
    const checked = (span: SourceSpan, checks: SourceSpan[], carry = false) => {
      let cursor = span.start, result = '';
      for (const check of checks) {
        const marker = allocate('__dkgExists');
        if (carry) inputs.push(marker);
        result += original({ start: cursor, end: check.start }) + `(BOUND(${marker}))`;
        predicates += ` OPTIONAL { BIND(true AS ${marker}) FILTER ${original(check)} }`;
        cursor = check.end;
      }
      return result + original({ start: cursor, end: span.end });
    };
    // ORDER BY can correlate through a projection alias. Compute it once
    // before its graph-local check and project the resulting variable.
    let prefix = '', position = plan.prefix.start;
    let beforeChecks = '';
    if (sort.kind === 'hidden') for (const alias of sort.aliases) {
      prefix += checked({ start: position, end: alias.start }, plan.checks.filter(c => c.start >= position && c.end <= alias.start));
      prefix += ` ${alias.variable} `;
      beforeChecks += ` BIND${original(alias)} `;
      position = alias.end;
    }
    prefix += checked({ start: position, end: plan.prefix.end }, plan.checks.filter(c => c.start >= position));
    const { bindings, aggregates, order } = renderOriginSort(source, plan.order, sort, allocate,
      (span, checks) => checked(span, checks, inputs.length > 0));
    // A trailing VALUES joins the completed WHERE mappings before projection.
    // Keep it outside the original group so it cannot influence its filters.
    const joinValues = predicates.length > 0 && plan.trailing.start < plan.trailing.end;
    const body = joinValues ? `{ ${original(plan.body)} } ${trailing}
` : original(plan.body);
    const after = joinValues ? '' : trailing;
    const matches = prefix + ' ' + access.origins(body + beforeChecks + predicates, origin) + ' ' + part(plan.closing);
    const ranked = inputs.length
      ? `SELECT ${origin} ${outputs} ${bindings} WHERE {
          { ${head}${origin} ${inputs.join(' ')} ${projection}${matches} ${after}\n}
        }`
      : `${head}${origin} ${bindings} ${projection}${matches} ${after}`;
    return `{ SELECT ${graph} ${outputs} WHERE {
      { SELECT ${outputs} ${aggregates} (GROUP_CONCAT(DISTINCT STR(${origin}); SEPARATOR=" ") AS ${origins}) WHERE {
        { ${ranked}\n}
      } GROUP BY ${outputs} ${order}${plan.tieBreak}${slice}\n}
      ${access.expand(graph)}
      FILTER(CONTAINS(CONCAT(" ", ${origins}, " "), CONCAT(" ", STR(${graph}), " ")))
    } }`;
  }

  function renderReplay(plan: SelectLayout & Page, copy: Copy, part: Part,
    matchBody: (mode: Copy, deferred?: DeferredProjection) => string) {
    const head = part(plan.head), trailing = part(plan.trailing), slice = part(plan.slice);
    const { keys: names, visible, matchProjection, deferred } = plan.page;
    const body = matchBody(copy, deferred) + part(plan.order) + plan.tieBreak + slice + trailing;
    // The distinct page owns its slice. Restore the graph of each selected
    // binding by matching the same terms AND the same boundness. Otherwise
    // an unbound winner would also match a losing bound row.
    // A fixed pattern pages one empty mapping. The constant gives
    // it an internal key without making the graph part of the slice.
    const unit = names.length ? '' : `(1 AS ${allocate('__dkgUnit')}) `;
    const flags = names.map(name => `(BOUND(${name}) AS ${allocate('__dkgBound')})`).join(' ');
    const outputs = names.join(' ');
    const page = `${head}${unit}${matchProjection}${body}\n`;
    const winner = names.length ? `SELECT ${outputs} ${deferred?.expression ?? ''} ${flags} WHERE { { ${page} } }` : page;
    const matches = matchBody('match', deferred);
    const replay = `${head}${graph} ${matchProjection}${matches} ${trailing}\n`;
    const replayText = names.length ? `SELECT ${graph} ${outputs} ${flags} WHERE { { ${replay} } }` : replay;
    const joined = `{ ${winner} } { ${replayText} }`;
    if (!names.length) return `SELECT ${graph} ${deferred?.expression ?? ''} WHERE { ${joined} }`;
    if (!deferred?.hidden.length) return joined;
    return `SELECT ${graph} ${visible.join(' ')} WHERE { ${joined} }`;
  }
  return render(root.start, root.end, root.children, 'original');
}
