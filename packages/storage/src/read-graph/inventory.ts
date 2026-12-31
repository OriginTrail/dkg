// SPDX-License-Identifier: Apache-2.0
import { compareCodePoint } from '@origintrail-official/dkg-core';
import { readGraphPartitionMaintenanceStore } from '../read-graph-partition-store.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { readGraphLayerOf } from './read-graph-store.js';
import { parseReadGraphStateRows, readGraphStateRowsQuery } from './state.js';

export interface ReadGraphInventoryRow {
  readonly readGraph: string;
  readonly state: string;
  readonly generation: number;
}

/** A partially dropped graph can be missing from the mirror while its
 * dirty record is still on disk. Sample the mirror after the store read
 * so a live state wins over an older stored copy. */
export async function readGraphMaintenanceInventory(
  store: TripleStore,
  options: QueryOptions,
  snapshot?: () => readonly ReadGraphInventoryRow[] | undefined,
): Promise<ReadGraphInventoryRow[]> {
  const layer = readGraphLayerOf(store);
  const rows = new Map<string, ReadGraphInventoryRow>();
  if (layer) {
    const answer = await readGraphPartitionMaintenanceStore(store).query(readGraphStateRowsQuery(), options);
    if (answer.type !== 'bindings') throw new Error('Expected read-graph inventory bindings');
    for (const row of parseReadGraphStateRows(answer.bindings).rows) rows.set(row.readGraph, row);
  }
  for (const row of snapshot?.() ?? layer?.runtime.mirror.rows() ?? []) rows.set(row.readGraph, row);
  return [...rows.values()].sort((a, b) => compareCodePoint(a.readGraph, b.readGraph));
}
