import { assertSafeIri } from '@origintrail-official/dkg-core';
import {
  isSparqlKeyword,
  type PreparedSparqlQuery,
  type SparqlLexicalToken,
} from '@origintrail-official/dkg-rdf-utils/sparql';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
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
import { constrainGraphVariablesToAllowedSet, requireGraphScopeRewrite } from './sparql-graph-constraints.js';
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

export interface GraphDatasetTargets {
  readonly defaultGraphs: readonly string[];
  readonly namedGraphs: readonly string[];
}

/** Inputs consumed by the shared, ordered dataset transformations. */
interface GraphDatasetApplication extends GraphDatasetTargets {
  /**
   * Every scoped read carries its dataset: FROM sets the default graph and FROM
   * NAMED the named graphs to the read's graphs.
   */
  readonly datasetClauses: readonly ('FROM' | 'FROM NAMED')[];
  readonly bindCallerGraphs: boolean;
  readonly wrapDescriptionPattern: boolean;
}

/** Route policy adds graph access and the decision to preserve the caller's pattern. */
export interface GraphDatasetPlan extends GraphDatasetApplication {
  readonly graphAccess: GraphAccessMode;
  readonly preservePattern: boolean;
}

function assertDescriptionDatasetCompatible(scope: PreparedSparqlQuery, engine: SparqlEngineFamily | null): void {
  if (scope.operation === 'DESCRIBE' && (!scope.where || engine !== 'oxigraph') && scope.hasGraphClause) {
    throw new ScopedQueryViolationError('DESCRIBE cannot be combined with a GRAPH clause on this store');
  }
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

export function planGraphDataset(
  scope: PreparedSparqlQuery,
  engine: SparqlEngineFamily | null,
  targets: GraphDatasetTargets = { defaultGraphs: [], namedGraphs: [] },
): GraphDatasetPlan {
  const graphlessDescription = scope.operation === 'DESCRIBE' && !scope.where;
  const scopedDescription = scope.operation === 'DESCRIBE' && (graphlessDescription || engine !== 'oxigraph');
  assertDescriptionDatasetCompatible(scope, engine);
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
    ...targets,
    graphAccess,
    datasetClauses: graphlessDescription ? ['FROM']
      : !oxigraph || readsDefaultGraph ? ['FROM', 'FROM NAMED'] : ['FROM NAMED'],
    preservePattern: graphlessDescription || scope.readsOnlyDeclaredNamedSet,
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
  return withDatasetTargets(scope, { defaultGraphs: graphs, namedGraphs: graphs }, typeof keyword === 'string' ? [keyword] : keyword);
}

function withDatasetTargets(scope: PreparedSparqlQuery, targets: GraphDatasetTargets, keywords: readonly ('FROM' | 'FROM NAMED')[]): string | null {
  const offset = scope.datasetInsertionOffset;
  if (offset === null) return null;
  const clauses = keywords.flatMap(clause => [...new Set(clause === 'FROM' ? targets.defaultGraphs : targets.namedGraphs)]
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
): GraphDatasetRewriteResult<Reason | 'missing-where'> {
  // The last check before a caller's scoped read reaches the store: whatever built
  // these graphs, none of them is in a read-graph partition.
  if (graphs.some(isReadGraphPartitionGraph)) {
    throw new ScopedQueryViolationError('the query would read a graph in a read-graph partition');
  }
  const plan = planGraphDataset(scope, engine, { defaultGraphs: graphs, namedGraphs: graphs });
  const result = plan.preservePattern ? sparqlRewriteReady(scope) : rewrite(plan.graphAccess);
  if (result.kind !== 'ready') return result;
  return applyGraphDatasetPlan(result.value, plan, engine);
}

/** Bind constant targets, wrap descriptions, and install both datasets in that order. */
function applyGraphDatasetPlan(scope: PreparedSparqlQuery, plan: GraphDatasetApplication, engine: SparqlEngineFamily | null): GraphDatasetRewriteResult<'missing-where'> {
  const graphs = plan.namedGraphs;
  let rewritten = scope;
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
  const source = withDatasetTargets(rewritten, plan, plan.datasetClauses);
  if (source === null) return sparqlRewriteUnsupported('missing-where');
  return graphDatasetRewriteReady(transitionGraphScope(rewritten, source), [...plan.defaultGraphs, ...graphs]);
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

/** Storage-owned read graph as default; authorized asset graphs remain the named dataset. */
export function applyMergedGraphDataset(
  scope: PreparedSparqlQuery, readGraph: string, namedGraphs: readonly string[], engine: SparqlEngineFamily | null,
): GraphDatasetRewriteResult<'missing-where'> {
  if (namedGraphs.some(isReadGraphPartitionGraph)) throw new ScopedQueryViolationError('the query would read a graph in a read-graph partition');
  assertDescriptionDatasetCompatible(scope, engine);
  const constrained = !scope.hasGraphClause ? scope : namedGraphs.length === 0 ? emptyCallerGraphOperands(scope)
    : prepareCallerGraphAssignments(engine, requireGraphScopeRewrite(constrainGraphVariablesToAllowedSet(scope, namedGraphs,
      { boundByDataset: boundByGraphDataset(engine, scope, namedGraphs), allowDefaultGraphPatterns: true })));
  return applyGraphDatasetPlan(constrained, {
    defaultGraphs: [readGraph], namedGraphs, datasetClauses: ['FROM', 'FROM NAMED'], wrapDescriptionPattern: false,
    bindCallerGraphs: needsCallerGraphBinding(constrained, engine),
  }, engine);
}
