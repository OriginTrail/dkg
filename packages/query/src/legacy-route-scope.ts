import { graphCandidates, graphCandidateIris, mergeGraphCandidates, type GraphCandidate } from './graph-candidates.js';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { reportGraphScopeRewrite } from './query-scope-meters.js';
import { mergeDefaultGraphDataset, rewriteGraphRoute, rewriteGraphSet, type GraphRouteSelection, type PreparedGraphScope } from './sparql-graph-scope.js';

interface LegacyRouteScopeOptions {
  root: string;
  datasetStrategy?: 'merged-default' | 'per-graph';
  family: 'data' | 'shared-memory';
  discover: (prefix: string) => Promise<string[]>;
  authorizedDataset: GraphRouteSelection;
  selectHeld?: (candidates: readonly GraphCandidate[]) => Promise<GraphRouteSelection>;
  fallbackPolicy?: 'compatibility' | 'preserve-scope';
  engine?: SparqlEngineFamily | null;
}

/**
 * Explicit GRAPH queries use the read plan's authorized dataset. For mixed
 * default patterns that plan discovers content first; keep its filtered list
 * instead of replacing it with an unfiltered prefix scan here.
 */
export async function resolveLegacyRouteScope(scope: PreparedGraphScope, {
  root, family, discover, authorizedDataset, datasetStrategy, selectHeld, fallbackPolicy = 'compatibility', engine = null,
}: LegacyRouteScopeOptions): Promise<PreparedGraphScope> {
  if (scope.hasGraphClause) {
    if (datasetStrategy === 'merged-default' && !('kind' in authorizedDataset)) {
      const registry = authorizedDataset.filter(graph => graph === root || graph.startsWith(`${root}/_verifiable_memory/`));
      if (registry.length) return reportGraphScopeRewrite(mergeDefaultGraphDataset(scope, registry, true));
    }
    const rewritten = rewriteGraphSet(scope, authorizedDataset, 'union-only', engine);
    return reportGraphScopeRewrite(rewritten);
  }
  const data = family === 'data';
  const graphs = await discover(data ? `${root}/_verifiable_memory/` : `${root}/`);
  const candidates = mergeGraphCandidates(
    graphCandidates(data || !graphs.length ? [root] : [], 'static'), graphCandidates(graphs, 'inventory'),
  );
  // Execution discovery owns its content families independently of explicit-GRAPH authority.
  const selected = selectHeld ? await selectHeld(candidates) : graphCandidateIris(candidates);
  if (datasetStrategy === 'merged-default' && !('kind' in selected) && selected.length > 0) {
    return reportGraphScopeRewrite(mergeDefaultGraphDataset(scope, selected));
  }
  return reportGraphScopeRewrite(rewriteGraphRoute(scope,
    selected, root,
    data ? 'deduplicated-values-union' : 'union-only', fallbackPolicy, engine));
}
