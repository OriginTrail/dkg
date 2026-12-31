import {
  prepareSparqlQuery,
  type PreparedSparqlQuery,
  type SparqlGraphTarget as PreparedSparqlGraphTarget,
  type ValidPreparedSparql,
} from '@origintrail-official/dkg-rdf-utils/sparql';
import { assertSafeIri } from '@origintrail-official/dkg-core';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import {
  sparqlRewriteReady,
  sparqlRewriteUnsupported,
  type SparqlRewriteResult,
} from './sparql-rewrite-result.js';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { applyGraphDataset, applyEmptyGraphDataset, hasAlternatives, hasNestedSelect, hasRepeatedCompoundPath, hasRepeatedPathStep, hasUnion, withDatasetClauses, graphDatasetRewriteReady, type GraphDatasetRewriteResult } from './sparql-graph-dataset.js';
import { MAX_CALLER_GRAPH_BRANCHES } from './sparql-caller-graph-read.js';
import { graphSubselectLimit } from './sparql-subselect-limit.js';
import { equalRowsAreOneMatch, numberUnionBranches } from './sparql-dedup-pattern.js';
import { buildDeduplicatedGraphPattern, projectsEveryVariable } from './sparql-dedup-graph-pattern.js';
import { hasTopLevelDefaultGraphPattern } from './sparql-default-graph-pattern.js';
import { createGraphAccess, type GraphAccess } from './sparql-graph-access.js';
import { createBlankNodeRenamer, createVariableAllocator, type VariableAllocator } from './sparql-rewrite-names.js';
import { transitionGraphScope } from './sparql-query-transition.js';
export { transitionGraphScope } from './sparql-query-transition.js';

function assertNeverGraphTarget(target: never): never {
  throw new ScopedQueryViolationError(
    `unrecognized prepared GRAPH target: ${JSON.stringify(target)}`,
  );
}

export type SparqlGraphTarget = PreparedSparqlGraphTarget;

/**
 * One canonical, source-coordinate model for graph authorization and rewrites.
 * Comments, strings, and IRI payloads have already been made opaque by the RDF
 * scanner; every fact below is derived from that same token stream.
 */
export type PreparedGraphScope = PreparedSparqlQuery;

export type GraphScopeRewriteResult = SparqlRewriteResult<
  PreparedGraphScope,
  GraphScopeUnsupportedReason
>;

export type GraphScopeUnsupportedReason =
  | 'missing-where'
  | 'strategy-rejected'
  | 'no-projected-variables';

function ready(scope: PreparedGraphScope): GraphScopeRewriteResult {
  return sparqlRewriteReady(scope);
}

function unsupported(
  reason: GraphScopeUnsupportedReason,
): GraphScopeRewriteResult {
  return sparqlRewriteUnsupported(reason);
}

export function prepareGraphScope(
  input: ValidPreparedSparql,
): PreparedGraphScope {
  return prepareSparqlQuery(input);
}

export function assertNoCallerDatasetClauses(scope: PreparedGraphScope): void {
  if (scope.hasDatasetClause) {
    throw new ScopedQueryViolationError('FROM clauses are not allowed on scoped local queries');
  }
}

export function assertExplicitGraphIrisAllowed(
  scope: PreparedGraphScope,
  allowedGraphs: readonly string[],
): void {
  const allowed = new Set(allowedGraphs);
  for (const target of scope.graphTargets) {
    switch (target.kind) {
      case 'invalid': {
        const token = scope.prepared.tokens[target.targetTokenIndex];
        if (token?.kind === 'prefixed-name') {
          throw new ScopedQueryViolationError(
            `GRAPH prefixed target ${token.logicalValue} cannot be resolved from PREFIX declarations`,
          );
        }
        throw new ScopedQueryViolationError(
          'GRAPH target must be a variable, explicit IRI, or resolvable prefixed name on scoped queries',
        );
      }
      case 'iri':
        if (!allowed.has(target.iri)) {
          throw new ScopedQueryViolationError(
            `GRAPH <${target.iri}> is outside the allowed graph set`,
          );
        }
        break;
      case 'variable':
        break;
      default:
        assertNeverGraphTarget(target);
    }
  }
}

