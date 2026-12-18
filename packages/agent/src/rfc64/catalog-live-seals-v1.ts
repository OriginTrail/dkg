// SPDX-License-Identifier: Apache-2.0
import { computeSwmAuthorInventoryScopeDigestV1, type AuthorCatalogRowV1 } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { loadRfc64OperationalAppliedHeadsV1, loadAppliedHeadRowsV1 } from './catalog-operational-applied-heads-v1.js';
import { readCatalogSeals } from './catalog-seal-read-v1.js';
import { mapWithConcurrency } from '../map-with-concurrency.js';

// An immutable signed row pins its finalization time through the seal digest.
// Cache only that ordering hint, never presence, access, or the rendered payload.
// A new applied head supplies new row objects. Retired heads can be collected.
const finalizedAt = new WeakMap<Readonly<AuthorCatalogRowV1>, number>();
type VerifiedSeal = Awaited<ReturnType<typeof readCatalogSeals>>[number];

export async function readRemoteCatalogSealsV1(
  persistence: Rfc64PersistenceV1, store: TripleStore, contextGraphId: string, signal?: AbortSignal,
  include: (entry: VerifiedSeal) => boolean = () => true,
) {
  const heads = await loadRfc64OperationalAppliedHeadsV1(persistence).catch(() => []);
  const requests = await mapWithConcurrency(heads.filter(({ scope }) =>
    scope.contextGraphId === contextGraphId && scope.subGraphName === null), 4, async head => {
    signal?.throwIfAborted();
    const { scope, snapshot } = head;
    const { catalogScopeDigest, authorAddress, currentCatalogHeadDigest } = snapshot;
    if (persistence.inventory.isStagedCatalogHeadV1(catalogScopeDigest, authorAddress, currentCatalogHeadDigest)) return [];
    const rows = await loadAppliedHeadRowsV1(persistence, head);
    return rows.map(row => ({ scope, row }));
  });
  signal?.throwIfAborted();
  function remote({ scope, row, payload }: VerifiedSeal) {
    // The UAL comes from the verified seal. Point lookup supports both flat
    // and paged local inventories. A local key alone proves no authorship.
    const { bucketCount: _count, ...lane } = scope;
    try {
      return persistence.swmAuthorInventory.readSwmAuthorInventoryRowV1(
        computeSwmAuthorInventoryScopeDigestV1(lane), scope.authorAddress, payload.kaUal,
      )?.sealDigest !== row.sealDigest;
    } catch { return false; }
  }
  // V1 inventory rows have no timestamp. Read unseen rows before considering
  // known candidates in newest-first order. Recheck live presence and local
  // authorship every time, walking farther only to fill gaps and duplicates.
  const candidates = requests.flat();
  const rank = (row: Readonly<AuthorCatalogRowV1>) => finalizedAt.get(row) ?? Infinity;
  candidates.sort((a, b) => rank(b.row) - rank(a.row) || a.row.sealDigest.localeCompare(b.row.sealDigest));
  const found = new Map<string, VerifiedSeal>();
  const known = new Set<string>();
  let offset = 0;
  while (offset < candidates.length) {
    const unseen = !finalizedAt.has(candidates[offset]!.row);
    let end = offset + 48;
    if (unseen) {
      end = offset + 1;
      while (end < candidates.length && !finalizedAt.has(candidates[end]!.row)) end++;
      end = Math.max(end, offset + 48);
    }
    const batch = await readCatalogSeals(store, candidates.slice(offset, end), signal);
    signal?.throwIfAborted();
    for (const entry of batch) {
      const time = Date.parse(entry.payload.assertionFinalizedAt);
      if (!Number.isFinite(time)) continue;
      const ranked = finalizedAt.has(entry.row);
      finalizedAt.set(entry.row, time);
      if (!remote(entry) || !include(entry)) continue;
      found.set(entry.row.sealDigest, entry);
      if (ranked) known.add(entry.row.sealDigest);
    }
    offset = end;
    // Unseen candidates can all be older than the known rows. Only stop
    // after 40 eligible *known* rows, or after exhausting the known suffix.
    if (known.size >= 40) break;
  }
  return [...found.values()];
}
