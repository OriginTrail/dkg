// SPDX-License-Identifier: Apache-2.0
import type { GetView } from '@origintrail-official/dkg-core';
import type { QueryOptions, QueryResult } from './query-engine.js';
import type { QueryStoreReadContext } from './query-store-read-context.js';
import type { PreparedGraphScope } from './sparql-graph-scope.js';
import { classifyMeteredQuery, meterQueryScope } from './query-scope-meters.js';
import {
  isViewDatasetPlanCurrent, mergedViewDatasetPlan, ViewNotReadyError,
  type MergedViewDatasetPlan, type ViewReadGraphs,
} from './view-dataset-plan.js';
import { VIEW_SEMANTICS_DELTA_SOURCE, type ViewSemanticsDeltaSampler } from './view-semantics-delta.js';

type ViewOptions = QueryOptions & { contextGraphId: string; view: GetView };
interface SampleExecutors {
  readonly sampler?: ViewSemanticsDeltaSampler;
  readonly readGraphs?: ViewReadGraphs;
  readonly createReads: (options: ViewOptions) => QueryStoreReadContext;
  readonly perAsset: (options: ViewOptions, reads: QueryStoreReadContext) => Promise<QueryResult>;
  readonly merged: (plan: MergedViewDatasetPlan, options: ViewOptions, reads: QueryStoreReadContext) => Promise<QueryResult | undefined>;
}

/** Sample an already-validated query directly, with fresh reads and the captured read-graph plan. */
export function offerViewSemanticsSample(scope: PreparedGraphScope, options: ViewOptions, executors: SampleExecutors): void {
  const { sampler, readGraphs } = executors;
  if (!sampler || !readGraphs) return;
  const plan = mergedViewDatasetPlan(options.view, options.contextGraphId, options, readGraphs);
  if (!plan) return;
  sampler.offer({
    contextGraphId: options.contextGraphId, view: options.view, sparql: scope.source,
    run: (semantics, signal) => meterQueryScope(async () => {
      // Neither the caller's signal nor its consumed materialization budget belongs to the sample.
      const sampleOptions: ViewOptions = { ...options, semantics, signal, materializationBudget: undefined,
        source: VIEW_SEMANTICS_DELTA_SOURCE, priority: 'background' };
      classifyMeteredQuery(scope, { kind: 'view', options: sampleOptions }, sampleOptions);
      const reads = executors.createReads(sampleOptions);
      if (semantics === 'per-asset') return executors.perAsset(sampleOptions, reads);
      // Kept-but-not-serving graphs are eligible here. A changed sample is dropped, never replanned.
      const result = await executors.merged(plan, sampleOptions, reads);
      if (!result || !isViewDatasetPlanCurrent(plan, readGraphs)) throw new ViewNotReadyError();
      return { ...result, semantics: 'merged' };
    }),
    isCurrent: () => isViewDatasetPlanCurrent(plan, readGraphs),
    withWriteLock: readGraphs.withWriteLock ? work => readGraphs.withWriteLock!(plan.readGraph, work) : undefined,
  });
}
