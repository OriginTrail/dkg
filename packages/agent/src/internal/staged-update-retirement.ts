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
// Keep only the identity of an actual overlap, never a payload, an agent
// callback or an entry for every failed direct update. The publisher rechecks
// the version, claim, live graph and seal under its locks before any deletion.
const pending = new WeakMap<object, Map<string, Predecessor>>();
const key = (cg: string, sub: string | undefined, ual: string) => JSON.stringify([cg, sub, ual]);

export function rememberQueuedPredecessor(agent: object, predecessor: Predecessor): void {
  const { contextGraphId, subGraphName, graphScope } = predecessor.target;
  const table = pending.get(agent) ?? new Map<string, Predecessor>();
  pending.set(agent, table);
  table.set(key(contextGraphId, subGraphName, graphScope.ual), predecessor);
}

export function takeQueuedPredecessor(
  agent: object, cg: string, sub: string | undefined, scope: GraphKnowledgeAssetScope,
): Predecessor | undefined {
  const table = pending.get(agent);
  const id = key(cg, sub, scope.ual);
  const previous = table?.get(id);
  if (!previous) return;
  const successor = BigInt(previous.target.graphScope.assertionVersion) + 1n;
  const confirmed = BigInt(scope.assertionVersion);
  if (confirmed >= successor) table!.delete(id);
  if (confirmed === successor) return previous;
}
