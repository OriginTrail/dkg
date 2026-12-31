// SPDX-License-Identifier: Apache-2.0
import { isGraphScopedDurableManifestBoundary, type GraphScopedDurableManifestPlan } from '../durable-integrity.js';
import { manifestGraphsAfter } from '../durable-prefix.js';
export { manifestGraphsAfter } from '../durable-prefix.js';
import { estimateQuadHeapBytes } from '../memory-telemetry.js';
import type { SyncPageProgress } from './page-fetch.js';

/**
 * How much one round of a full-graph durable DATA phase may hold.
 *
 * A rootless snapshot is a concatenation of exact graphs in manifest order, so
 * a round can end at any complete graph: the requester verifies and stores the
 * leading graphs, checkpoints that boundary, and the next round resumes there.
 * The soft limits end a round once it holds a graph it can checkpoint, so a
 * round holds at most the soft limits and one page once its first graph is
 * whole.
 *
 * That first graph is held whole whatever its size. Verification and the
 * atomic write take one asset at once, so a round that stopped inside it could
 * never make progress; its rows, up to the count it declares, are the round's
 * explicit allowance. The hard limits bound every other row the round holds.
 */
export interface DurableDataRoundBudget {
  readonly softRows: number;
  readonly softHeapBytes: number;
  readonly maxRows: number;
  readonly maxHeapBytes: number;
}

export const DEFAULT_DURABLE_DATA_ROUND_BUDGET: DurableDataRoundBudget = Object.freeze({
  softRows: 131_072,
  softHeapBytes: 64 * 1024 * 1024,
  maxRows: 262_144,
  maxHeapBytes: 128 * 1024 * 1024,
});

/**
 * Track only the first remaining graph's allowance. The final planner owns the
 * complete prefix and authentication. Once all remaining rows could be present,
 * read to EOF instead of checkpointing the manifest end. The prefix layer owns
 * partition validity; this callback only selects a resource boundary.
 */
export function createDurableDataRoundBoundary(input: {
  readonly manifest: GraphScopedDurableManifestPlan;
  /** Soft wall-clock end of a recovery slice, when the caller has one. */
  readonly settlementSliceDeadline?: number;
  readonly budget?: DurableDataRoundBudget;
  /** Called once, when a hard limit ends the round. */
  readonly onHardLimit?: (progress: SyncPageProgress) => void;
  readonly now?: () => number;
}): (progress: SyncPageProgress) => boolean {
  const budget = input.budget ?? DEFAULT_DURABLE_DATA_ROUND_BUDGET;
  const now = input.now ?? Date.now;
  let initialized = false;
  let first: { graph: string; rows: number; end: number } | undefined;
  let remainingRows = 0;
  let retainedRows = 0;
  let validBoundary = false;
  let firstGraphRows = 0;
  let firstGraphHeapBytes = 0;
  return (progress) => {
    if (!initialized) {
      initialized = true;
      const offset = progress.resumedFromOffset;
      const [next] = manifestGraphsAfter(input.manifest, offset);
      first = next && { ...next, end: offset + next.rows };
      remainingRows = input.manifest.manifestRowCount - offset;
      validBoundary = isGraphScopedDurableManifestBoundary(input.manifest, offset);
    }
    retainedRows += progress.pageQuads.length;
    for (const quad of progress.pageQuads) {
      if (quad.graph === first?.graph) { firstGraphRows += 1; firstGraphHeapBytes += estimateQuadHeapBytes(quad); }
    }
    const checkpointable = validBoundary && first !== undefined && firstGraphRows === first.rows
      && remainingRows > first.rows && retainedRows < remainingRows
      && progress.nextOffset > first.end;
    const due = progress.acceptedQuads >= budget.softRows
      || progress.acceptedHeapBytesEstimate >= budget.softHeapBytes
      || (input.settlementSliceDeadline !== undefined && now() >= input.settlementSliceDeadline);
    if (due && checkpointable) return true;
    if (
      !(first && firstGraphRows > first.rows)
      && progress.acceptedQuads - firstGraphRows < budget.maxRows
      && progress.acceptedHeapBytesEstimate - firstGraphHeapBytes < budget.maxHeapBytes
    ) return false;
    input.onHardLimit?.(progress);
    return true;
  };
}

/**
 * Selected assets are complete once every row that their metadata counts has arrived, so the request that would only
 * bring an empty page is left out. Any other row, or a phase that did not start at its first one, is read to the end
 * as usual. The assets are verified in either case.
 */
export function createExactDataEnd(manifest: GraphScopedDurableManifestPlan): (progress: SyncPageProgress) => 'complete' | false {
  const missing = new Map(manifestGraphsAfter(manifest, 0).map(({ graph, rows }) => [graph, rows]));
  let asCounted = true;
  return ({ resumedFromOffset, nextOffset, pageQuads }) => {
    for (const { graph } of pageQuads) {
      const left = missing.get(graph);
      if (left === undefined) asCounted = false;
      else if (left === 1) missing.delete(graph);
      else missing.set(graph, left - 1);
    }
    return asCounted && missing.size === 0 && resumedFromOffset === 0 && nextOffset === manifest.manifestRowCount ? 'complete' : false;
  };
}
