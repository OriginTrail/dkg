// SPDX-License-Identifier: Apache-2.0
import { assertMeasuredGraphCatalogWithinResponseLimit, graphCatalogEntryBytes, GraphCatalogSize, measureGraphCatalogBytes } from './graph-catalog-response-limit.js';
import {
  assertMeasuredGraphCatalogWithinInternalLimit,
  readCompleteGraphCatalog,
} from './graph-catalog-internal-limit.js';
import { findTripleStoreCapability, type QueryOptions, type TripleStore } from './triple-store.js';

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

/** Account for every visible graph, but keep only names in the requested prefix. */
export class StreamingGraphInventory {
  private readonly complete = new GraphCatalogSize();
  private readonly kept = new GraphCatalogSize();
  private readonly graphs: string[] = [];

  constructor(private readonly prefix: string | undefined) {}

  consume(graph: string): void {
    const bytes = graphCatalogEntryBytes(graph);
    this.complete.add(bytes);
    if (this.prefix !== undefined && !graph.startsWith(this.prefix)) return;
    this.kept.add(bytes);
    this.graphs.push(graph);
  }

  finish(options?: QueryOptions): MeasuredGraphInventory<string[]> {
    assertMeasuredGraphCatalogWithinInternalLimit(this.complete.bytes);
    return boundGraphInventory({ graphs: this.graphs, materializedBytes: this.kept.bytes }, options);
  }
}

/** A caller's byte limit bounds only what it receives: its slice, or the complete list without a prefix. */
export function boundGraphInventory<T extends readonly string[]>(inventory: MeasuredGraphInventory<T>, options?: QueryOptions): MeasuredGraphInventory<T> {
  if (options?.maxResponseBytes !== undefined) assertMeasuredGraphCatalogWithinResponseLimit(inventory.materializedBytes, options.maxResponseBytes);
  return inventory;
}
/**
 * Every read below bounds what the store returned, whether or not the store honoured the byte
 * options: a complete list by the internal ceiling, and anything returned by the caller's limit.
 */
export async function readGraphInventory(store: TripleStore, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  return boundGraphInventory(await readCompleteGraphInventory(store, options), options);
}
/** One complete inventory read as node work: the internal ceiling is its only byte limit. */
export async function readCompleteGraphInventory(store: TripleStore, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  const complete = await readCompleteGraphCatalog(options, async internal => store.readGraphInventory
    ? store.readGraphInventory(undefined, internal)
    : measureGraphInventory(await store.listGraphs(internal)));
  assertMeasuredGraphCatalogWithinInternalLimit(complete.materializedBytes);
  return complete;
}

/** A decorator may narrow natively or forward to an adapter which scans the full catalog.
 * Only inspect the chain for cost. All reads still go through the outer store. */
export function hasScopedGraphPrefixRead(store: TripleStore): boolean {
  if (!store.readGraphInventory && !store.listGraphsByPrefix) return false;
  const owner = findTripleStoreCapability(store, (entry): entry is TripleStore =>
    typeof entry === 'object' && entry !== null
      && (('graphPrefixReadScope' in entry && entry.graphPrefixReadScope !== undefined) || !('innerStore' in entry)));
  if (!owner) return false;
  if (owner.graphPrefixReadScope !== undefined) return owner.graphPrefixReadScope === 'prefix';
  // A transparent wrapper can expose a prefix method even for a full-list backend.
  // Only trust an undeclared prefix method when the backend itself implements it.
  return !!(owner.readGraphInventory || owner.listGraphsByPrefix);
}

export async function readGraphInventoryByPrefix(store: TripleStore, prefix: string, options?: QueryOptions): Promise<MeasuredGraphInventory> {
  if (store.readGraphInventory) return boundGraphInventory(await store.readGraphInventory(prefix, options), options);
  if (store.listGraphsByPrefix) return boundGraphInventory(measureGraphInventory(await store.listGraphsByPrefix(prefix, options)), options);
  // No prefix listing: the complete list is node work under the ceiling; the caller pays for, and is
  // bounded by, its slice.
  const complete = await readCompleteGraphInventory(store, options);
  return boundGraphInventory(filterGraphInventory(complete, graph => graph.startsWith(prefix)), options);
}
