import { measureGraphInventory, type MeasuredGraphInventory } from './graph-inventory-materialization.js';
import { filterSortedUniqueStringCatalog } from '@origintrail-official/dkg-core';
import type { SortedGraphCatalog } from './graph-set-index-store.js';

/** Memoized immutable projection of an immutable sorted graph catalog. */
export class SortedGraphCatalogProjection {
  private cached: {
    source: SortedGraphCatalog;
    value: MeasuredGraphInventory<SortedGraphCatalog>;
  } | null = null;

  constructor(private readonly include: (graph: string) => boolean) {}

  project(source: SortedGraphCatalog): MeasuredGraphInventory<SortedGraphCatalog> {
    if (this.cached?.source === source) return this.cached.value;
    const value = measureGraphInventory(filterSortedUniqueStringCatalog(source, this.include));
    this.cached = { source, value };
    return value;
  }
}
