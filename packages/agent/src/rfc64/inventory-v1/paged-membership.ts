import { type Digest32V1, type EvmAddressV1 } from '@origintrail-official/dkg-core';
import { verifyPagedInventoryProof } from './paged-inventory.js';
import { verifyPagedInventoryHead } from './paged-inventory-head.js';
import type { PagedEvidence } from './paged-inventory-authority.js';

/** Verify a witness for one asset from the locally signed private inventory. */
export function verifyPrivateInventoryMembership(
  witness: PagedEvidence, namespace: Digest32V1, issuer: EvmAddressV1, kaUal: string,
) {
  verifyPagedInventoryHead(witness.head, namespace, issuer);
  return verifyPagedInventoryProof(namespace, witness.head.payload.root, kaUal, witness.proof);
}
