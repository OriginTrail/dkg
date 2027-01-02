// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, contextGraphDataUri, escapeSparqlLiteral, parseReadGraphIri } from '@origintrail-official/dkg-core';
import { BLAZEGRAPH_GRAPH_LIST_QUERY } from '../adapters/blazegraph-graph-list.js';
import { BlazegraphStore } from '../adapters/blazegraph.js';
import { nonEmptyNamedGraphEnumerationPattern } from '../adapters/graph-enumeration-query.js';
import { readCompleteGraphCatalog } from '../graph-catalog-internal-limit.js';
import { hasScopedGraphPrefixRead } from '../graph-inventory-materialization.js';
import { findTripleStoreCapability, type QueryOptions, type TripleStore } from '../triple-store.js';

export function isBlazegraph(target: TripleStore): boolean {
  return findTripleStoreCapability(target, (candidate): candidate is BlazegraphStore => candidate instanceof BlazegraphStore) !== null;
}

/**
 * The query that lists the context graph's graphs that hold a quad: its root
 * graph and the graphs under `root/`, not those of a context graph whose ID
 * extends this one. It takes the form the store's adapter lists its graphs
 * with, so that the store itself narrows the list. Blazegraph applies that
 * narrowing to the graph names of its quads, but not to its named-graph
 * enumeration, which the other adapters read.
 */
export function memberGraphListingQuery(target: TripleStore, root: string): string {
  const blazegraph = isBlazegraph(target);
  const under = `FILTER(?g = <${assertSafeIri(root)}> || STRSTARTS(STR(?g), "${escapeSparqlLiteral(`${root}/`)}"))`;
  if (blazegraph) {
    // Materialize distinct graph names before filtering. Filtering the quad pattern
    // directly prevents Blazegraph from using its fast distinct graph enumeration.
    return `SELECT ?g WITH { ${BLAZEGRAPH_GRAPH_LIST_QUERY} } AS %names WHERE { INCLUDE %names . ${under} }`;
  }
  return `SELECT ?g WHERE { ${nonEmptyNamedGraphEnumerationPattern('g')} ${under} }`;
}

export async function readMemberGraphNames(
  reader: Pick<TripleStore, 'query'>, listing: string, options: QueryOptions,
): Promise<string[] | undefined> {
  const result = await readCompleteGraphCatalog(options, internal => reader.query(listing, internal));
  if (result.type !== 'bindings') return undefined;
  const graphs: string[] = [];
  for (const { g } of result.bindings) if (typeof g === 'string') graphs.push(g);
  return graphs;
}

/** A build can use prefix reads unless they would load the entire graph catalog. */
export function buildMemberListingQuery(store: TripleStore, readGraph: string): string | undefined {
  if (hasScopedGraphPrefixRead(store)) return undefined;
  const root = contextGraphDataUri(parseReadGraphIri(readGraph)!.scope.contextGraphId);
  return memberGraphListingQuery(store, root);
}
