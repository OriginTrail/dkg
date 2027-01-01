import { readFilterExpressionEnd } from './sparql-expression-readers.js';
import { assertSafeIri } from '@origintrail-official/dkg-core';
import {
  isSparqlKeyword,
  type PreparedSparqlQuery,
  type SparqlLexicalToken,
} from '@origintrail-official/dkg-rdf-utils/sparql';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { afterValuesTable, holdsSubquery } from './sparql-graph-block.js';
import { createVariableAllocator } from './sparql-rewrite-names.js';
import { createGraphAccess } from './sparql-graph-access.js';
import type { GraphAccessMode } from './sparql-graph-access.js';
import { hasOuterDefaultGraphPattern, hasTopLevelDefaultGraphPattern } from './sparql-default-graph-pattern.js';
import {
  bindCallerGraphsBeforeRead,
  emptyCallerGraphOperands,
  isolateCallerGraphAssignments,
  callerGraphBranchesFit,
  hasCallerGraphAssignments,
  hasCallerGraphAssignmentsInside,
  hasCallerGraphExpressionAssignments,
} from './sparql-caller-graph-read.js';
import { transitionGraphScope } from './sparql-query-transition.js';
import { isReadGraphPartitionGraph } from '@origintrail-official/dkg-storage';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { sparqlRewriteReady, sparqlRewriteUnsupported, type SparqlRewriteResult } from './sparql-rewrite-result.js';

/** The distinct graphs actually placed by a successful dataset rewrite. */
export interface GraphDatasetRewriteReady {
  readonly kind: 'ready';
  readonly value: PreparedSparqlQuery;
  readonly routedGraphs: readonly string[];
}
export type GraphDatasetRewriteResult<Reason extends string> = GraphDatasetRewriteReady
  | { readonly kind: 'unsupported'; readonly reason: Reason };

export function graphDatasetRewriteReady(value: PreparedSparqlQuery, graphs: readonly string[]): GraphDatasetRewriteReady {
  return { kind: 'ready', value, routedGraphs: [...new Set(graphs)] };
}

/** Complete policy for graph access, dataset scope, and ordered transformations. */
type OptionalRange = readonly [number, number];

export interface GraphDatasetPlan {
  readonly optionalRanges?: readonly OptionalRange[];
  readonly graphAccess: GraphAccessMode;
  /**
   * Every scoped read carries its dataset: FROM sets the default graph and FROM
   * NAMED the named graphs to the read's graphs.
   */
  readonly datasetClauses: readonly ('FROM' | 'FROM NAMED')[];
  readonly preservePattern: boolean;
  readonly bindCallerGraphs: boolean;
  readonly wrapDescriptionPattern: boolean;
}

function isSymbol(token: SparqlLexicalToken | undefined, value: string): boolean {
  return token?.kind === 'symbol' && token.logicalValue === value;
}

export function hasNestedSelect(scope: PreparedSparqlQuery): boolean {
  const { tokens, prologue } = scope.prepared;
  return tokens.some((_token, index) => index > prologue.endTokenIndex && isSparqlKeyword(tokens, index, 'SELECT'));
}

/** A `+`, `*` or `?` token right after something a property path can repeat. */
export function isRepeatedPathOperator(tokens: readonly SparqlLexicalToken[], index: number): boolean {
  const token = tokens[index];
  if (!isSymbol(token, '+') && !isSymbol(token, '*') && !isSymbol(token, '?')) return false;
  const before = tokens[index - 1];
  return before?.kind === 'iri' || before?.kind === 'prefixed-name' || isSymbol(before, ')')
    || (before?.kind === 'word' && before.logicalValue === 'a' && isSparqlKeyword(tokens, index - 1, 'A'));
}

/**
 * True when a `+`, `*` or `?` follows something a path can repeat. Arithmetic after
 * a function call also matches, which only costs that query the dataset route.
 */
export function hasRepeatedPath(scope: PreparedSparqlQuery): boolean {
  const { tokens } = scope.prepared;
  return tokens.some((_token, index) => isRepeatedPathOperator(tokens, index));
}

