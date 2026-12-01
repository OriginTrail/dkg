import { transitionGraphScope } from './sparql-query-transition.js';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { reportRoutedGraphs } from './query-scope-meters.js';
import { requireGraphScopeRewrite, rewriteGraphRoute, rewriteGraphSet, type PreparedGraphScope } from './sparql-graph-scope.js';

interface LegacyRouteScopeOptions {
  root: string;
  family: 'data' | 'shared-memory';
  discover: (prefix: string) => Promise<string[]>;
  authorizedDatasetGraphs: readonly string[];
  heldGraphs?: ReadonlySet<string>;
  fallbackPolicy?: 'compatibility' | 'preserve-scope';
  engine?: SparqlEngineFamily | null;
}

/**
 * Explicit GRAPH queries use the read plan's authorized dataset. For mixed
 * default patterns that plan discovers content first; keep its filtered list
 * instead of replacing it with an unfiltered prefix scan here.
 */
export async function resolveLegacyRouteScope(scope: PreparedGraphScope, {
  root, family, discover, authorizedDatasetGraphs, heldGraphs, fallbackPolicy = 'compatibility', engine = null,
}: LegacyRouteScopeOptions): Promise<PreparedGraphScope> {
  if (scope.hasGraphClause) {
    const rewritten = rewriteGraphSet(scope, authorizedDatasetGraphs, 'union-only', engine);
    if (rewritten.kind === 'ready') reportRoutedGraphs(authorizedDatasetGraphs);
    return requireGraphScopeRewrite(rewritten);
  }
  const data = family === 'data';
  const graphs = await discover(data ? `${root}/_verifiable_memory/` : `${root}/`);
  const selected = (data && graphs.length ? [root, ...graphs] : graphs).filter(graph => !heldGraphs || heldGraphs.has(graph));
  if (heldGraphs && selected.length === 0 && !heldGraphs.has(root)) {
    // Keep the required scoped dataset while making an empty route unmatchable.
    const rewritten = requireGraphScopeRewrite(rewriteGraphRoute(scope, [], root, 'union-only', fallbackPolicy, engine));
    return rewriteEmptyGraphRoute(rewritten);
  }
  return requireGraphScopeRewrite(rewriteGraphRoute(scope,
    selected, root,
    data ? 'deduplicated-values-union' : 'union-only', fallbackPolicy, engine, reportRoutedGraphs));
}

function rewriteEmptyGraphRoute(scope: PreparedGraphScope) {
  if (!scope.where) throw new Error('Empty legacy route requires a query pattern');
  const at = scope.where.openEnd;
  return transitionGraphScope(scope, `${scope.source.slice(0, at)} FILTER(false) ${scope.source.slice(at)}`);
}
