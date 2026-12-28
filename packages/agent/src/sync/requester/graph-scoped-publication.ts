// SPDX-License-Identifier: Apache-2.0
import { removeCopyOfReplacedVersion, withMaterializationLocks } from '@origintrail-official/dkg-publisher';
import { storeLaneInflightLimit, type AtomicAssetReplacement, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from './graph-scoped-materialization.js';
import { prepareGraphScopedReplacementUnderLock } from './graph-scoped-replacement.js';

/**
 * What happens to copies that the store already holds of the same versions:
 * - `replace`: they are written again, whatever they hold, and not compared;
 * - `keep-exact`: they are compared, and nothing is written when every one already is exactly the replacement
 *   (metadata rows and assertion graph rows). A binding that changed meanwhile still writes and quarantines.
 */
export type HeldCopyPolicy = 'replace' | 'keep-exact';

export type GraphScopedPublicationResult =
  | {
    readonly outcome: 'applied';
    /**
     * The write added or repaired the content of at least one asset. A stored copy of the same version of which that
     * is not known (not compared, not readable, or too many rows to tell) does not count.
     */
    readonly contentAdded: boolean;
  }
  /** `stale`: the store holds a newer version of an asset, and nothing was written. `unchanged`: only with `keep-exact`. */
  | { readonly outcome: 'stale' | 'unchanged' | 'quarantined' };

/** One physical publication lifetime for singleton and grouped recovery. */
export async function executeGraphScopedPublication(params: {
  store: TripleStore; assets: readonly VerifiedGraphScopedAsset[]; options: QueryOptions;
  assertCurrent(): void; shouldQuarantineCommitted?(): boolean;
  lockAlreadyHeldByCaller?: boolean; requireCurrentMetadata: boolean;
  heldCopies: HeldCopyPolicy;
  publish(replacements: AtomicAssetReplacement[], options: QueryOptions): Promise<void>;
  quarantine(replacements: AtomicAssetReplacement[], options: QueryOptions): Promise<void>;
}): Promise<GraphScopedPublicationResult> {
  const { assets, options, assertCurrent } = params;
  const compareHeldCopy = params.heldCopies === 'keep-exact';
  const apply = async (): Promise<GraphScopedPublicationResult> => {
    assertCurrent();
    // Keep the complete lock set, but never queue this group's reads behind its
    // own preparations. Unknown lane capacity conservatively permits one member.
    const width = storeLaneInflightLimit(params.store, options.priority) ?? 1;
    const replacements: AtomicAssetReplacement[] = [];
    let everyCopyExact = true, contentAdded = false;
    for (let offset = 0; offset < assets.length; offset += width) {
      // Drain every started preparation before inspecting failures or releasing locks.
      const prepared = await Promise.allSettled(assets.slice(offset, offset + width).map(asset =>
        prepareGraphScopedReplacementUnderLock({ store: params.store, asset, options,
          assertCurrent, requireCurrentMetadata: params.requireCurrentMetadata, compareHeldCopy })));
      for (const result of prepared) {
        if (result.status === 'rejected') throw result.reason;
        if (!result.value) return { outcome: 'stale' };
        replacements.push(result.value.replacement);
        everyCopyExact &&= result.value.heldCopy === 'exact';
        contentAdded ||= result.value.heldCopy === 'other';
      }
    }
    assertCurrent();
    if (compareHeldCopy && everyCopyExact && !params.shouldQuarantineCommitted?.()) return { outcome: 'unchanged' };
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
      return { outcome: 'quarantined' };
    }
    return { outcome: 'applied', contentAdded };
  };
  return params.lockAlreadyHeldByCaller ? apply()
    : withMaterializationLocks(assets, apply, { signal: options.signal });
}
