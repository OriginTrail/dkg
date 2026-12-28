// SPDX-License-Identifier: Apache-2.0
import { contextGraphDataGraphUri, foreignSubGraphOwner, type KeepsContextGraphId } from '@origintrail-official/dkg-core';
import type { SubGraphNameMemo } from './graph-plan.js';

/**
 * Whether a stored graph under a context graph's name is that context graph's own: a graph with a
 * longer kept id owns the graphs under its name and answers for them itself
 * (`context-graph-name-owner.ts` in core). Decided from memory. Without `keeps` every graph counts.
 */
export function ownsStoredGraph(contextGraphId: string, graph: string, keeps: KeepsContextGraphId | undefined): boolean {
  if (keeps === undefined) return true;
  const prefix = `${contextGraphDataGraphUri(contextGraphId)}/`;
  return !graph.startsWith(prefix) || foreignSubGraphOwner(contextGraphId, graph.slice(prefix.length), keeps) === undefined;
}

/** A memo of a context graph's sub-graph names, without the names that another kept context graph owns by now. */
export function ownSubGraphNameMemo(memo: SubGraphNameMemo, keeps: KeepsContextGraphId | undefined): SubGraphNameMemo {
  if (keeps === undefined) return memo;
  return {
    get: async (contextGraphId, options) => (await memo.get(contextGraphId, options))
      .filter(name => foreignSubGraphOwner(contextGraphId, name, keeps) === undefined),
  };
}
