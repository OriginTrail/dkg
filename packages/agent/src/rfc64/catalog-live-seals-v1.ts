// SPDX-License-Identifier: Apache-2.0
import { computeSwmAuthorInventoryScopeDigestV1, type AuthorCatalogRowV1 } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { catalogHeadReadIncomplete, loadRfc64OperationalAppliedHeadsV1, loadAppliedHeadRowsV1 } from './catalog-operational-applied-heads-v1.js';
import { readCatalogSeals } from './catalog-seal-read-v1.js';
import { mapWithConcurrency } from '../map-with-concurrency.js';

// An immutable signed row pins its finalization time through the seal digest.
// Cache only that ordering hint, never presence, access, or the rendered payload.
// Successors reuse seal digests, even when every row object is replaced.
// Keep hints bounded per persistence instance. Eviction costs a fresh read.
const ordering = new WeakMap<Rfc64PersistenceV1, Map<string, number>>();
const MAX_HINTS = 32_768;
type VerifiedSeal = Awaited<ReturnType<typeof readCatalogSeals>>[number];

export async function readRemoteCatalogSealsV1(
  persistence: Rfc64PersistenceV1, store: TripleStore, contextGraphId: string, signal?: AbortSignal,
  include: (entry: VerifiedSeal) => boolean = () => true,
) {
  const heads = await loadRfc64OperationalAppliedHeadsV1(persistence);
  const finalizedAt = ordering.get(persistence) ?? new Map<string, number>();
  ordering.set(persistence, finalizedAt);
  let bucketFailure: unknown = catalogHeadReadIncomplete(heads, contextGraphId)
    ? Object.assign(new Error('Applied catalog head unavailable'), { code: 'CATALOG_HEAD_UNAVAILABLE' })
    : undefined;
  const requests = await mapWithConcurrency(heads.filter(({ scope }) =>
    scope.contextGraphId === contextGraphId && scope.subGraphName === null), 4, async head => {
    signal?.throwIfAborted();
    const { scope, snapshot } = head;
    const { catalogScopeDigest, authorAddress, currentCatalogHeadDigest } = snapshot;
    if (persistence.inventory.isStagedCatalogHeadV1(catalogScopeDigest, authorAddress, currentCatalogHeadDigest)) return [];
    const rows = await loadAppliedHeadRowsV1(persistence, head).catch(error => {
      bucketFailure = error ?? new Error('Catalog bucket read failed');
      return [];
    });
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
  if (bucketFailure !== undefined && !candidates.length) throw bucketFailure;
  // A concurrent request can evict or warm hints during a store read.
  // Use this snapshot for ordering, batch membership and early termination.
  const ranks = new Map(candidates.map(({ row }) => [row.sealDigest, finalizedAt.get(row.sealDigest)]));
  const rank = (row: Readonly<AuthorCatalogRowV1>) => ranks.get(row.sealDigest) ?? Infinity;
  candidates.sort((a, b) => rank(b.row) - rank(a.row) || a.row.sealDigest.localeCompare(b.row.sealDigest));
  const found = new Map<string, VerifiedSeal>();
  const newest = (a: VerifiedSeal, b: VerifiedSeal) =>
    Date.parse(b.payload.assertionFinalizedAt) - Date.parse(a.payload.assertionFinalizedAt)
      || a.row.sealDigest.localeCompare(b.row.sealDigest);
  let failure = bucketFailure;
  // Discover every unseen seal first, then revalidate the known suffix in
  // descending time order. Both phases share the same bounded read window.
  for (let offset = 0; offset < candidates.length; offset += 48) {
    const batch = await readCatalogSeals(store, candidates.slice(offset, offset + 48), signal).catch(error => {
      failure = error ?? new Error('Catalog seal read failed');
      return [];
    });
    signal?.throwIfAborted();
    for (const entry of batch) {
      const time = Date.parse(entry.payload.assertionFinalizedAt);
      if (!Number.isFinite(time)) continue;
      finalizedAt.set(entry.row.sealDigest, time);
      if (finalizedAt.size > MAX_HINTS) finalizedAt.delete(finalizedAt.keys().next().value!);
      if (!remote(entry) || !include(entry)) continue;
      found.set(entry.row.sealDigest, entry);
      if (found.size > 40) {
        const last = [...found.values()].sort(newest).pop()!;
        found.delete(last.row.sealDigest);
      }
    }
    // Unknown ranks sort first. Once the next candidate is known, the
    // retained tail bounds the entire remaining suffix, including ties.
    const next = candidates[offset + 48]?.row;
    if (next && found.size === 40) {
      const last = [...found.values()].sort(newest)[39]!;
      const cutoff = Date.parse(last.payload.assertionFinalizedAt);
      const nextTime = rank(next);
      if (nextTime < cutoff || (nextTime === cutoff && next.sealDigest.localeCompare(last.row.sealDigest) >= 0)) break;
    }
  }
  if (!found.size && failure !== undefined) throw failure;
  return [...found.values()].sort(newest);
}
