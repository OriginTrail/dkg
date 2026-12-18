// SPDX-License-Identifier: Apache-2.0
import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import type { SelectedVmReconcileCursorRecord, SelectedVmReconcileCursorStore } from './dkg-agent-types.js';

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
