// SPDX-License-Identifier: Apache-2.0
import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from './dkg-agent.js';
import type { ObservedOnChainContextGraphFacts, OnChainContextGraphFacts } from './context-graph-storage-discovery.js';
import type { ContextGraphSub, ResolvedDKGAgentConfig, SelectedVmReconcileCursorRecord, SelectedVmReconcileCursorStore } from './dkg-agent-types.js';

// One generation per configured graph. A reader that overlaps any part
// of replacement must retry, even if its old load completes after reset.
const resets = new WeakMap<object, Map<string, { active: boolean }>>();

export function beginCursorReset(agent: object, id: string): () => void {
  let byGraph = resets.get(agent);
  if (!byGraph) resets.set(agent, byGraph = new Map());
  const generation = { active: true };
  byGraph.set(id, generation);
  return () => { generation.active = false; };
}

export function cursorResetPending(agent: object, id: string): boolean {
  return resets.get(agent)?.get(id)?.active === true;
}

export function cursorResolutionGuard(agent: object, id: string, current: () => boolean): () => boolean {
  const generation = resets.get(agent)?.get(id);
  const available = !generation?.active;
  return () => available && resets.get(agent)?.get(id) === generation && current();
}

const writes = new WeakMap<SelectedVmReconcileCursorStore, Map<string, Promise<void>>>();

/** Both progress and replacement resets write the same durable row. Queue
 * behind an issued save and discard stale work again at the head of the queue. */
export async function saveSelectedCursor(
  store: SelectedVmReconcileCursorStore | undefined,
  record: SelectedVmReconcileCursorRecord,
  current: () => boolean,
): Promise<void> {
  if (!store?.saveSelectedVmReconcileCursor) return;
  let locks = writes.get(store);
  if (!locks) writes.set(store, locks = new Map());
  const key = JSON.stringify([record.deploymentId, record.contextGraphId, record.onChainContextGraphId]);
  await withKeyedLocks(locks, [key], async () => {
    if (current()) await store.saveSelectedVmReconcileCursor!(record);
  });
}

/** Hold the same guard across selected and subscription writes until
 * discovery installs the new identity or abandons the checkpoint. */
export async function resetReplacedGraphProgress({
  agent, config, rows, deploymentId, incoming, previous, release, current,
}: {
  agent: DKGAgent;
  config: ResolvedDKGAgentConfig;
  rows: ReadonlyMap<string, ContextGraphSub>;
  deploymentId?: string;
  incoming: ObservedOnChainContextGraphFacts;
  previous?: OnChainContextGraphFacts;
  release: Array<() => void>;
  current: () => boolean;
}): Promise<boolean> {
  const held = new Set<string>();
  const retire = (id: string) => {
    if (held.has(id)) return;
    held.add(id);
    release.push(beginCursorReset(agent, id));
    agent.forceClearVmReconcileStateForContextGraph(id);
  };
  for (const id of Object.keys(config.rfc64CatalogExecutionPlan.selectedAuthority)) {
    const nameHash = agent.contextGraphNameCommitment(id);
    if (nameHash !== incoming.nameHash && nameHash !== previous?.nameHash) continue;
    retire(id);
    if (deploymentId) await saveSelectedCursor(config.selectedVmReconcileCursorStore, {
      deploymentId, contextGraphId: id, onChainContextGraphId: incoming.onChainId, nameHash, watermark: 0,
    }, current);
    if (!current()) return false;
  }
  for (const [id, row] of rows) {
    if (row.onChainId !== incoming.onChainId) continue;
    retire(id);
    const bound = () => current() && rows.get(id) === row;
    const store = config.contextGraphSubscriptionStore;
    if (row.subscribed || row.coreHosted) {
      await agent.persistContextGraphSyncStateStrict(id, { ...row, lastReconciledOrdinal: 0 }, 'VM reconcile cursor', bound);
    } else if (store) {
      // Dormant rows retain their intent only in the store. Read inside
      // the per-graph write queue so an unsubscribe cannot be resurrected.
      await agent.enqueueContextGraphSubscriptionPersistWrite(id, async () => {
        const saved = (await store.loadAll()).find(record => record.id === id);
        if (bound() && saved?.onChainId === incoming.onChainId && (saved.subscribed || saved.coreHosted)) {
          await store.save({ ...saved, lastReconciledOrdinal: 0 });
        }
      });
    }
    if (!bound()) return false;
  }
  return current();
}
