// SPDX-License-Identifier: Apache-2.0
import { computeSwmAuthorInventoryScopeDigestV1 } from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { loadExactAppliedCatalogRowsV1 } from './applied-catalog-authority-transition-v1.js';
import { loadRfc64OperationalAppliedHeadsV1, type Rfc64OperationalAppliedHeadV1 } from './catalog-operational-applied-heads-v1.js';
import { readCatalogSeals } from './catalog-seal-read-v1.js';
import { mapWithConcurrency } from '../map-with-concurrency.js';

// The head cache retains the same verified object for an unchanged digest.
// Losing that head releases the rows too. Never cache a failure or a live seal.
const verifiedRows = new WeakMap<Rfc64OperationalAppliedHeadV1['verifiedHead'],
  ReturnType<typeof loadExactAppliedCatalogRowsV1>>();

async function exactRows(persistence: Rfc64PersistenceV1, { verifiedHead, scope }: Rfc64OperationalAppliedHeadV1) {
  let rows = verifiedRows.get(verifiedHead);
  if (!rows) {
    rows = loadExactAppliedCatalogRowsV1(
      persistence.controlObjects, verifiedHead, scope, verifyControlEnvelopeIssuerSignatureV1,
    );
    verifiedRows.set(verifiedHead, rows);
  }
  try { return await rows; }
  catch {
    if (verifiedRows.get(verifiedHead) === rows) verifiedRows.delete(verifiedHead);
    return [];
  }
}

export async function readRemoteCatalogSealsV1(
  persistence: Rfc64PersistenceV1, store: TripleStore, contextGraphId: string, signal?: AbortSignal,
) {
  const heads = await loadRfc64OperationalAppliedHeadsV1(persistence).catch(() => []);
  const requests = await mapWithConcurrency(heads.filter(({ scope }) =>
    scope.contextGraphId === contextGraphId && scope.subGraphName === null), 4, async head => {
    signal?.throwIfAborted();
    const { scope, snapshot } = head;
    const { catalogScopeDigest, authorAddress, currentCatalogHeadDigest } = snapshot;
    if (persistence.inventory.isStagedCatalogHeadV1(catalogScopeDigest, authorAddress, currentCatalogHeadDigest)) return [];
    const rows = await exactRows(persistence, head);
    return rows.map(row => ({ scope, row }));
  });
  signal?.throwIfAborted();
  const seals = await readCatalogSeals(store, requests.flat(), signal);
  return seals.filter(({ scope, row, payload }) => {
    // The UAL comes from the verified seal. Point lookup supports both flat
    // and paged local inventories. A local key alone proves no authorship.
    const { bucketCount: _count, ...lane } = scope;
    try {
      return persistence.swmAuthorInventory.readSwmAuthorInventoryRowV1(
        computeSwmAuthorInventoryScopeDigestV1(lane), scope.authorAddress, payload.kaUal,
      )?.sealDigest !== row.sealDigest;
    } catch { return false; }
  });
}
