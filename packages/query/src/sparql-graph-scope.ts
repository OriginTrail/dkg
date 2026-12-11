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
import { applyGraphDataset, applyEmptyGraphDataset, withDatasetClauses, graphDatasetRewriteReady, type GraphDatasetRewriteResult } from './sparql-graph-dataset.js';
import { graphSubselectLimit } from './sparql-subselect-limit.js';
import { buildDeduplicatedGraphPattern } from './sparql-dedup-graph-pattern.js';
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
  | 'nested-union'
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

export function wrapWithGraphUnion(
  scope: PreparedGraphScope,
  graphUris: readonly string[],
): GraphScopeRewriteResult {
  if (scope.hasGraphClause) return ready(transitionGraphScope(scope, scope.source));
  if (graphUris.length === 0) return ready(transitionGraphScope(scope, scope.source));
  if (!scope.where) return unsupported('missing-where');
  const { openEnd, close, hasUnion } = scope.where;
  const before = scope.source.slice(0, openEnd);
  const inner = scope.source.slice(openEnd, close);
  const after = scope.source.slice(close);
  if (graphUris.length === 1) {
    return ready(transitionGraphScope(
      scope,
      `${before} GRAPH <${assertSafeIri(graphUris[0])}> { ${inner} } ${after}`,
    ));
  }
  if (hasUnion) return unsupported('nested-union');
  const branchSource = createBlankNodeRenamer(scope);
  const branches = graphUris
    .map((graph) => `{ GRAPH <${assertSafeIri(graph)}> { ${branchSource(openEnd, close)} } }`)
    .join(' UNION ');
  return ready(transitionGraphScope(scope, `${before} ${branches} ${after}`));
}

interface ProjectedGraphPattern {
  readonly pattern: string;
  readonly distinct?: boolean;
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
  if (hasUnion) return unsupported('nested-union');
  const built = buildPattern(inner, graphs);
  if (!built) return unsupported('strategy-rejected');
  const { pattern, distinct, emptyProjection } = built;

  const innerVariables = scope.whereVariables;
  const variables = innerVariables.length ? innerVariables.map(variable => variable.source).join(' ') : emptyProjection;
  if (!variables) return unsupported('no-projected-variables');
  const replacement = `{ SELECT ${distinct ? 'DISTINCT ' : ''}${variables} WHERE { ${pattern} }${graphSubselectLimit(scope)} }`;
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
    const access = createGraphAccess(graphAccess, [...new Set(graphUris)], allocate);
    const strategies = [wrapWithGraphUnion];
    if (policy !== 'union-only') {
      strategies.unshift((input, graphs) => wrapWithProjectedGraphSubselect(input, graphs, inner => ({ pattern: access.fallback(inner) })));
      if (policy === 'deduplicated-values-union') {
        strategies.unshift((input, graphs) => wrapWithDeduplicatedGraphSelection(input, graphs, access, allocate));
      }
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

/** Apply a graph-set policy and its single-graph compatibility fallback. */
export function rewriteGraphRoute(
  scope: PreparedGraphScope,
  graphUris: GraphRouteSelection,
  fallbackGraphUri: string,
  policy: GraphSetRoutingPolicy,
  fallbackPolicy: 'compatibility' | 'preserve-scope' = 'compatibility',
  engine: SparqlEngineFamily | null = null,
): GraphDatasetRewriteResult<GraphScopeUnsupportedReason> {
  if ('kind' in graphUris) {
    return rewriteGraphSet(scope, graphUris, policy, engine);
  }
  if (graphUris.length > 0) {
    const selected = rewriteGraphSet(scope, graphUris, policy, engine);
    if (selected.kind === 'ready') return selected;
    if (fallbackPolicy === 'preserve-scope' && graphUris.some(graph => graph !== fallbackGraphUri)) return selected;
  }
  return rewriteSingleGraph(scope, fallbackGraphUri, engine);
}

export { constrainGraphVariablesToAllowedSet, requireGraphScopeRewrite } from './sparql-graph-constraints.js';
