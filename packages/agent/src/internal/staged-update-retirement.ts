// SPDX-License-Identifier: Apache-2.0
import type { GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';

import type { DKGPublisher } from '@origintrail-official/dkg-publisher';

interface Predecessor {
  readonly target: Parameters<DKGPublisher['stampQueuedPublication']>[0];
  readonly root: string;
  readonly prior?: string;
  readonly publishedUal: string;
  readonly packedKaId: bigint;
}
type Staged = { version: bigint; predecessors: Map<string, Predecessor> };
const staged = new WeakMap<object, Map<string, Staged>>();
const key = (cg: string, sub: string | undefined, ual: string) => JSON.stringify([cg, sub, ual]);

/** Direct updates are serialized per asset. A queued predecessor that observes
 * the staged graph before confirmation must preserve it. Give that same
 * predecessor one more locked ownership check once confirmation is durable. */
export function beginDirectUpdate(
  agent: object, cg: string, sub: string | undefined, scope: GraphKnowledgeAssetScope,
) {
  const table = staged.get(agent) ?? new Map<string, Staged>();
  staged.set(agent, table);
  const id = key(cg, sub, scope.ual);
  const version = BigInt(scope.assertionVersion);
  const previous = table.get(id);
  // A rejected attempt leaves its staged head in place. Keep its predecessor
  // check until that same version confirms or a different version replaces it.
  const entry: Staged = previous?.version === version ? previous : { version, predecessors: new Map() };
  table.set(id, entry);
  return {
    close() {
      if (table.get(id) === entry && !entry.predecessors.size) table.delete(id);
    },
    takeConfirmedPredecessors(): Predecessor[] {
      if (table.get(id) !== entry) return [];
      table.delete(id);
      return [...entry.predecessors.values()];
    },
  };
}

/** Keep only identity and lineage, never the payload or the finalizer closure. */
export function rememberQueuedPredecessor(agent: object, predecessor: Predecessor): void {
  const { contextGraphId, subGraphName, graphScope, shareOperationId } = predecessor.target;
  const entry = staged.get(agent)?.get(key(contextGraphId, subGraphName, graphScope.ual));
  if (entry && entry.version === BigInt(graphScope.assertionVersion) + 1n) {
    entry.predecessors.set(shareOperationId, predecessor);
  }
}
