// SPDX-License-Identifier: Apache-2.0
import type { GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';

type Retry = () => Promise<void>;
type Staged = { version: bigint; retries: Map<string, Retry> };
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
  const entry: Staged = { version: BigInt(scope.assertionVersion), retries: new Map() };
  table.set(id, entry);
  const close = () => { if (table.get(id) === entry) table.delete(id); };
  return {
    close,
    async confirmed() {
      close();
      for (const retry of entry.retries.values()) await retry();
    },
  };
}

export function retryAfterDirectConfirmation(
  agent: object, cg: string, sub: string | undefined, scope: GraphKnowledgeAssetScope,
  shareOperationId: string, retry: Retry,
): void {
  const entry = staged.get(agent)?.get(key(cg, sub, scope.ual));
  if (entry && entry.version === BigInt(scope.assertionVersion) + 1n) entry.retries.set(shareOperationId, retry);
}
