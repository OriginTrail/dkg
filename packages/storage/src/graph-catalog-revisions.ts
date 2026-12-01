// SPDX-License-Identifier: Apache-2.0
import type { QueryOptions } from './triple-store.js';

/** Bounded evidence that this catalog has scanned after a durable membership revision was observed. */
export class GraphCatalogRevisions {
  private readonly listed = new Map<string, string>();
  async read<T>(options: QueryOptions | undefined, ordinary: () => Promise<T>, refresh: () => Promise<T>): Promise<T> {
    const stamp = options?.graphInventoryRevision;
    if (!stamp || this.listed.get(stamp.key) === stamp.revision) return ordinary();
    const result = await refresh();
    this.listed.delete(stamp.key);
    this.listed.set(stamp.key, stamp.revision);
    if (this.listed.size > 128) this.listed.delete(this.listed.keys().next().value!);
    return result;
  }
}