/** Whether the token repeats a path, and is not arithmetic after a function call or a count: `COUNT(*) * 2`, `(?a) * 2`. */
function repeatsPath(scope: PreparedSparqlQuery, index: number): boolean {
  const { tokens } = scope.prepared;
  if (!isRepeatedPathOperator(tokens, index)) return false;
  if (!isSymbol(tokens[index - 1], ')')) return true;
  const opening = scope.structure.parentheses.matchingTokenIndexes[index - 1] ?? -1;
  // A word before the parentheses is a function, unless a literal ends there: `"x"@en (<a>/<b>)+ ?o`, `true (<a>/<b>)+ ?o`.
  const before = tokens[opening - 1];
  if (opening < 0 || (before?.kind === 'word' && !isSymbol(tokens[opening - 2], '@') && !['TRUE', 'FALSE'].includes(before.upper))) return false;
  const path = tokens.slice(opening + 1, index - 1);
  const isStep = (part: SparqlLexicalToken) => part.kind === 'iri' || part.kind === 'prefixed-name'
    || (part.kind === 'word' && part.logicalValue === 'a');
  return path.some(isStep) && path.every(part => isStep(part)
    || (part.kind === 'symbol' && ['/', '|', '^', '!', '(', ')', '*', '+', '?'].includes(part.logicalValue)));
}

/** As `hasRepeatedPath`, without the arithmetic: for a choice that can change an answer, not only its route. */
export function hasRepeatedPathStep(scope: PreparedSparqlQuery): boolean {
  return scope.prepared.tokens.some((_token, index) => repeatsPath(scope, index));
}

/** True when the query holds a UNION at any depth. */
export function hasUnion(scope: PreparedSparqlQuery): boolean {
  const { tokens, prologue } = scope.prepared;
  return tokens.some((_token, index) => index > prologue.endTokenIndex && isSparqlKeyword(tokens, index, 'UNION'));
}

/**
 * True when the query holds, at any depth, a UNION or a path that Blazegraph reads as
 * one: with alternatives (`a|b`), or with a step that may be left out (`a?`, `a*`).
 */
export function hasAlternatives(scope: PreparedSparqlQuery): boolean {
  const { tokens, prologue } = scope.prepared;
  return hasUnion(scope) || tokens.some((token, index) => index > prologue.endTokenIndex && (
    (!isSymbol(token, '+') && repeatsPath(scope, index))
    // `||` is the logical operator of an expression.
    || (isSymbol(token, '|') && !isSymbol(tokens[index - 1], '|') && !isSymbol(tokens[index + 1], '|'))));
}

/** Atomic paths retain their GRAPH binding; compound paths need constant targets. */
function needsConstantCallerGraphs(scope: PreparedSparqlQuery): boolean {
  return hasNestedSelect(scope) || hasCallerGraphAssignments(scope) || hasRepeatedCompoundPath(scope);
}

/** True when a `+`, `*` or `?` repeats a path in parentheses or a negation, not a single step. */
export function hasRepeatedCompoundPath(scope: PreparedSparqlQuery): boolean {
  const { tokens } = scope.prepared;
  return tokens.some((_token, index) => repeatsPath(scope, index) && (isSymbol(tokens[index - 1], ')')
    // `!<a>*` and `!^<a>*`.
    || isSymbol(tokens[index - (isSymbol(tokens[index - 2], '^') ? 3 : 2)], '!')));
}

/**
 * Whether a read must bind its caller's GRAPH variables to constant graph targets before
 * evaluation (`bindCallerGraphsBeforeRead`). On Oxigraph: a GRAPH ?var block that assigns ?var
 * a constant at any depth. On another store, outside DESCRIBE: a repeated compound path, a
 * nested SELECT or a caller assignment of the graph variable.
 */
export function needsCallerGraphBinding(scope: PreparedSparqlQuery, engine: SparqlEngineFamily | null): boolean {
  if (scope.graphVariables.length === 0) return false;
  if (engine === 'oxigraph') return hasCallerGraphAssignmentsInside(scope);
  return scope.operation !== 'DESCRIBE' && hasRepeatedPath(scope) && needsConstantCallerGraphs(scope);
}

/** Expression assignments retain the graph list used by their binding workaround.
 * Tripleless GRAPH blocks keep the backend's native rows and unbound variables.
 */
export function readsNeedGraphList(scope: PreparedSparqlQuery): boolean {
  return scope.hasGraphClause && hasCallerGraphExpressionAssignments(scope);
}

