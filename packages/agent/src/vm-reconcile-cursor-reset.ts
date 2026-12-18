// SPDX-License-Identifier: Apache-2.0
import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { refutesOnChainBinding } from './context-graph-claim-proof.js';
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

// A dormant row describes activation, not durable membership. Only patch
// an existing saved intent, in queue order with unsubscribe and rebind.
export async function resetDormantBinding(
  agent: DKGAgent, store: ResolvedDKGAgentConfig['contextGraphSubscriptionStore'],
  id: string, expected: string | undefined, refuted: boolean, valid: () => boolean = () => true,
) {
  if (!store || !expected) return;
  await agent.enqueueContextGraphSubscriptionPersistWrite(id, async () => {
    const saved = (await store.loadAll()).find(record => record.id === id);
    if (valid() && saved?.onChainId === expected && (saved.subscribed || saved.coreHosted)) {
      await store.save({ ...saved, lastReconciledOrdinal: 0, ...(refuted && { onChainId: undefined }) });
    }
  });
}

/** Hold the same guard across selected and subscription writes until
 * discovery installs the new identity or abandons the checkpoint. */
export async function resetReplacedGraphProgress<T>({
  agent, config, rows, deploymentId, incoming, previous, current, install,
}: {
  agent: DKGAgent;
  config: ResolvedDKGAgentConfig;
  rows: ReadonlyMap<string, ContextGraphSub>;
  deploymentId?: string;
  incoming: ObservedOnChainContextGraphFacts;
  previous?: OnChainContextGraphFacts;
  install: () => T;
  current: () => boolean;
}): Promise<T | undefined> {
  const selected = Object.keys(config.rfc64CatalogExecutionPlan.selectedAuthority)
    .map(id => ({ id, nameHash: agent.contextGraphNameCommitment(id) }))
    .filter(({ nameHash }) => nameHash === incoming.nameHash || nameHash === previous?.nameHash);
  const subscriptions = [...rows].filter(([, row]) => row.onChainId === incoming.onChainId);
  const targets = new Set([...selected.map(({ id }) => id), ...subscriptions.map(([id]) => id)]);
  const release = [...targets].map(id => beginCursorReset(agent, id));
  const valid = () => current() && subscriptions.every(([id, row]) => rows.get(id) === row);
  try {
    for (const id of targets) agent.forceClearVmReconcileStateForContextGraph(id);
    if (deploymentId) for (const { id, nameHash } of selected) {
      await saveSelectedCursor(config.selectedVmReconcileCursorStore, {
        deploymentId, contextGraphId: id, onChainContextGraphId: incoming.onChainId, nameHash, watermark: 0,
      }, valid);
      if (!valid()) return undefined;
    }
    for (const [id, row] of subscriptions) {
      // The wire hash identifies the local graph. Only the numeric binding
      // belongs to the replaced slot and must be removed on a refutation.
      const refuted = incoming.nameHash == null
        ? incoming.nameHash === null && (previous?.nameHash != null || Boolean(row.onChainHash))
        : refutesOnChainBinding(id, row, incoming.onChainId, incoming.nameHash, key => agent.isWireIdKeyedSubscription(key));
      const reset = { lastReconciledOrdinal: 0, ...(refuted && { onChainId: undefined }) };
      const store = config.contextGraphSubscriptionStore;
      if (row.subscribed || row.coreHosted) {
        await agent.persistContextGraphSyncStateStrict(id, { ...row, ...reset }, 'VM reconcile cursor', valid);
      } else if (store) {
        await resetDormantBinding(agent, store, id, incoming.onChainId, refuted, valid);
      }
      if (!valid()) return undefined;
    }
    if (!valid()) return undefined;
    return install();
  } finally {
    for (const end of release) end();
  }
}
