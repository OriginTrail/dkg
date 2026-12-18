// SPDX-License-Identifier: Apache-2.0
import { fenceSubscriptionReset, resetDormantBinding } from './context-graph-subscription-policy.js';
import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { refutesObservedBinding } from './context-graph-claim-proof.js';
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
export async function resetReplacedGraphProgress<T>({
  agent, config, rows, deploymentId, incoming, previous, current, install,
}: {
  agent: DKGAgent;
  config: ResolvedDKGAgentConfig;
  rows: ReadonlyMap<string, ContextGraphSub>;
  deploymentId?: string;
  incoming: ObservedOnChainContextGraphFacts;
  previous?: OnChainContextGraphFacts;
  install: (resets: ReadonlyMap<string, ContextGraphSub>) => T;
  current: () => boolean;
}): Promise<T | undefined> {
  // A persisted cursor outlives selection. Enumerate only this deployment
  // and slot, without creating a subscription or changing the execution plan.
  const persisted = new Set(deploymentId
    ? await config.selectedVmReconcileCursorStore?.listSelectedVmCursorIds?.(deploymentId, incoming.onChainId) : []);
  if (!current()) return undefined;
  const selected = [...new Set([...persisted, ...Object.keys(config.rfc64CatalogExecutionPlan.selectedAuthority)])]
    .map(id => ({ id, nameHash: agent.contextGraphNameCommitment(id) }))
    .filter(({ id, nameHash }) => persisted.has(id) || nameHash === incoming.nameHash || nameHash === previous?.nameHash);
  // Boot may have missed durable subscriptions. Discover them before
  // committing the replacement, without activating any dormant intent.
  const store = config.contextGraphSubscriptionStore;
  const saved = await store?.loadAll() ?? [];
  if (!current()) return undefined;
  const subscriptions = new Map([...rows].filter(([, row]) => row.onChainId === incoming.onChainId));
  const durable = new Map(saved.filter(row => row.onChainId === incoming.onChainId && !subscriptions.has(row.id))
    .map(row => [row.id, rows.get(row.id)] as const));
  const next = new Map<string, ContextGraphSub>();
  const targets = new Set([...selected.map(({ id }) => id), ...subscriptions.keys(), ...durable.keys()]);
  const release = [...targets].map(id => beginCursorReset(agent, id));
  const rollbackFences: Array<() => void> = [];
  const valid = () => {
    if (!current()) return false;
    for (const [id, row] of subscriptions) if (rows.get(id) !== row) return false;
    for (const [id, row] of durable) if (rows.get(id) !== row) return false;
    return true;
  };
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
      const refuted = refutesObservedBinding(id, row, incoming, previous?.nameHash, key => agent.isWireIdKeyedSubscription(key));
      const reset = { ...row, lastReconciledOrdinal: 0, ...(refuted && { onChainId: undefined }) };
      next.set(id, reset);
      rollbackFences.push(fenceSubscriptionReset(row, reset));
      if (row.subscribed || row.coreHosted) {
        await agent.persistContextGraphSyncStateStrict(id, reset, 'VM reconcile cursor', valid);
      } else if (store) {
        await resetDormantBinding(agent, store, id, incoming.onChainId, refuted, valid);
      }
      if (!valid()) return undefined;
    }
    if (!valid()) return undefined;
    for (const id of durable.keys()) {
      // Re-read inside the existing per-graph write queue. An unsubscribe
      // or rebind ahead of this operation wins over the earlier snapshot.
      await resetDormantBinding(agent, store, id, incoming.onChainId, row =>
        refutesObservedBinding(id, row, incoming, previous?.nameHash,
          key => row.onChainHash?.toLowerCase() === key.toLowerCase()), valid);
      if (!valid()) return undefined;
    }
    // A newly bound subscription must participate in the persisted reset too.
    for (const [id, row] of rows) {
      if (row.onChainId === incoming.onChainId && !subscriptions.has(id)) return undefined;
    }
    const result = install(next);
    // A queued save can still hold a retired projection after installation.
    // Leave its weak entry in place until that last reference is gone.
    // The installed live rows have new identities and can advance normally.
    rollbackFences.length = 0;
    return result;
  } finally {
    for (const end of rollbackFences) end();
    for (const end of release) end();
  }
}

/** A missing or stale local watermark always permits a full inventory replay. */
export async function loadSelectedWatermark(
  store: SelectedVmReconcileCursorStore | undefined, deploymentId: string,
  id: string, slot: string, nameHash: string, forkId?: string,
): Promise<number> {
  if (!store?.saveSelectedVmReconcileCursor) return 0;
  try {
    const row = await store.loadSelectedVmReconcileCursor?.(deploymentId, id, slot);
    return row?.deploymentId === deploymentId && row.contextGraphId === id
      && row.onChainContextGraphId === slot && row.nameHash === nameHash && row.forkId === forkId
      && Number.isSafeInteger(row.watermark) && row.watermark >= 0 ? row.watermark : 0;
  } catch { return 0; }
}
