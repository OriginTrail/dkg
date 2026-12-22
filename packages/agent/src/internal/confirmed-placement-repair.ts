import type { CatalogPlacementAdmissionV1, CatalogPlacementAttemptV1, CatalogPlacementTimingV1 } from './catalog-placement-timing.js';
import type { ConfirmedCatalogObligationCompletionV1 } from '../dkg-agent-rfc64-swm-catalog-projection.js';
import type { Rfc64FinalizedPrivatePlacementRepairStoreV1, Rfc64FinalizedPrivatePlacementRepairV1 } from '../rfc64/finalized-private-placement-repair-store-v1.js';
import { type InventoryAdmissionV1, rfc64SwmInventoryAssetKeyV1, rfc64SwmInventoryShadowRuntimeV1 } from '../rfc64/swm-inventory-shadow-runtime-v1.js';

/** Retire the durable placement owner only after its exact coverage/placement proof. */
export type PlacementAdmission = InventoryAdmissionV1<'repaired' | 'already-complete'>;
export function repairConfirmedPlacement(
  owner: object, repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>,
  store: Rfc64FinalizedPrivatePlacementRepairStoreV1, publish: () => Promise<ConfirmedCatalogObligationCompletionV1>,
): PlacementAdmission {
  const key = rfc64SwmInventoryAssetKeyV1({ contextGraphId: repair.contextGraphId,
    authorAddress: repair.authorAddress, assertionCoordinate: repair.assertionCoordinate });
  return rfc64SwmInventoryShadowRuntimeV1(owner).tryRunExclusive(key, async (): Promise<'repaired' | 'already-complete'> => {
    const applied = await publish();
    await store.delete(repair);
    return applied.action === 'private-placement' && applied.status === 'applied' ? 'repaired' : 'already-complete';
  });
}

type Submission<T> = { kind: 'refused' }
  | { kind: 'admitted'; placement: CatalogPlacementAdmissionV1; completion: Promise<T> };

/** A closed inventory lane refuses synchronously. A rejection belongs to the admitted attempt. */
export function submitConfirmedPlacement<T>(timing: CatalogPlacementTimingV1, key: string,
  submit: (attempt: CatalogPlacementAttemptV1) => Promise<T> | undefined,
): Submission<T> {
  const placement = timing.admit(key);
  try {
    const completion = submit(placement.attempt);
    return completion ? { kind: 'admitted', placement, completion } : { kind: 'refused' };
  } catch (error) {
    return { kind: 'admitted', placement, completion: Promise.reject(error) };
  }
}