// A graph iterator multiplies solutions that did not require a graph in the
// first place. Use the scoped FROM dataset for these outer groups instead.
function singleEvaluation(scope: PreparedSparqlQuery): OptionalRange[] | null {
  const ranges: OptionalRange[] = [];
  const { where, prepared: { tokens } } = scope;
  if (!where || scope.hasGraphClause || scope.operation !== 'SELECT') return null;
  let i = where.openingTokenIndex + 1;
  while (i < where.closingTokenIndex) {
    if (isSymbol(tokens[i], '.')) { i++; continue; }
    if (isSparqlKeyword(tokens, i, 'VALUES')) {
      i = afterValuesTable(tokens, i + 1, scope.structure.parentheses.matchingTokenIndexes, scope.structure.braces.matchingTokenIndexes);
      if (i < 0) return null;
      continue;
    }
    if (!isSparqlKeyword(tokens, i, 'OPTIONAL')) return null;
    i++;
    if (!isSymbol(tokens[i], '{')) return null;
    const end = scope.structure.braces.matchingTokenIndexes[i] ?? -1;
    if (end <= i) return null;
    ranges.push([i, end]);
    i = end + 1;
  }
  return ranges;
}

// Evaluate each OPTIONAL's right side per admitted graph. Wrapping the
// entire query duplicates an unmatched left row. Using the merged default
// graph inside it would join triples belonging to different assets.
function localOptionals(scope: PreparedSparqlQuery, graphs: readonly string[], ranges: readonly OptionalRange[], distinct: boolean): PreparedSparqlQuery {
  const { tokens } = scope.prepared;
  const allocate = createVariableAllocator(scope);
  const access = createGraphAccess('values', [...new Set(graphs)], allocate, 'blazegraph');
  let result = '', cursor = 0;
  for (const [open, close] of ranges) {
    const filters: string[] = [];
    const filterVars = new Set<string>();
    const variables = new Set<string>();
    let start = tokens[open]!.end, body = '', depth = 0;
    for (let i = open + 1; i < close; i++) {
      const token = tokens[i]!;
      if (isSparqlKeyword(tokens, i, 'SELECT')) {
        throw new ScopedQueryViolationError('Blazegraph cannot scope a SELECT inside this OPTIONAL. Move SELECT outside OPTIONAL.');
      }
      if (isSymbol(token, '{')) depth++;
      if (isSymbol(token, '}')) depth--;
      // Separate the left join condition from the graph-local triples.
      if (!depth && isSparqlKeyword(tokens, i, 'FILTER')) {
        const end = readFilterExpressionEnd(scope, i);
        if (end <= i || end >= close || tokens.slice(i, end).some(t => isSymbol(t, '{'))) {
          throw new ScopedQueryViolationError('Blazegraph cannot scope a graph expression in an OPTIONAL filter.');
        }
        body += scope.source.slice(start, token.start) + ' ';
        filters.push(scope.source.slice(token.start, tokens[end]!.end));
        for (const term of tokens.slice(i, end)) {
          if (term.kind === 'variable') filterVars.add('?' + term.logicalValue.slice(1));
        }
        if (isSymbol(tokens[end + 1], '.')) i = end + 1;
        else i = end;
        start = tokens[i]!.end;
        continue;
      }
      if (token.kind === 'variable') variables.add('?' + token.logicalValue.slice(1));
    }
    const end = tokens[close]!.start;
    body += scope.source.slice(start, end);
    let bindings = '';
    const local = new Set(variables);
    const where = scope.where!;
    const left = tokens.slice(where.openingTokenIndex + 1, open - 1);
    const keys = new Set(left.filter(t => t.kind === 'variable').map(t => '?' + t.logicalValue.slice(1)));
    // Mention in a nested OPTIONAL does not guarantee binding on the right.
    const outer = [...filterVars].filter(v => keys.has(v) || !variables.has(v));
    if (outer.length) {
      // Blazegraph evaluates filters on the right before joining the left.
      // Carry distinct keys into that evaluation, preserving left duplicates
      // only at the outer join. Never guess at unbound or optional keys.
      if (left.some((_t, i) => isSparqlKeyword(left, i, 'OPTIONAL') || isSparqlKeyword(left, i, 'UNDEF'))
        || outer.some(v => !keys.has(v))) {
        throw new ScopedQueryViolationError('Use fully bound VALUES before a correlated OPTIONAL filter on Blazegraph.');
      }
      const values = scope.source.slice(where.openEnd, tokens[open - 1]!.start);
      bindings = `{ SELECT DISTINCT ${outer.join(' ')} WHERE { ${values} } }`;
      outer.forEach(v => variables.add(v));
    }
    if (!variables.size) continue;
    const read = access.candidate(body, allocate('__dkgOptionalGraph'));
    // Keep a nested optional independent of outer key bindings until its own left join completes.
    const scopedRead = outer.some(v => local.has(v))
      ? `{ SELECT ${[...local].join(' ')} WHERE { ${read} } }` : read;
    result += scope.source.slice(cursor, tokens[open]!.end)
      + ` SELECT ${distinct ? 'DISTINCT ' : ''}${[...variables].join(' ')} WHERE { ${scopedRead} ${bindings} ${filters.join(' ')} } `;
    cursor = end;
  }
  return cursor ? transitionGraphScope(scope, result + scope.source.slice(cursor)) : scope;
}

