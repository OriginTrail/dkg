// SPDX-License-Identifier: Apache-2.0
import { computeSwmAuthorInventoryScopeDigestV1, type AuthorCatalogRowV1 } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { loadAppliedHeadSnapshot, loadAppliedHeadRowsV1 } from './catalog-operational-applied-heads-v1.js';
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
  eligible?: (batch: VerifiedSeal[]) => Promise<{ rows: VerifiedSeal[]; denied?: true }>,
  window = 40,
): Promise<{ rows: VerifiedSeal[]; unknownScope: boolean; denied?: true; failure?: unknown }> {
  const { heads, failedGraphs } = await loadAppliedHeadSnapshot(persistence);
  const finalizedAt = ordering.get(persistence) ?? new Map<string, number>();
  ordering.set(persistence, finalizedAt);
  // The durable inventory contains a digest, not a graph name. A cold
  // failure must not attribute a head to an unrelated graph. Let the feed
  // explicitly signal a partial page and retry without losing readable rows.
  const unknown = failedGraphs.includes(undefined);
  let bucketFailure: unknown = failedGraphs.includes(contextGraphId)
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
    } catch (error) {
      failure ??= error ?? new Error('Local inventory unavailable');
      return false;
    }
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
  const order = (timeA: number, keyA: string, timeB: number, keyB: string) =>
    timeB - timeA || keyA.localeCompare(keyB);
  candidates.sort((a, b) => order(rank(a.row), a.row.sealDigest, rank(b.row), b.row.sealDigest));
  const newest = (a: VerifiedSeal, b: VerifiedSeal) => order(
    Date.parse(a.payload.assertionFinalizedAt), a.row.sealDigest,
    Date.parse(b.payload.assertionFinalizedAt), b.row.sealDigest);
  let retained: VerifiedSeal[] = [];
  let failure = bucketFailure;
  // Discover every unseen seal first, then revalidate the known suffix in
  // descending time order. Both phases share the same bounded read window.
  for (let offset = 0; offset < candidates.length; offset += 48) {
    const batch = await readCatalogSeals(store, candidates.slice(offset, offset + 48), signal, error => {
      failure = error;
    }).catch(error => {
      failure = error ?? new Error('Catalog seal read failed');
      return [];
    });
    signal?.throwIfAborted();
    for (const entry of batch) {
      const time = Date.parse(entry.payload.assertionFinalizedAt);
      if (!Number.isFinite(time)) continue;
      finalizedAt.set(entry.row.sealDigest, time);
      if (finalizedAt.size > MAX_HINTS) finalizedAt.delete(finalizedAt.keys().next().value!);
    }
    const found = new Map(retained.map(entry => [entry.row.sealDigest, entry]));
    const valid = batch.filter(entry => Number.isFinite(Date.parse(entry.payload.assertionFinalizedAt)) && remote(entry));
    const selection = eligible ? await eligible(valid) : { rows: valid };
    if (selection.denied) return { rows: [], unknownScope: unknown, denied: true };
    for (const entry of selection.rows) {
      found.set(entry.row.sealDigest, entry);
    }
    retained = [...found.values()].sort(newest).slice(0, window);
    // Unknown ranks sort first. Once the next candidate is known, the
    // retained tail bounds the entire remaining suffix, including ties.
    const next = candidates[offset + 48]?.row;
    const tail = retained[window - 1];
    if (next && tail && order(rank(next), next.sealDigest,
      Date.parse(tail.payload.assertionFinalizedAt), tail.row.sealDigest) >= 0) break;
  }
  // Standalone inventory readers have no workspace to fall back on.
  // Page readers receive the source outcome and decide how to combine it.
  if (!eligible && !retained.length) {
    if (failure !== undefined) throw failure;
    if (unknown) throw Object.assign(new Error('Applied catalog head unavailable'), { code: 'CATALOG_HEAD_UNAVAILABLE' });
  }
  return { rows: retained, unknownScope: unknown, ...(failure !== undefined && { failure }) };
}
