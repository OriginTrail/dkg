// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions } from './triple-store.js';

/** Bounded evidence that this catalog has scanned after a durable membership revision was observed. */
export class GraphCatalogRevisions<T> {
  private snapshot: T | undefined;
  private readonly listed = new Map<string, string>();
  /** Publication owns both the catalog and its revision certification. */
  replaced(snapshot: T, stamp: QueryOptions['graphInventoryRevision']): void {
    // A forced full scan starts after the revisions validated by older published
    // scans. An ordinary inner-cache result has no such provenance.
    if (!stamp) this.listed.clear();
    this.snapshot = snapshot;
    if (stamp) {
      this.listed.delete(stamp.key);
      this.listed.set(stamp.key, stamp.revision);
      if (this.listed.size > 128) this.listed.delete(this.listed.keys().next().value!);
    }
  }
  async read(options: QueryOptions | undefined, ordinary: () => Promise<T>, refresh: () => Promise<T>): Promise<T> {
    const stamp = options?.graphInventoryRevision;
    if (!stamp) return ordinary();
    if (this.listed.get(stamp.key) === stamp.revision) {
      const result = await ordinary();
      // An ordinary refresh can publish an older inner adapter cache. Evidence
      // belongs only to the exact catalog scanned with this revision.
      if (result === this.snapshot && this.listed.get(stamp.key) === stamp.revision) return result;
    }
    return refresh();
  }
}
