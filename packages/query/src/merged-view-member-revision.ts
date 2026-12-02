// SPDX-License-Identifier: Apache-2.0
import { CURRENT_READ_GRAPH_VERSIONS, readStoredReadGraphSnapshot, servingReadGraphGeneration } from '@origintrail-official/dkg-storage';
import type { StoreReadLane } from './query-store-read-context.js';
import type { MergedViewDatasetPlan, ViewReadGraphs } from './view-dataset-plan.js';

/** Always consult storage: the mirror cannot observe another process's membership or lifecycle writes. */
export async function mergedViewMemberRevision(plan: MergedViewDatasetPlan, source: ViewReadGraphs, reads: StoreReadLane): Promise<string | undefined> {
  const snapshot = await readStoredReadGraphSnapshot(plan.readGraph, sparql => reads.query(sparql));
  const row = snapshot?.row;
  return snapshot?.damaged === false && servingReadGraphGeneration(row, source.versions ?? CURRENT_READ_GRAPH_VERSIONS) === plan.generation
    ? JSON.stringify(row!.memberRevision) : undefined;
}
