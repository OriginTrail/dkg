import { createSortedUniqueStringCatalog, type SortedUniqueStringCatalog } from '@origintrail-official/dkg-core';
import { acquireGraphInventory, boundGraphInventory, measureGraphInventory, type MeasuredGraphInventory } from './graph-inventory-materialization.js';
import { assertMeasuredGraphCatalogWithinInternalLimit, readCompleteGraphCatalog } from './graph-catalog-internal-limit.js';
import type { QueryOptions, TripleStore } from './triple-store.js';

export type SortedGraphCatalog = SortedUniqueStringCatalog;
export interface SortedGraphSetSource {
  listGraphsSorted(options?: QueryOptions): Promise<SortedGraphCatalog>;
  acquireSortedGraphInventory?(options?: QueryOptions): Promise<MeasuredGraphInventory<SortedGraphCatalog>>;
}

/** Discover only on the supplied visibility boundary; never unwrap a decorator. */
export async function acquireSortedGraphInventory(store: TripleStore, options?: QueryOptions): Promise<MeasuredGraphInventory<SortedGraphCatalog>> {
  const source = store as TripleStore & Partial<SortedGraphSetSource>;
  const inventory = await readCompleteGraphCatalog(options, async internal => {
    if (source.acquireSortedGraphInventory) return source.acquireSortedGraphInventory(internal);
    if (source.listGraphsSorted) return measureGraphInventory(await source.listGraphsSorted(internal));
    return measureGraphInventory(createSortedUniqueStringCatalog((await acquireGraphInventory(store, undefined, internal)).graphs));
  });
  assertMeasuredGraphCatalogWithinInternalLimit(inventory.materializedBytes);
  return inventory;
}

/** A cached catalog carries its existing measurement across the caller boundary. */
export async function loadSortedGraphCatalog(store: TripleStore, options?: QueryOptions): Promise<SortedGraphCatalog> {
  return boundGraphInventory(await acquireSortedGraphInventory(store, options), options).graphs;
}
