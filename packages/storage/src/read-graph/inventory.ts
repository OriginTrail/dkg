// SPDX-License-Identifier: Apache-2.0
import { compareCodePoint } from '@origintrail-official/dkg-core';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { parseReadGraphStateRows, readGraphStateRowsQuery, type ReadGraphStateRow } from './state.js';

export type ReadGraphInventoryRow = Pick<ReadGraphStateRow, 'readGraph' | 'state' | 'generation'>;

export interface ReadGraphInventorySnapshot {
  /** Merge into the original stored snapshot. Omit live to sample the current
   * mirror on each call, or pass [] to inspect the stored rows alone. */
  rows(live?: readonly ReadGraphInventoryRow[]): ReadGraphInventoryRow[];
}

/** A partially dropped graph can be missing from the mirror while its
 * dirty record is still on disk. Sample the mirror after the store read
 * so a live state wins over an older stored copy. */
export async function readGraphMaintenanceInventory(
  store: TripleStore,
  options: QueryOptions,
): Promise<ReadGraphInventorySnapshot> {
  const layer = readGraphLayerOf(store);
  const stored = new Map<string, ReadGraphInventoryRow>();
  if (layer) {
    const answer = await readGraphPartitionMaintenanceStore(store).query(readGraphStateRowsQuery(), options);
    if (answer.type !== 'bindings') throw new Error('Expected read-graph inventory bindings');
    for (const row of parseReadGraphStateRows(answer.bindings).rows) stored.set(row.readGraph, row);
  }
  return { rows(live = layer?.runtime.mirror.rows() ?? []) {
    const rows = new Map(stored);
    for (const row of live) rows.set(row.readGraph, row);
    return [...rows.values()].sort((a, b) => compareCodePoint(a.readGraph, b.readGraph));
  } };
}
