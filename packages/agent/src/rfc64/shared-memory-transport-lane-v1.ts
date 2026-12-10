import type { PrivateRootLegacyLaneAdmission } from '../swm-read-admission.js';

/** Root and named-scope transport share one authority decision, not independent OR gates. */
export type Rfc64SharedMemoryTransportLaneV1 =
  | { readonly kind: 'legacy' | 'member-root-fallback' | 'catalog-active' }
  | { readonly kind: 'blocked'; readonly membership?: PrivateRootLegacyLaneAdmission };

export const rfc64SharedMemoryLaneUsesLegacyTransportV1 = (lane: Rfc64SharedMemoryTransportLaneV1): boolean =>
  lane.kind === 'legacy' || lane.kind === 'member-root-fallback';

export async function resolveRfc64SharedMemoryTransportLaneV1(reads: {
  legacyScopeAllowed(): boolean;
  rootScope: boolean;
  privateMembership(): Promise<PrivateRootLegacyLaneAdmission>;
  catalogActive(): boolean;
}): Promise<Rfc64SharedMemoryTransportLaneV1> {
  if (reads.legacyScopeAllowed()) return { kind: 'legacy' };
  const membership = reads.rootScope ? await reads.privateMembership() : undefined;
  // Kill switches and accepted policies may change during the metadata read.
  if (reads.legacyScopeAllowed()) return { kind: 'legacy' };
  if (membership?.outcome === 'allowed') return { kind: 'member-root-fallback' };
  return reads.catalogActive() ? { kind: 'catalog-active' } : { kind: 'blocked', membership };
}
