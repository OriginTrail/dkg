import { estimateStringRowHeapBytes } from '../memory-telemetry.js';
import type { RowListCache } from './responder-row-page.js';
import { SyncRowSnapshotBudgetError } from './snapshot-budget.js';
import {
  SYNC_RESPONDER_SNAPSHOT_BUILD_MAX_BYTES_ESTIMATE,
  SYNC_RESPONDER_SNAPSHOT_BUILD_MAX_ROWS,
  SYNC_RESPONDER_SNAPSHOT_BUILD_PAGE_ROWS,
} from './snapshot-cache.js';

const minimumRowBytes = estimateStringRowHeapBytes('', '', '', '');
const defaults = {
  maxRows: SYNC_RESPONDER_SNAPSHOT_BUILD_MAX_ROWS,
  maxBytesEstimate: SYNC_RESPONDER_SNAPSHOT_BUILD_MAX_BYTES_ESTIMATE,
};

export function intrinsicSnapshotLimits(cache: RowListCache) {
  return cache.memo.snapshotLoadLimits ?? defaults;
}

/**
 * Bound a candidate by what could be retained if all released entries were evicted.
 * This is a preflight, not a reservation. Concurrent loads must still pass admit().
 * Only use it for rows that actually enter the retained snapshot, never a superset
 * that a later filter may discard.
 */
export function snapshotBuildLimits(cache: RowListCache, intrinsic = intrinsicSnapshotLimits(cache)) {
  const available = cache.memo.snapshotHeadroom?.(cache.key);
  const maxRows = Math.min(intrinsic.maxRows, available?.maxRows ?? Infinity);
  const maxBytesEstimate = Math.min(intrinsic.maxBytesEstimate, available?.maxBytesEstimate ?? Infinity);
  return {
    maxRows, maxBytesEstimate,
    checkPlan(rows: number) {
      // A provable intrinsic overflow must select paging even if a pinned
      // session would independently prevent the snapshot from being admitted.
      const bytesEstimate = rows * minimumRowBytes;
      if (rows > intrinsic.maxRows) {
        throw new SyncRowSnapshotBudgetError({ key: cache.key, reason: 'snapshot_rows', rows,
          bytesEstimate: 0, limit: intrinsic.maxRows });
      }
      if (bytesEstimate > intrinsic.maxBytesEstimate) {
        throw new SyncRowSnapshotBudgetError({ key: cache.key, reason: 'snapshot_bytes', rows,
          bytesEstimate, limit: intrinsic.maxBytesEstimate });
      }
      if (rows > maxRows) throw this.overflow('rows', rows, 0);
      if (bytesEstimate > maxBytesEstimate) throw this.overflow('bytes', rows, bytesEstimate);
    },
    pageRows: cache.memo.snapshotLoadLimits?.pageRows ?? SYNC_RESPONDER_SNAPSHOT_BUILD_PAGE_ROWS,
    // Embedded stores can materialize their bindings before checking wire bytes.
    // Keep their SELECT bounded even if bytes are tighter than the row budget.
    readLimit(rows: number, bytesEstimate: number) {
      const remainingRows = maxRows - rows;
      const byBytes = Math.floor((maxBytesEstimate - bytesEstimate) / minimumRowBytes);
      return Math.max(1, Math.min(remainingRows, byBytes) + 1);
    },
    overflow(unit: 'rows' | 'bytes', rows: number, bytesEstimate: number) {
      const byRows = unit === 'rows';
      const global = byRows ? maxRows < intrinsic.maxRows : maxBytesEstimate < intrinsic.maxBytesEstimate;
      return new SyncRowSnapshotBudgetError({
        key: cache.key, rows, bytesEstimate,
        reason: global ? `global_${unit}` : `snapshot_${unit}`,
        limit: byRows ? maxRows : maxBytesEstimate,
      });
    },
  };
}

export function snapshotResponseByteLimit(maxBytesEstimate: number): number {
  // SPARQL JSON adds field names and escaping around each RDF term. Bound the
  // transport body independently while leaving enough headroom for that wire
  // overhead. HTTP adapters enforce this before parsing; embedded adapters are
  // still bounded by the row LIMIT below.
  return Math.max(
    1,
    Math.min(Number.MAX_SAFE_INTEGER, Math.floor(maxBytesEstimate) * 2),
  );
}
