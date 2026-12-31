import { hasOnlyPureFilters } from './sparql-filter-purity.js';
import type { PreparedSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import type { GraphAccess } from './sparql-graph-access.js';
import type { VariableAllocator } from './sparql-rewrite-names.js';
import { analyzeDedupPattern } from './sparql-dedup-pattern.js';
import { renderDedupPattern } from './sparql-dedup-pattern-source.js';

/** Own graph choice and FILTER placement inside the shared projection boundary. */
export function buildDeduplicatedGraphPattern(
  scope: PreparedSparqlQuery, access: GraphAccess, allocate: VariableAllocator,
) {
  const plan = analyzeDedupPattern(scope);
  if (!plan) return null;
  const { uniqueMappings, filters } = plan;
  // Deduplicate only mappings known to be unique within one graph. ASK uses
  // the same row semantics, including its modifiers and volatile FILTERs.
  const distinct = uniqueMappings;
  // Oxigraph avoids its broad-FILTER join slowdown after DISTINCT. Blazegraph
  // can discard selective matches before DISTINCT when every filter is pure.
  // A mixed/unknown/volatile group keeps the existing retained-row evaluation.
  const movedFilters = distinct && access.pureFilterPlacement === 'before-dedup'
    && hasOnlyPureFilters(scope, filters) ? [] : filters;
  // Every retained row evaluates each moved FILTER once. Hidden blank-node
  // variables stay private across graph selection and replay.
  const callerVariables = scope.whereVariables.map(variable => variable.source);
  // A mapping is read from one graph. The caller's variables are the mapping; blank nodes, like paths, then
  // repeat as often as the chosen graph holds them. Without caller variables the blank nodes are the mapping:
  // a mirrored match is read once, and distinct blank matches each. A collection's list nodes have no private
  // variable, and a path group is not told apart from a collection here: without caller variables, a pattern
  // that holds either keeps one branch per graph.
  if (!callerVariables.length && holdsParenthesis(scope, filters)) return null;
  const { pattern: inner, blankVariables } = renderDedupPattern(scope, movedFilters, allocate, callerVariables.length === 0);
  // A pattern without caller variables projects one private variable, so its rows are read through this route too
  // and keep their multiplicity. Blazegraph counts no row that binds no variable, so the variable is bound, except
  // where the query projects every variable (`*`): there the rows themselves are the answer, and stay empty.
  const emptyProjection = callerVariables.length ? undefined : allocate('__dkgNoVariable');
  const bindEmpty = emptyProjection && !projectsEveryVariable(scope) ? ` BIND(true AS ${emptyProjection})` : '';
  const variables = callerVariables.length ? callerVariables.join(' ') : emptyProjection!;
  const keys = (callerVariables.length ? callerVariables : blankVariables).join(' ');
  const filterVariables = movedFilters.map((_filter, index) => allocate(`__dkgDedupFilter${index}`));
  // BIND evaluates on every retained row on the right of the rejoin. A raw
  // FILTER can be pushed onto the grouped left side by either engine, sampling
  // once for all identical mappings. Filtering these booleans after OPTIONAL
  // also discards its unmatched fallback row and expression errors.
  const filterBindings = movedFilters.map(({ expressionStart, end }, index) =>
    `BIND(${scope.source.slice(expressionStart, end)} AS ${filterVariables[index]})`,
  ).join(' ');
  const bindings = { pattern: filterBindings, projectedVariables: filterVariables };
  const graph = allocate('__dkgDedupGraph');
  const matchGraph = distinct ? graph : allocate('__dkgDedupMatchGraph');
  const candidate = access.candidate(inner, matchGraph);
  if (distinct) {
    if (!movedFilters.length) return { pattern: `${candidate}${bindEmpty}`, distinct, emptyProjection };
    const trailing = filterVariables.map(variable => `FILTER(${variable})`).join(' ');
    return { pattern: `{ SELECT DISTINCT ${variables} WHERE { ${candidate}${bindEmpty} } } ${filterBindings} ${trailing}`, emptyProjection };
  }
  // Choose one graph deterministically and replay its hidden-path multiplicity.
  // The access implementation owns the barriers required by its backend plan.
  const replay = access.replay(inner, graph, keys, bindings);
  const trailing = filterVariables.map(variable => `FILTER(${variable})`).join(' ');
  // Without keys all matches form one group, and no match still leaves its row with an unbound graph, which
  // the replay must never read: that row is dropped before the replay joins.
  const chosen = keys
    ? `{ SELECT ${keys} (MIN(${matchGraph}) AS ${graph}) WHERE { ${candidate} } GROUP BY ${keys} }`
    : `{ { SELECT (MIN(${matchGraph}) AS ${graph}) WHERE { ${candidate} } } FILTER(BOUND(${graph})) }`;
  return { pattern: `${chosen} ${replay} ${trailing}${bindEmpty}`, emptyProjection };
}

/** Whether the pattern holds a parenthesis outside its FILTERs: a collection or a path group. */
function holdsParenthesis(scope: PreparedSparqlQuery, filters: readonly { readonly start: number; readonly end: number }[]): boolean {
  const { tokens } = scope.prepared;
  for (let index = scope.where!.openingTokenIndex + 1; index < scope.where!.closingTokenIndex; index++) {
    const token = tokens[index];
    if (token.kind !== 'symbol' || token.logicalValue !== '(') continue;
    if (!filters.some(range => token.start >= range.start && token.start < range.end)) return true;
  }
  return false;
}

/** Whether the query projects every in-scope variable: `SELECT *` or `DESCRIBE *`, not the `*` of `COUNT(*)`. */
export function projectsEveryVariable(scope: PreparedSparqlQuery): boolean {
  if ((scope.operation !== 'SELECT' && scope.operation !== 'DESCRIBE') || !scope.where) return false;
  const { tokens } = scope.prepared;
  let depth = 0;
  for (let index = scope.prepared.prologue.endTokenIndex + 1; index < scope.where.openingTokenIndex; index++) {
    const token = tokens[index];
    if (token.kind !== 'symbol') continue;
    if (token.logicalValue === '(') depth += 1;
    else if (token.logicalValue === ')') depth -= 1;
    else if (token.logicalValue === '*' && depth === 0) return true;
  }
  return false;
}

