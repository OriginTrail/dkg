// SPDX-License-Identifier: Apache-2.0
import { CURRENT_READ_GRAPH_VERSIONS, parseReadGraphStateRows, readGraphStateRowQuery, servingReadGraphGeneration } from '@origintrail-official/dkg-storage';
import type { StoreReadLane } from './query-store-read-context.js';
import type { MergedViewDatasetPlan, ViewReadGraphs } from './view-dataset-plan.js';

/** Always consult storage: the mirror cannot observe another process's membership or lifecycle writes. */
export async function mergedViewMemberRevision(plan: MergedViewDatasetPlan, source: ViewReadGraphs, reads: StoreReadLane): Promise<string | undefined> {
  const result = await reads.query(readGraphStateRowQuery(plan.readGraph));
  if (result.type !== 'bindings') return undefined;
  const { rows, damaged } = parseReadGraphStateRows(result.bindings);
  const row = rows.find(candidate => candidate.readGraph === plan.readGraph);
  return damaged.length === 0 && servingReadGraphGeneration(row, source.versions ?? CURRENT_READ_GRAPH_VERSIONS) === plan.generation
    ? JSON.stringify([row!.memberRevision, row!.memberRevisionWitnesses]) : undefined;
}

export function memberInventoryReads(reads: StoreReadLane, plan: MergedViewDatasetPlan, revision: string): StoreReadLane {
  return { ...reads, listGraphsByPrefix: prefix => reads.listGraphsByPrefix(prefix,
    { key: plan.readGraph, revision: `${plan.generation}:${revision}` }) };
}
