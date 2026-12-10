import type { PublicSnapshotMetadata } from './public-snapshot-manifest.js';

/**
 * Build a deterministic 3:1 recent/history walk from verified metadata.
 *
 * `publishedAt` and the UAL suffix affect scheduling only; digest/count remain
 * the integrity boundary. Missing or malformed recency hints fall back to the
 * manifest index, and a manifest with no usable hints keeps its original order.
 */
export function orderPublicSnapshotsForBalancedRecency(
  snapshots: readonly PublicSnapshotMetadata[],
): PublicSnapshotMetadata[] {
  if (
    snapshots.length < 2
    || !snapshots.some((snapshot) => (
      snapshot.publishedAtMs !== undefined || snapshot.ualOrdinal !== undefined
    ))
  ) return [...snapshots];

  const manifestIndex = new Map(snapshots.map((snapshot, index) => [snapshot.ref, index]));
  const ranked = [...snapshots].sort((a, b) => {
    const aTime = a.publishedAtMs;
    const bTime = b.publishedAtMs;
    if (aTime !== undefined || bTime !== undefined) {
      if (aTime === undefined) return -1;
      if (bTime === undefined) return 1;
      if (aTime !== bTime) return aTime - bTime;
    }
    const aOrdinal = a.ualOrdinal;
    const bOrdinal = b.ualOrdinal;
    if (aOrdinal !== undefined || bOrdinal !== undefined) {
      if (aOrdinal === undefined) return -1;
      if (bOrdinal === undefined) return 1;
      if (aOrdinal !== bOrdinal) return aOrdinal < bOrdinal ? -1 : 1;
    }
    return (manifestIndex.get(a.ref) ?? 0) - (manifestIndex.get(b.ref) ?? 0);
  });

  const ordered: PublicSnapshotMetadata[] = [];
  let oldest = 0;
  let newest = ranked.length - 1;
  while (oldest <= newest) {
    for (let recent = 0; recent < 3 && oldest <= newest; recent += 1) {
      ordered.push(ranked[newest]!);
      newest -= 1;
    }
    if (oldest <= newest) {
      ordered.push(ranked[oldest]!);
      oldest += 1;
    }
  }
  return ordered;
}

