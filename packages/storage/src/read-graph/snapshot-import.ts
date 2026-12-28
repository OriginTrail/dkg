// SPDX-License-Identifier: Apache-2.0
import { isReadGraphEligibleContextGraphId } from '@origintrail-official/dkg-core';
import type { TripleStore } from '../triple-store.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { runReadGraphSnapshotImport } from './snapshot-import-state.js';

/**
 * Import SWM snapshots with one build wake after dispatched writes settle.
 * Small imports and adapters without serialized atomic write plans keep normal
 * maintenance. A larger import atomically marks affected read graphs dirty in
 * every suppressed write, then lets the builder restore them once at the end.
 * Nested imports of the same graph share the outer scope and its wake.
 */
export function withReadGraphSnapshotImport<T>(store: TripleStore, contextGraphId: string,
  work: () => Promise<T>, onWritesSettled: () => void): Promise<T> {
  const layer = readGraphLayerOf(store);
  return layer && isReadGraphEligibleContextGraphId(contextGraphId)
    ? runReadGraphSnapshotImport(layer.runtime, contextGraphId, work, onWritesSettled)
    : work();
}
