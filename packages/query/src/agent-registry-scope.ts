// SPDX-License-Identifier: Apache-2.0
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import type { QueryReadPlan } from './query-read-plan.js';
import type { StoreReadLane } from './query-store-read-context.js';
import { graphCandidateIris } from './graph-candidates.js';
import { heldGraphSelection, requiresHeldGraphDataset } from './held-graph-dataset.js';
import { mergeDefaultGraphDataset, type PreparedGraphScope, rewriteGraphSet } from './sparql-graph-scope.js';
import { prepareCallerGraphAssignments } from './sparql-graph-dataset.js';
import { reportGraphScopeRewrite } from './query-scope-meters.js';

/** The authorized dataset is the entire scope for this read, including subqueries.
 * Both the default and named sides contain only the registry and its VM copies.
 * No caller dataset, explicit GRAPH target or legacy fallback is admitted here. */
export async function resolveRegistryScope(
  scope: PreparedGraphScope, plan: Extract<QueryReadPlan, { kind: 'registry' }>,
  engine: SparqlEngineFamily | null, inventory: readonly string[], catalog: StoreReadLane, signal?: AbortSignal,
): Promise<PreparedGraphScope> {
  const candidates = plan.select(inventory);
  const graphs = engine === 'oxigraph' && requiresHeldGraphDataset(scope)
    ? await heldGraphSelection(candidates, catalog, signal) : graphCandidateIris(candidates);
  if ('kind' in graphs) return reportGraphScopeRewrite(rewriteGraphSet(scope, graphs, 'union-only', engine));
  const prepared = prepareCallerGraphAssignments(engine, scope);
  return reportGraphScopeRewrite(mergeDefaultGraphDataset(prepared, graphs, scope.hasGraphClause, engine));
}
