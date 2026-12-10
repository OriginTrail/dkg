import type { Rfc64PublicCatalogCurrentReceiverReconcilerV1, Rfc64PublicCatalogHeadSatisfactionCheckV1, Rfc64PublicCatalogReceiverReconcilerV1 } from './public-catalog-receiver-v1.js';

/** Internal capabilities after compatibility is resolved exactly once. */
export interface Rfc64PublicCatalogNormalizedReceiverReconcilerV1
  extends Rfc64PublicCatalogCurrentReceiverReconcilerV1 {
  isHeadDurablySatisfied: Rfc64PublicCatalogHeadSatisfactionCheckV1;
}

/** Normalize the compatibility union once at the ownership boundary. */
export function normalizeRfc64PublicCatalogReceiverReconcilerV1(
  reconciler: Rfc64PublicCatalogReceiverReconcilerV1,
): Rfc64PublicCatalogNormalizedReceiverReconcilerV1 {
  const current = 'isHeadSatisfied' in reconciler ? reconciler : undefined;
  const isHeadSatisfied = current?.isHeadSatisfied.bind(current)
    ?? ('isHeadApplied' in reconciler ? reconciler.isHeadApplied.bind(reconciler) : undefined);
  if (!isHeadSatisfied) throw new TypeError('RFC-64 receiver reconciler requires a head satisfaction check');
  const durableCheck = current?.isHeadDurablySatisfied?.bind(current);
  const knownCheck = current?.isHeadKnownSatisfied?.bind(current);
  return Object.freeze({
    reconcileHead: reconciler.reconcileHead.bind(reconciler),
    isHeadSatisfied,
    isHeadDurablySatisfied: durableCheck ?? isHeadSatisfied,
    ...(knownCheck === undefined ? {} : { isHeadKnownSatisfied: knownCheck }),
  });
}

