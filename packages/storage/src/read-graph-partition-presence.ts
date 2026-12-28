// SPDX-License-Identifier: Apache-2.0
import { findTripleStoreCapability, type TripleStore } from './triple-store.js';
import type { ReadGraphBackendRuntime } from './read-graph/runtime.js';

const MAY_HOLD_PARTITIONS = new WeakSet<TripleStore>();

/** The innermost store of a decorator chain: the backend every decorator above shares. */
function backendOf(store: TripleStore): TripleStore {
  return findTripleStoreCapability(store, (candidate): candidate is TripleStore =>
    typeof candidate === 'object' && candidate !== null && !('innerStore' in candidate)) ?? store;
}

/** Lower-level presence owner, shared by decorated stores and lifecycle maintenance. */
export function noteReadGraphBackendPartitions(store: TripleStore, runtime?: ReadGraphBackendRuntime): void {
  MAY_HOLD_PARTITIONS.add(backendOf(store));
  if (runtime) runtime.mayHoldPartitions = true;
}

export function backendMayHoldReadGraphPartitions(store: TripleStore): boolean {
  return MAY_HOLD_PARTITIONS.has(backendOf(store));
}
