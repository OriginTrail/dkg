import { graphCandidates, graphCandidateIris, mergeGraphCandidates, type GraphCandidate } from './graph-candidates.js';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { transitionGraphScope } from './sparql-query-transition.js';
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
  root, family, discover, authorizedDataset, selectHeld, engine = null,
}: LegacyRouteScopeOptions): Promise<PreparedGraphScope> {
  if (scope.hasGraphClause) {
    const rewritten = rewriteGraphSet(scope, authorizedDataset, 'union-only', engine);
    return reportGraphScopeRewrite(rewritten);
  }
  const selected = await selectRouteGraphs([{ root, family }], { discover, selectHeld });
  return reportGraphScopeRewrite(rewriteGraphRoute(scope,
    selected, root,
    family === 'data' ? 'deduplicated-values-union' : 'union-only', engine));
}

/**
 * Read published data and shared memory in one query, for a query without GRAPH that groups, sorts or slices. It
 * reads the graphs that the two separate reads cover, and takes a match that several of them hold once
 * where equal rows are known to be one match. A pattern still matches inside one graph at a time.
 */
export async function resolveCombinedRouteScope(
  scope: PreparedGraphScope, targets: readonly RouteTarget[], options: RouteGraphOptions,
): Promise<PreparedGraphScope> {
  const routed = reportGraphScopeRewrite(
    rewriteGraphSet(scope, await selectRouteGraphs(targets, options), 'distinct-values-union', options.engine));
  // Blazegraph rejects solution modifiers on ASK. Apply them once to
  // the already scoped rows, keeping the dataset clauses on the outer ASK.
  if (options.engine === 'blazegraph' && routed.operation === 'ASK' && routed.where) {
    const tail = routed.prepared.tokens[routed.where.closingTokenIndex + 1];
    if (tail?.kind === 'word' && ['ORDER', 'LIMIT', 'OFFSET', 'GROUP', 'HAVING'].includes(tail.upper)) {
      const { openEnd } = routed.where;
      return transitionGraphScope(routed,
        `${routed.source.slice(0, openEnd)} { SELECT * WHERE { ${routed.source.slice(openEnd)}\n} }`);
    }
  }
  return routed;
}