/** Merge only the already-authorized partitions into a default dataset.
 * The caller's dataset clauses are rejected before this host-owned rewrite.
 * This supports joins between KAs without exposing any other named graph.
 */
export function mergeDefaultGraphDataset(
  scope: PreparedGraphScope,
  graphUris: readonly string[],
): GraphDatasetRewriteResult<GraphScopeUnsupportedReason> {
  if (scope.hasGraphClause || scope.hasDatasetClause || graphUris.length === 0) {
    return sparqlRewriteUnsupported('strategy-rejected');
  }
  const source = withDatasetClauses(scope, graphUris, 'FROM');
  return source === null
    ? sparqlRewriteUnsupported('missing-where')
    : graphDatasetRewriteReady(transitionGraphScope(scope, source), graphUris);
}
export function wrapWithGraph(
  scope: PreparedGraphScope,
  graphUri: string,
): GraphScopeRewriteResult {
  if (scope.hasGraphClause) return ready(transitionGraphScope(scope, scope.source));
  if (!scope.where) return unsupported('missing-where');
  const { openEnd, close } = scope.where;
  const before = scope.source.slice(0, openEnd);
  const inner = scope.source.slice(openEnd, close);
  const after = scope.source.slice(close);
  return ready(transitionGraphScope(
    scope,
    `${before} GRAPH <${assertSafeIri(graphUri)}> { ${inner} } ${after}`,
  ));
}

interface EmptyProjection {
  /** What a subselect projects when the caller's pattern has no variables: a private variable. */
  readonly variable: string;
  readonly bind: string;
}

/**
 * One branch per graph. Blazegraph refuses a branch that is itself only a UNION (see `hasAlternatives`),
 * and accepts it with the branch's read in a subselect.
 */
function wrapWithGraphUnion(
  scope: PreparedGraphScope,
  graphUris: readonly string[],
  subselect?: { readonly empty?: EmptyProjection },
): GraphScopeRewriteResult {
  if (scope.hasGraphClause) return ready(transitionGraphScope(scope, scope.source));
  if (graphUris.length === 0) return ready(transitionGraphScope(scope, scope.source));
  if (!scope.where) return unsupported('missing-where');
  const { openEnd, close } = scope.where;
  const before = scope.source.slice(0, openEnd);
  const inner = scope.source.slice(openEnd, close);
  const after = scope.source.slice(close);
  if (graphUris.length === 1) {
    return ready(transitionGraphScope(
      scope,
      `${before} GRAPH <${assertSafeIri(graphUris[0])}> { ${inner} } ${after}`,
    ));
  }
  const branchSource = createBlankNodeRenamer(scope);
  const variables = scope.whereVariables.map(variable => variable.source).join(' ') || subselect?.empty?.variable;
  const branches = graphUris
    .map((graph) => {
      const read = `GRAPH <${assertSafeIri(graph)}> { ${branchSource(openEnd, close)} }`;
      return subselect
        ? `{ SELECT ${variables} WHERE { ${read}${subselect.empty?.bind ?? ''} }${graphSubselectLimit(scope)} }`
        : `{ ${read} }`;
    })
    .join(' UNION ');
  return ready(transitionGraphScope(scope, `${before} ${branches} ${after}`));
}

interface ProjectedGraphPattern {
  readonly pattern: string;
  readonly distinct?: boolean;
  /** Private variables that tell equal rows apart for DISTINCT. They never leave the subselect. */
  readonly hidden?: readonly string[];
  /** What the subselect projects when the caller's pattern has no variables: a private variable, never bound. */
  readonly emptyProjection?: string;
}

