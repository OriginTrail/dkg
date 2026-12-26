// SPDX-License-Identifier: Apache-2.0
import { removeCopyOfReplacedVersion, withMaterializationLocks } from '@origintrail-official/dkg-publisher';
import { storeLaneInflightLimit, type AtomicAssetReplacement, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from './graph-scoped-materialization.js';
import { prepareGraphScopedReplacementUnderLock } from './graph-scoped-replacement.js';

/** One physical publication lifetime for singleton and grouped recovery. */
export async function executeGraphScopedPublication<T>(params: {
  store: TripleStore; assets: readonly VerifiedGraphScopedAsset[]; options: QueryOptions;
  assertCurrent(): void; shouldQuarantineCommitted?(): boolean;
  lockAlreadyHeldByCaller?: boolean; requireCurrentMetadata: boolean;
  stale(): T;
  /**
   * The outcome of a committed write. `added` are the assets whose content it added or repaired: not one whose
   * stored copy of its version had the same values, could not be read, or has too many rows to tell. Without a
   * comparison (`unchanged`) that is not known of any asset, and `added` is empty.
   */
  complete(added: readonly VerifiedGraphScopedAsset[]): T;
  /**
   * Given, the copies that the store already holds of the same versions are compared, and this is the outcome
   * when every one already is exactly the replacement (metadata rows and assertion graph rows): nothing is
   * written. A binding that changed meanwhile still writes and quarantines, as for any other copy.
   */
  unchanged?(): T;
  publish(replacements: AtomicAssetReplacement[], options: QueryOptions): Promise<void>;
  quarantine(replacements: AtomicAssetReplacement[], options: QueryOptions): Promise<void>;
}): Promise<T | 'quarantined'> {
  const { assets, options, assertCurrent } = params;
  const apply = async (): Promise<T | 'quarantined'> => {
    assertCurrent();
    // Keep the complete lock set, but never queue this group's reads behind its
    // own preparations. Unknown lane capacity conservatively permits one member.
    const width = storeLaneInflightLimit(params.store, options.priority) ?? 1;
    const replacements: AtomicAssetReplacement[] = [];
    const compareHeldCopy = params.unchanged !== undefined;
    const added: VerifiedGraphScopedAsset[] = [];
    let everyCopyExact = true;
    for (let offset = 0; offset < assets.length; offset += width) {
      // Drain every started preparation before inspecting failures or releasing locks.
      const batch = assets.slice(offset, offset + width);
      const prepared = await Promise.allSettled(batch.map(asset =>
        prepareGraphScopedReplacementUnderLock({ store: params.store, asset, options,
          assertCurrent, requireCurrentMetadata: params.requireCurrentMetadata, compareHeldCopy })));
      for (const [index, result] of prepared.entries()) {
        if (result.status === 'rejected') throw result.reason;
        if (!result.value) return params.stale();
        replacements.push(result.value.replacement);
        everyCopyExact &&= result.value.heldCopy === 'exact';
        if (compareHeldCopy && result.value.heldCopy === 'other') added.push(batch[index]!);
      }
    }
    assertCurrent();
    if (params.unchanged && everyCopyExact && !params.shouldQuarantineCommitted?.()) return params.unchanged();
    for (const asset of assets) {
      await removeCopyOfReplacedVersion(params.store, asset);
      // A run cancelled meanwhile stops here, with the version the node holds still in place.
      assertCurrent();
    }
    // Once dispatched, publication and any quarantine drain under every lock.
    const { signal: _signal, ...commitOptions } = options;
    await params.publish(replacements, commitOptions);
    if (params.shouldQuarantineCommitted?.()) {
      await params.quarantine(replacements.map(a => ({ ...a, graphQuads: [], metadataQuads: [] })), commitOptions);
      return 'quarantined';
    }
    return params.complete(added);
  };
  return params.lockAlreadyHeldByCaller ? apply()
    : withMaterializationLocks(assets, apply, { signal: options.signal });
}
