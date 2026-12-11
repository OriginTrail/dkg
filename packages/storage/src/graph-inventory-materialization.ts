// SPDX-License-Identifier: Apache-2.0
import { assertMeasuredGraphCatalogWithinResponseLimit, measureGraphCatalogBytes } from './graph-catalog-response-limit.js';
import {
  assertMeasuredGraphCatalogWithinInternalLimit,
  readCompleteGraphCatalog,
} from './graph-catalog-internal-limit.js';
import type { QueryOptions, TripleStore } from './triple-store.js';

/** The graphs a caller receives, with the measured size of exactly those graphs. */
export interface MeasuredGraphInventory<T extends readonly string[] = readonly string[]> {
  readonly graphs: T;
  readonly materializedBytes: number;
}
export function measureGraphInventory<T extends readonly string[]>(graphs: T): MeasuredGraphInventory<T> {
  return { graphs, materializedBytes: measureGraphCatalogBytes(graphs) };
}
/** A projection costs what it keeps, not the list it was cut from. */
export function filterGraphInventory(inventory: MeasuredGraphInventory, visible: (graph: string) => boolean): MeasuredGraphInventory<string[]> {
  return measureGraphInventory(inventory.graphs.filter(visible));
}
/** A caller's byte limit bounds only what it receives: its slice, or the complete list without a prefix. */
export function boundGraphInventory<T extends readonly string[]>(inventory: MeasuredGraphInventory<T>, options?: QueryOptions): MeasuredGraphInventory<T> {
  if (options?.maxResponseBytes !== undefined) assertMeasuredGraphCatalogWithinResponseLimit(inventory.materializedBytes, options.maxResponseBytes);
  return inventory;
}
/** Acquire node-owned inventory under its internal ceiling; apply caller limits only after all visibility projections. */
export async function acquireGraphInventory(store: TripleStore, prefix?: string, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  const inventory = await readCompleteGraphCatalog(options, async internal => {
    if (store.acquireGraphInventory) return store.acquireGraphInventory(prefix, internal);
    if (store.readGraphInventory) return store.readGraphInventory(prefix, internal);
    if (prefix !== undefined && store.listGraphsByPrefix) return measureGraphInventory(await store.listGraphsByPrefix(prefix, internal));
    const complete = measureGraphInventory(await store.listGraphs(internal));
    assertMeasuredGraphCatalogWithinInternalLimit(complete.materializedBytes);
    return prefix === undefined ? complete : filterGraphInventory(complete, graph => graph.startsWith(prefix));
  });
  assertMeasuredGraphCatalogWithinInternalLimit(inventory.materializedBytes);
  return inventory;
}
/** Caller-facing complete inventory: bound the final visible projection once. */
export async function readGraphInventory(store: TripleStore, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  return boundGraphInventory(await acquireGraphInventory(store, undefined, options), options);
}
/** One complete inventory acquisition; its ceiling is independent of a caller's requested slice. */
export function readCompleteGraphInventory(store: TripleStore, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  return acquireGraphInventory(store, undefined, options);
}
export async function readGraphInventoryByPrefix(store: TripleStore, prefix: string, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  return boundGraphInventory(await acquireGraphInventory(store, prefix, options), options);
}
