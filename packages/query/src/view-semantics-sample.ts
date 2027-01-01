// SPDX-License-Identifier: Apache-2.0
import type { GetView } from '@origintrail-official/dkg-core';
import type { QueryOptions, QueryResult } from './query-engine.js';
import type { PreparedGraphScope } from './sparql-graph-scope.js';
import { classifyMeteredQuery, meterQueryScope } from './query-scope-meters.js';
import {
  isViewDatasetPlanCurrent, mergedViewDatasetPlan, ViewNotReadyError,
  type MergedViewDatasetPlan, type ViewReadGraphs,
} from './view-dataset-plan.js';
import { VIEW_SEMANTICS_DELTA_SOURCE, type ViewSemanticsDeltaSampler } from './view-semantics-delta.js';

type ViewOptions = QueryOptions & { contextGraphId: string; view: GetView };
type SampleRun = (plan: MergedViewDatasetPlan, options: ViewOptions) => Promise<QueryResult | undefined>;

/** Sample the captured plan. The engine owns both executions and their read budgets. */
export function offerViewSemanticsSample(
  scope: PreparedGraphScope, options: ViewOptions, sampler: ViewSemanticsDeltaSampler | undefined,
  readGraphs: ViewReadGraphs | undefined, run: SampleRun,
): void {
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
      const result = await run(plan, sampleOptions);
      if (semantics === 'per-asset' && result) return result;
      if (!result || !isViewDatasetPlanCurrent(plan, readGraphs)) throw new ViewNotReadyError();
      return { ...result, semantics: 'merged' };
    }),
    isCurrent: () => isViewDatasetPlanCurrent(plan, readGraphs),
    withWriteLock: readGraphs.withWriteLock ? work => readGraphs.withWriteLock!(plan.readGraph, work) : undefined,
  });
}