function wrapWithProjectedGraphSubselect(
  scope: PreparedGraphScope,
  graphUris: readonly string[],
  buildPattern: (inner: string, graphs: readonly string[]) => ProjectedGraphPattern | null,
): GraphScopeRewriteResult {
  if (scope.hasGraphClause) return ready(transitionGraphScope(scope, scope.source));
  if (graphUris.length === 0) return ready(transitionGraphScope(scope, scope.source));
  if (!scope.where) return unsupported('missing-where');

  const { openEnd, close, hasUnion } = scope.where;
  const inner = scope.source.slice(openEnd, close);
  const graphs = [...new Set(graphUris)];
  if (graphs.length === 1) {
    return ready(transitionGraphScope(
      scope,
      `${scope.source.slice(0, openEnd)} GRAPH <${assertSafeIri(graphs[0])}> { ${inner} } ${scope.source.slice(close)}`,
    ));
  }
  const built = buildPattern(hasUnion ? `{ ${inner} }` : inner, graphs);
  if (!built) return unsupported('strategy-rejected');
  const { pattern, distinct, hidden = [], emptyProjection } = built;

  const innerVariables = scope.whereVariables;
  const variables = innerVariables.length ? innerVariables.map(variable => variable.source).join(' ') : emptyProjection;
  if (!variables) return unsupported('no-projected-variables');
  const select = (projection: string, body: string) => `SELECT ${projection} WHERE { ${body} }`;
  const selected = select([distinct ? 'DISTINCT' : '', variables, ...hidden].join(' ').trim(), pattern);
  const replacement = `{ ${hidden.length ? select(variables, `{ ${selected} }`) : selected}${graphSubselectLimit(scope)} }`;
  return ready(transitionGraphScope(
    scope,
    `${scope.source.slice(0, openEnd)} ${replacement} ${scope.source.slice(close)}`,
  ));
}

/** Scope a graph set, reading each mapping from one graph even when several hold it. */
export function wrapWithDeduplicatedGraphValues(
  input: PreparedGraphScope,
  graphUris: readonly string[],
): GraphScopeRewriteResult {
  const allocate = createVariableAllocator(input);
  return wrapWithDeduplicatedGraphSelection(input, graphUris, createGraphAccess('values', [...new Set(graphUris)], allocate), allocate);
}

function wrapWithDeduplicatedGraphSelection(
  input: PreparedGraphScope, graphUris: readonly string[], access: GraphAccess, allocate: VariableAllocator,
): GraphScopeRewriteResult {
  return wrapWithProjectedGraphSubselect(
    input, graphUris,
    () => buildDeduplicatedGraphPattern(input, access, allocate),
  );
}

/** Scope a graph set through a hidden VALUES/GRAPH subquery. */
export function wrapWithGraphValues(
  input: PreparedGraphScope,
  graphUris: readonly string[],
): GraphScopeRewriteResult {
  const access = createGraphAccess('values', [...new Set(graphUris)], createVariableAllocator(input));
  return wrapWithProjectedGraphSubselect(input, graphUris, inner => ({ pattern: access.fallback(inner) }));
}

export type GraphSetRoutingPolicy =
  | 'deduplicated-values-union'
  /** As above, and a pattern that strategy declines still reads a match held by several graphs once, where equal rows are one match. */
  | 'distinct-values-union'
  | 'values-union'
  | 'union-only';

