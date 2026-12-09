// SPDX-License-Identifier: Apache-2.0
import { contextGraphDataUri } from './constants.js';
import type { GetView } from './memory-model.js';

/** Pure graph selection shared by ordinary views and materialized read graphs. */
export interface MemoryViewGraphSelection {
  readonly graphs: string[];
  readonly graphPrefixes: string[];
  readonly oneSegmentPrefixes: string[];
}

/** Registry validation stays with the caller; order and duplicate handling are preserved. */
export function memoryViewPartitions(
  subGraphName: string | undefined,
  registeredSubGraphs: Iterable<string>,
  fanOut = true,
): (string | undefined)[] {
  return subGraphName ? [subGraphName] : [undefined, ...(fanOut ? registeredSubGraphs : [])];
}

/** VM/SWM families, registered partition fan-out, and whole-CG per-chain-id data. */
export function sharedViewGraphSelection(
  view: Exclude<GetView, 'working-memory'>,
  contextGraphId: string,
  partitions: readonly (string | undefined)[],
): MemoryViewGraphSelection {
  const root = contextGraphDataUri(contextGraphId);
  const bases = partitions.map(sub => sub ? `${root}/${sub}` : root);
  return {
    graphs: bases.map(base => view === 'verifiable-memory' ? base : `${base}/_shared_memory`),
    graphPrefixes: bases.map(base => `${base}/${view === 'verifiable-memory' ? '_verifiable_memory' : '_shared_memory'}/`),
    oneSegmentPrefixes: view === 'verifiable-memory' && partitions.includes(undefined) ? [`${root}/context/`] : [],
  };
}

/** These exclusions apply to discovered prefixes, not the route's exact graph names. */
export const MEMORY_VIEW_DISCOVERY_EXCLUDED_TEXT = ['/_meta', '/staging/'] as const;

export function memoryViewDiscoveredGraph(graph: string, prefix: string, oneSegment = false): boolean {
  if (!graph.startsWith(prefix) || MEMORY_VIEW_DISCOVERY_EXCLUDED_TEXT.some(text => graph.includes(text))) return false;
  const rest = graph.slice(prefix.length);
  return !oneSegment || (rest.length > 0 && !rest.includes('/'));
}

/** Exact root plus descendants, shared by query fences and rendered membership tests. */
export function contextGraphRootSelection(roots: Iterable<string>): (
  { readonly kind: 'equals'; readonly iri: string } | { readonly kind: 'prefix'; readonly prefix: string }
)[] {
  return [...roots].flatMap(root => [
    { kind: 'equals' as const, iri: root }, { kind: 'prefix' as const, prefix: `${root}/` },
  ]);
}

/** A parent's authorization never grants any graph under a registered child's root. */
export function graphBelongsToContextGraphRoots(graph: string, roots: Iterable<string>): boolean {
  return contextGraphRootSelection(roots).some(test => test.kind === 'equals'
    ? graph === test.iri : graph.startsWith(test.prefix));
}