function checkGraphSubqueries(scope: PreparedSparqlQuery): void {
  for (const target of scope.graphTargets) {
    if (target.kind !== 'variable') continue;
    const start = target.targetTokenIndex + 1;
    const end = scope.structure.braces.matchingTokenIndexes[start] ?? -1;
    if (holdsSubquery(scope, start, end)) {
      throw new ScopedQueryViolationError('Blazegraph cannot scope a subquery inside GRAPH ?g. Move SELECT outside GRAPH and use GROUP BY ?g for per-graph aggregates.');
    }
  }
}

export function planGraphDataset(
  scope: PreparedSparqlQuery,
  engine: SparqlEngineFamily | null,
): GraphDatasetPlan {
  if (engine === 'blazegraph') checkGraphSubqueries(scope);
  const optionalRanges = engine === 'blazegraph' ? singleEvaluation(scope) : null;
  const graphlessDescription = scope.operation === 'DESCRIBE' && !scope.where;
  const scopedDescription = scope.operation === 'DESCRIBE' && (graphlessDescription || engine !== 'oxigraph');
  if (scopedDescription && scope.hasGraphClause) {
    throw new ScopedQueryViolationError('DESCRIBE cannot be combined with a GRAPH clause on this store');
  }
  const nestedSelect = hasNestedSelect(scope);
  const repeatedPath = hasRepeatedPath(scope);
  const oxigraph = engine === 'oxigraph';
  // On Oxigraph the dataset's named graphs alone select the read's graphs: a list
  // beside them would cost a dataset lookup per listed graph. Only the reads that
  // Oxigraph evaluates differently without a list keep one.
  const graphAccess = oxigraph
    ? readsNeedGraphList(scope) ? nestedSelect ? 'dataset' : 'values' : 'named'
    : scopedDescription || nestedSelect || repeatedPath ? 'dataset' : 'values';
  // The dataset also scopes reads outside the graph wrapper: descriptions,
  // default and mixed expressions. Graphless descriptions need only FROM.
  const readsDefaultGraph = scope.operation === 'DESCRIBE' || scope.readsOnlyDeclaredNamedSet
    || hasOuterDefaultGraphPattern(scope) || (scope.hasGraphClause && hasTopLevelDefaultGraphPattern(scope));
  return {
    graphAccess,
    datasetClauses: graphlessDescription ? ['FROM']
      : !oxigraph || readsDefaultGraph ? ['FROM', 'FROM NAMED'] : ['FROM NAMED'],
    preservePattern: graphlessDescription || scope.readsOnlyDeclaredNamedSet || optionalRanges !== null,
    ...(optionalRanges ? { optionalRanges } : {}),
    // Oxigraph repeats the rows of a GRAPH ?var block that assigns ?var a constant, at any
    // depth, once per graph it iterates; a constant branch per graph keeps one row per match.
    bindCallerGraphs: !scopedDescription && (oxigraph || graphAccess === 'dataset') && needsCallerGraphBinding(scope, engine),
    wrapDescriptionPattern: scopedDescription && scope.where !== null,
  };
}

/** The query's source with its dataset set to these graphs, or null if it has no place for one. */
export function withDatasetClauses(
  scope: PreparedSparqlQuery,
  graphs: readonly string[],
  keyword: 'FROM' | 'FROM NAMED' | readonly ('FROM' | 'FROM NAMED')[],
): string | null {
  const offset = scope.datasetInsertionOffset;
  if (offset === null) return null;
  const keywords = typeof keyword === 'string' ? [keyword] : keyword;
  const clauses = keywords.flatMap(clause => [...new Set(graphs)]
    .map(graph => `${clause} <${assertSafeIri(graph)}>`)).join(' ');
  const before = scope.source.slice(0, offset);
  const separator = /\s$/.test(before) ? '' : ' ';
  return `${before}${separator}${clauses} ${scope.source.slice(offset)}`;
}

