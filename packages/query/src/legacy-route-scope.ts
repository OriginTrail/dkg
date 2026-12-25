import { graphCandidates, graphCandidateIris, mergeGraphCandidates, type GraphCandidate } from './graph-candidates.js';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { ScopedQueryViolationError } from './scoped-query-error.js';
import { reportGraphScopeRewrite } from './query-scope-meters.js';
import { rewriteGraphRoute, rewriteGraphSet, type GraphRouteSelection, type PreparedGraphScope } from './sparql-graph-scope.js';

interface RouteTarget {
  root: string;
  family: 'data' | 'shared-memory';
}

interface RouteGraphOptions {
  discover: (prefix: string) => Promise<string[]>;
  selectHeld?: (candidates: readonly GraphCandidate[]) => Promise<GraphRouteSelection>;
  engine?: SparqlEngineFamily | null;
}

interface LegacyRouteScopeOptions extends RouteTarget, RouteGraphOptions {
  authorizedDataset: GraphRouteSelection;
  fallbackPolicy?: 'compatibility' | 'preserve-scope';
}

/** The graphs a read of these targets covers, listed target by target. */
async function selectRouteGraphs(
  targets: readonly RouteTarget[], { discover, selectHeld }: RouteGraphOptions,
): Promise<GraphRouteSelection> {
  const found: GraphCandidate[][] = [];
  for (const { root, family } of targets) {
    const data = family === 'data';
    const graphs = await discover(data ? `${root}/_verifiable_memory/` : `${root}/`);
    found.push(graphCandidates(data || !graphs.length ? [root] : [], 'static'), graphCandidates(graphs, 'inventory'));
  }
  const candidates = mergeGraphCandidates(...found);
  // Execution discovery owns its content families independently of explicit-GRAPH authority.
  return selectHeld ? selectHeld(candidates) : graphCandidateIris(candidates);
}

/**
 * Explicit GRAPH queries use the read plan's authorized dataset. For mixed
 * default patterns that plan discovers content first; keep its filtered list
 * instead of replacing it with an unfiltered prefix scan here.
 */
export async function resolveLegacyRouteScope(scope: PreparedGraphScope, {
  root, family, discover, authorizedDataset, selectHeld, fallbackPolicy = 'compatibility', engine = null,
}: LegacyRouteScopeOptions): Promise<PreparedGraphScope> {
  if (scope.hasGraphClause) {
    const rewritten = rewriteGraphSet(scope, authorizedDataset, 'union-only', engine);
    return reportGraphScopeRewrite(rewritten);
  }
  const selected = await selectRouteGraphs([{ root, family }], { discover, selectHeld });
  return reportGraphScopeRewrite(rewriteGraphRoute(scope,
    selected, root,
    family === 'data' ? 'deduplicated-values-union' : 'union-only', fallbackPolicy, engine));
}

/**
 * Read published data and shared memory in one query, for a query without GRAPH that aggregates. It
 * reads the graphs that the two separate reads cover, and takes a match that several of them hold once
 * where equal rows are known to be one match. A pattern still matches inside one graph at a time.
 */
export async function resolveCombinedRouteScope(
  scope: PreparedGraphScope, targets: readonly RouteTarget[], options: RouteGraphOptions,
): Promise<PreparedGraphScope> {
  const rewritten = rewriteGraphSet(scope, await selectRouteGraphs(targets, options), 'distinct-values-union', options.engine);
  if (rewritten.kind === 'unsupported' && rewritten.reason === 'nested-union') {
    throw new ScopedQueryViolationError(
      'includeSharedMemory cannot be combined with a UNION at the top level of a query that counts or groups. '
        + 'Put one more pair of braces around the whole UNION, as in WHERE { { { ... } UNION { ... } } }, or write '
        + 'the alternatives with VALUES or a property path (<a>|<b>).',
    );
  }
  return reportGraphScopeRewrite(rewritten);
}
