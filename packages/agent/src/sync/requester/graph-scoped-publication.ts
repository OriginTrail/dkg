// SPDX-License-Identifier: Apache-2.0
import { removeCopyOfReplacedVersion, withMaterializationLocks } from '@origintrail-official/dkg-publisher';
import { storeLaneInflightLimit, type AtomicAssetReplacement, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset, GraphScopedMaterializationOutcome } from './graph-scoped-materialization.js';
import { prepareGraphScopedReplacementUnderLock } from './graph-scoped-replacement.js';

/**
 * Asks a publication to compare the copies that the store already holds of the same versions. Then nothing
 * is written when every copy already is exactly the replacement (metadata rows and assertion graph rows),
 * unless the binding changed meanwhile. Any other copy, a poisoned one included, is still replaced.
 */
export interface HeldCopyComparison {
  /**
   * Called for each asset of an applied write, once it is committed, whose content was added or repaired: not
   * when the stored copy of its version had the same values, could not be read, or has too many rows to tell.
   */
  onContentAdded(asset: VerifiedGraphScopedAsset): void;
}

/** One physical publication lifetime for singleton and grouped recovery. */
export async function executeGraphScopedPublication<T extends GraphScopedMaterializationOutcome>(params: {
  store: TripleStore; assets: readonly VerifiedGraphScopedAsset[]; options: QueryOptions;
  assertCurrent(): void; shouldQuarantineCommitted?(): boolean;
  lockAlreadyHeldByCaller?: boolean; requireCurrentMetadata: boolean;
  stale(): T;
  complete(): T;
  /** With the outcome when nothing is written. Without it, every asset is written and no stored copy is compared. */
  heldCopy?: HeldCopyComparison & { unchanged(): T };
  publish(replacements: AtomicAssetReplacement[], options: QueryOptions): Promise<void>;
  quarantine(replacements: AtomicAssetReplacement[], options: QueryOptions): Promise<void>;
}): Promise<T | 'quarantined'> {
  const { assets, options, assertCurrent, heldCopy: comparison } = params;
  const apply = async (): Promise<T | 'quarantined'> => {
    assertCurrent();
    // Keep the complete lock set, but never queue this group's reads behind its
    // own preparations. Unknown lane capacity conservatively permits one member.
    const width = storeLaneInflightLimit(params.store, options.priority) ?? 1;
    const replacements: AtomicAssetReplacement[] = [];
    const lackedContent: VerifiedGraphScopedAsset[] = [];
    let everyCopyExact = true;
    for (let offset = 0; offset < assets.length; offset += width) {
      // Drain every started preparation before inspecting failures or releasing locks.
      const batch = assets.slice(offset, offset + width);
      const prepared = await Promise.allSettled(batch.map(asset =>
        prepareGraphScopedReplacementUnderLock({ store: params.store, asset, options,
          assertCurrent, requireCurrentMetadata: params.requireCurrentMetadata,
          compareHeldCopy: comparison !== undefined })));
      for (const [index, result] of prepared.entries()) {
        if (result.status === 'rejected') throw result.reason;
        if (!result.value) return params.stale();
        replacements.push(result.value.replacement);
        everyCopyExact &&= result.value.heldCopy === 'exact';
        if (result.value.heldCopy === 'other') lackedContent.push(batch[index]!);
      }
    }
    assertCurrent();
    if (comparison && everyCopyExact && !params.shouldQuarantineCommitted?.()) return comparison.unchanged();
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
    const outcome = params.complete();
    if (outcome === 'applied' && comparison) for (const asset of lackedContent) comparison.onContentAdded(asset);
    return outcome;
  };
  return params.lockAlreadyHeldByCaller ? apply()
    : withMaterializationLocks(assets, apply, { signal: options.signal });
}
