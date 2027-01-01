import { assertValidMaxResponseBytes, StoreResponseTooLargeError } from './http-response-limit.js';

/** Bound the complete catalog before a prefix filter can hide a large read. */
export function assertGraphCatalogWithinResponseLimit(
  graphs: readonly string[],
  maxBytes: number | undefined,
): void {
  if (maxBytes === undefined) return;
  assertValidMaxResponseBytes(maxBytes);
  const size = new GraphCatalogSize();
  for (const graph of graphs) {
    size.add(graphCatalogEntryBytes(graph));
    if (size.bytes > maxBytes) throw new StoreResponseTooLargeError(maxBytes, size.bytes);
  }
  if (size.bytes > maxBytes) throw new StoreResponseTooLargeError(maxBytes, size.bytes);
}

export function graphCatalogEntryBytes(graph: string): number {
  return Buffer.byteLength(JSON.stringify(graph), 'utf8');
}

export class GraphCatalogSize {
  private count = 0;
  bytes = 2; // []
  add(entryBytes: number): void {
    this.bytes += entryBytes + (this.count++ === 0 ? 0 : 1);
  }
}

/** One complete measurement for an immutable cached projection. */
export function measureGraphCatalogBytes(graphs: readonly string[]): number {
  const size = new GraphCatalogSize();
  for (const graph of graphs) size.add(graphCatalogEntryBytes(graph));
  return size.bytes;
}

export function assertMeasuredGraphCatalogWithinResponseLimit(bytes: number, maxBytes: number): void {
  assertValidMaxResponseBytes(maxBytes);
  if (bytes > maxBytes) throw new StoreResponseTooLargeError(maxBytes, bytes);
}
