// SPDX-License-Identifier: Apache-2.0
import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import type { SelectedVmReconcileCursorRecord, SelectedVmReconcileCursorStore } from './dkg-agent-types.js';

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
