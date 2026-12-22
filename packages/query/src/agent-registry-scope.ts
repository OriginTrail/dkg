// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import type { SparqlEngineFamily } from '@origintrail-official/dkg-storage';
import type { QueryStoreReadContext, StoreReadLane } from './query-store-read-context.js';
import { graphCandidateIris, type GraphCandidate } from './graph-candidates.js';
import type { agentRegistryDataset } from './scoped-content-graph-policy.js';
import { heldGraphSelection, requiresHeldGraphDataset } from './held-graph-dataset.js';
import type { PreparedGraphScope } from './sparql-graph-scope.js';

export async function selectScopedDataset(
  scope: PreparedGraphScope, candidates: GraphCandidate[], engine: SparqlEngineFamily | null,
  catalog: StoreReadLane, signal?: AbortSignal,
) {
  return engine === 'oxigraph' && scope.hasGraphClause && requiresHeldGraphDataset(scope)
    ? heldGraphSelection(candidates, catalog, signal) : graphCandidateIris(candidates);
}

/** Retry one inventory change. A stale prefix cache cannot confirm the set
 * against which the evidence query ran. Both scans consume the caller's budget. */
export async function withStableRegistryInventory<T>(
  dataset: ReturnType<typeof agentRegistryDataset>, reads: QueryStoreReadContext,
  execute: (candidates: GraphCandidate[]) => Promise<T>,
): Promise<T> {
  let candidates = dataset.select(await reads.listGraphsByPrefix(dataset.prefix));
  for (let attempt = 0; attempt < 2; attempt++) {
    reads.signal?.throwIfAborted();
    const result = await execute(candidates);
    reads.signal?.throwIfAborted();
    const fresh = reads.withGraphInventoryRevision({ key: dataset.prefix, revision: randomUUID() });
    const next = dataset.select(await fresh.listGraphsByPrefix(dataset.prefix));
    const names = new Set(graphCandidateIris(candidates));
    if (next.length === names.size && next.every(({ graph }) => names.has(graph))) return result;
    candidates = next;
  }
  throw new Error('Agent registry graph inventory changed during peer lookup');
}
