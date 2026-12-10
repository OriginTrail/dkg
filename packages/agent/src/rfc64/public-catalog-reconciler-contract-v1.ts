import type { Rfc64PublicCatalogHeadAnnouncementV1 } from './public-catalog-transport-v1.js';

export type Rfc64PublicCatalogReconcileResultV1 = 'applied' | 'not-found' | 'staged-only';

export type Rfc64PublicCatalogHeadSatisfactionCheckV1 = (
  announcement: Rfc64PublicCatalogHeadAnnouncementV1,
) => Promise<boolean>;

export interface Rfc64PublicCatalogReceiverReconcilerBaseV1 {
  /**
   * Fetch, verify, activate, exact-post-read, then durably commit applied state.
   * The operation must be idempotent so a restart can repair the semantic-store
   * / SQLite crash gap by replaying it.
   */
  reconcileHead(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    signal: AbortSignal,
  ): Promise<Rfc64PublicCatalogReconcileResultV1>;
}

/** Current full semantic reconciliation supplied by the wired service. */
export interface Rfc64PublicCatalogCurrentReceiverReconcilerV1
  extends Rfc64PublicCatalogReceiverReconcilerBaseV1 {
  /** True for durable or superseded content; equal-version conflicts are never deduplicated. */
  isHeadSatisfied: Rfc64PublicCatalogHeadSatisfactionCheckV1;
  /** Applied/superseded durable content, independent of optional cleanup replay. */
  isHeadDurablySatisfied?: Rfc64PublicCatalogHeadSatisfactionCheckV1;
  /**
   * Optional synchronous, I/O-free form of {@link isHeadSatisfied}: `true`
   * only when that check would resolve `true` right now; `false` whenever it
   * cannot tell cheaply. Never throws. An announcement for a head this proves
   * satisfied needs no receiver or pull work.
   */
  isHeadKnownSatisfied?(announcement: Rfc64PublicCatalogHeadAnnouncementV1): boolean;
}

/** Constructor compatibility for implementations compiled against the V1 name. */
export interface Rfc64PublicCatalogLegacyReceiverReconcilerV1
  extends Rfc64PublicCatalogReceiverReconcilerBaseV1 {
  /** @deprecated V1 compatibility name; use isHeadSatisfied in new code. */
  isHeadApplied: Rfc64PublicCatalogHeadSatisfactionCheckV1;
}

/** Public V1 input accepts either the established or current method name. */
export type Rfc64PublicCatalogReceiverReconcilerV1 =
  | Rfc64PublicCatalogCurrentReceiverReconcilerV1
  | Rfc64PublicCatalogLegacyReceiverReconcilerV1;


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

