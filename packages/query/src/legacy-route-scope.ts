import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import { reportRoutedGraphs } from './query-scope-meters.js';
import { requireGraphScopeRewrite, rewriteGraphRoute, rewriteGraphSet, rewriteEmptyGraphSelection, type PreparedGraphScope } from './sparql-graph-scope.js';

interface LegacyRouteScopeOptions {
  root: string;
  family: 'data' | 'shared-memory';
  discover: (prefix: string) => Promise<string[]>;
  authorizedDatasetGraphs: readonly string[];
  emptyDatasetGraph?: string;
  selectHeld?: (graphs: readonly string[], fixed: ReadonlySet<string>) => Promise<string[]>;
  fallbackPolicy?: 'compatibility' | 'preserve-scope';
  engine?: SparqlEngineFamily | null;
}

/**
 * Explicit GRAPH queries use the read plan's authorized dataset. For mixed
 * default patterns that plan discovers content first; keep its filtered list
 * instead of replacing it with an unfiltered prefix scan here.
 */
export async function resolveLegacyRouteScope(scope: PreparedGraphScope, {
  root, family, discover, authorizedDatasetGraphs, emptyDatasetGraph, selectHeld, fallbackPolicy = 'compatibility', engine = null,
}: LegacyRouteScopeOptions): Promise<PreparedGraphScope> {
  if (scope.hasGraphClause) {
    if (authorizedDatasetGraphs.length === 0 && emptyDatasetGraph !== undefined) {
      return requireGraphScopeRewrite(rewriteEmptyGraphSelection(scope, emptyDatasetGraph));
    }
    const rewritten = rewriteGraphSet(scope, authorizedDatasetGraphs, 'union-only', engine);
    if (rewritten.kind === 'ready') reportRoutedGraphs(authorizedDatasetGraphs);
    return requireGraphScopeRewrite(rewritten);
  }
  const data = family === 'data';
  const graphs = await discover(data ? `${root}/_verifiable_memory/` : `${root}/`);
  const candidates = data && graphs.length ? [root, ...graphs] : graphs.length ? graphs : [root];
  // Execution discovery owns its content families independently of explicit-GRAPH authority.
  const selected = selectHeld ? await selectHeld(candidates, new Set([root])) : candidates;
  return requireGraphScopeRewrite(rewriteGraphRoute(scope,
    selected.length ? selected : { kind: 'empty', absentGraph: root }, root,
    data ? 'deduplicated-values-union' : 'union-only', fallbackPolicy, engine, reportRoutedGraphs));
}