/** Select the first supported graph-set strategy in one canonical order. */
export function rewriteGraphSet(
  scope: PreparedGraphScope,
  graphUris: GraphRouteSelection,
  policy: GraphSetRoutingPolicy,
  engine: SparqlEngineFamily | null = null,
): GraphDatasetRewriteResult<GraphScopeUnsupportedReason> {
  if ('kind' in graphUris) return applyEmptyGraphDataset(scope, graphUris.absentGraph);
  return applyGraphDataset(scope, graphUris, engine, (graphAccess) => {
    const allocate = createVariableAllocator(scope);
    const access = createGraphAccess(graphAccess, [...new Set(graphUris)], allocate, engine);
    const strategies: ((input: PreparedGraphScope, graphs: readonly string[]) => GraphScopeRewriteResult)[] = [
      (input, graphs) => wrapWithGraphUnion(input, graphs),
    ];
    // Blazegraph fails on a branch whose pattern comes down to a UNION, also after it has moved a FILTER, a
    // BIND or braces out of the way. A pattern with alternatives is therefore not written as a plain branch.
    // Oxigraph takes any path as a branch, and counts one between two fixed terms twice under a graph variable.
    const alternatives = engine === 'oxigraph' ? hasUnion(scope) : hasAlternatives(scope);
    const emptyVariable = alternatives && !scope.whereVariables.length ? allocate('__dkgNoVariable') : undefined;
    // Blazegraph counts no row that binds no variable. `*` shows the variable, so there it stays unbound.
    const empty = emptyVariable
      ? { variable: emptyVariable, bind: projectsEveryVariable(scope) ? '' : ` BIND(true AS ${emptyVariable})` } : undefined;
    if (policy !== 'union-only' || alternatives) {
      const distinct = policy === 'distinct-values-union' && equalRowsAreOneMatch(scope);
      const numbered = distinct && alternatives ? numberUnionBranches(scope, allocate) : undefined;
      strategies.unshift((input, graphs) => wrapWithProjectedGraphSubselect(input, graphs, inner => ({
        pattern: `${access.fallback(numbered ? `{ ${numbered.pattern} }` : inner)}${empty?.bind ?? ''}`,
        distinct, hidden: numbered?.variables, emptyProjection: empty?.variable,
      })));
    }
    // A repeated path in parentheses keeps its graph for certain only with a constant graph. It gets a branch per graph,
    // up to a limit that keeps the query short: above it, the table. So does a query with a nested SELECT, whose count,
    // DISTINCT or LIMIT must cover all graphs. `union-only` writes branches anyway, for both and without a limit.
    if (engine !== 'oxigraph' && (policy === 'union-only' ? hasRepeatedPathStep(scope)
      : hasRepeatedCompoundPath(scope) && !hasNestedSelect(scope) && new Set(graphUris).size <= MAX_CALLER_GRAPH_BRANCHES)) {
      strategies.unshift((input, graphs) => wrapWithGraphUnion(input, [...new Set(graphs)], alternatives ? { empty } : undefined));
    }
    if (policy === 'deduplicated-values-union' || policy === 'distinct-values-union') {
      strategies.unshift((input, graphs) => wrapWithDeduplicatedGraphSelection(input, graphs, access, allocate));
    }
    let last = unsupported('strategy-rejected');
    for (const strategy of strategies) {
      const result = strategy(scope, graphUris);
      if (result.kind === 'ready') return result;
      last = result;
    }
    return last;
  });
}

/** Scope a read to one graph on a store with this engine. */
export function rewriteSingleGraph(scope: PreparedGraphScope, graphUri: string, engine: SparqlEngineFamily | null): GraphDatasetRewriteResult<GraphScopeUnsupportedReason> {
  return applyGraphDataset(scope, [graphUri], engine, () => wrapWithGraph(scope, graphUri));
}

export type GraphRouteSelection = readonly string[] | { readonly kind: 'empty'; readonly absentGraph: string };

/** Apply a graph-set policy, or read the root graph where no graph was selected. */
export function rewriteGraphRoute(
  scope: PreparedGraphScope,
  graphUris: GraphRouteSelection,
  fallbackGraphUri: string,
  policy: GraphSetRoutingPolicy,
  engine: SparqlEngineFamily | null = null,
): GraphDatasetRewriteResult<GraphScopeUnsupportedReason> {
  return 'kind' in graphUris || graphUris.length > 0
    ? rewriteGraphSet(scope, graphUris, policy, engine)
    : rewriteSingleGraph(scope, fallbackGraphUri, engine);
}

export { constrainGraphVariablesToAllowedSet, requireGraphScopeRewrite } from './sparql-graph-constraints.js';