/** A route whose selected graphs were checked and found absent. FROM keeps the
 * default dataset bounded and supplies no named graphs. Preserve caller GRAPH
 * operands so OPTIONAL/UNION/NOT EXISTS retain their surrounding solutions;
 * graphless per-graph routes have no operand to evaluate, including pure VALUES.
 */
export function applyEmptyGraphDataset(scope: PreparedSparqlQuery, absentGraph: string): GraphDatasetRewriteResult<'missing-where'> {
  let empty = scope.hasGraphClause ? emptyCallerGraphOperands(scope) : scope;
  if (!scope.hasGraphClause && scope.where) {
    const { openEnd, close } = scope.where;
    // A subselect keeps outer aggregates intact on Oxigraph: an outer constant
    // false filter can otherwise be folded above COUNT and lose its zero row.
    empty = transitionGraphScope(scope, `${scope.source.slice(0, openEnd)} { SELECT * WHERE { FILTER(false) { ${scope.source.slice(openEnd, close)} } } } ${scope.source.slice(close)}`);
  }
  const source = withDatasetClauses(empty, [absentGraph], 'FROM');
  return source === null ? sparqlRewriteUnsupported('missing-where') : graphDatasetRewriteReady(transitionGraphScope(empty, source), []);
}

/**
 * Run a read's graph rewrite and set the dataset its route needs. DESCRIBE must
 * still match WHERE inside individual graphs, while descriptions use the allowed
 * default dataset. Blazegraph needs the generated GRAPH inside a SELECT subquery.
 */
export function applyGraphDataset<Reason extends string>(
  scope: PreparedSparqlQuery,
  graphs: readonly string[],
  engine: SparqlEngineFamily | null,
  rewrite: (access: GraphAccessMode) => SparqlRewriteResult<PreparedSparqlQuery, Reason>,
  distinctOptionals = false,
): GraphDatasetRewriteResult<Reason | 'missing-where'> {
  // The last check before a caller's scoped read reaches the store: whatever built
  // these graphs, none of them is in a read-graph partition.
  if (graphs.some(isReadGraphPartitionGraph)) {
    throw new ScopedQueryViolationError('the query would read a graph in a read-graph partition');
  }
  const plan = planGraphDataset(scope, engine);
  const preserved = plan.optionalRanges?.length ? localOptionals(scope, graphs, plan.optionalRanges, distinctOptionals) : scope;
  const result = plan.preservePattern ? sparqlRewriteReady(preserved) : rewrite(plan.graphAccess);
  if (result.kind !== 'ready') return result;
  let rewritten = result.value;
  // On Oxigraph a constant graph assignment over more graphs than the branches allow keeps
  // the graph list the engine left in place, as the read did before, instead of failing.
  if (plan.bindCallerGraphs && (engine !== 'oxigraph' || callerGraphBranchesFit(rewritten, graphs))) {
    rewritten = bindCallerGraphsBeforeRead(rewritten, graphs);
  }
  if (plan.wrapDescriptionPattern && rewritten.where) {
    const { openEnd, close } = rewritten.where;
    const source = `${rewritten.source.slice(0, openEnd)} { SELECT * WHERE { ${rewritten.source.slice(openEnd, close)} } } ${rewritten.source.slice(close)}`;
    rewritten = transitionGraphScope(rewritten, source);
  }
  const source = withDatasetClauses(rewritten, graphs, plan.datasetClauses);
  if (source === null) return sparqlRewriteUnsupported('missing-where');
  return graphDatasetRewriteReady(transitionGraphScope(rewritten, source), graphs);
}

/** Isolate caller assignments without adding a triple requirement to GRAPH blocks. */
export function prepareCallerGraphAssignments(engine: SparqlEngineFamily | null, scope: PreparedSparqlQuery): PreparedSparqlQuery {
  return engine === 'oxigraph' ? isolateCallerGraphAssignments(scope) : scope;
}

/** A bounded dataset owns graph variables unless the assignment workaround needs a list. */
export function boundByGraphDataset(engine: SparqlEngineFamily | null, scope: PreparedSparqlQuery, graphs: readonly string[]): boolean {
  return engine === 'oxigraph' && !readsNeedGraphList(scope)
    && (!hasCallerGraphAssignmentsInside(scope) || callerGraphBranchesFit(scope, graphs));
}
