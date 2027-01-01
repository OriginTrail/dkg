// SPDX-License-Identifier: Apache-2.0

/**
 * The member graphs a build copies, listed from the backend itself, so writes
 * through every store object over it are seen.
 */

import { assertSafeIri, compareCodePoint, contextGraphDataUri, isReadGraphPartitionIri, parseReadGraphIri } from '@origintrail-official/dkg-core';
import { assertGraphCatalogWithinInternalLimit, readCompleteGraphCatalog } from '../graph-catalog-internal-limit.js';
import { readGraphInventoryByPrefix } from '../graph-inventory-materialization.js';
import type { QueryOptions, TripleStore } from '../triple-store.js';
import { isBlazegraph, memberGraphListingQuery } from './check.js';
import { ReadGraphJobError } from './lifecycle.js';
import { matchesGraphNameTest, type GraphNameTest } from './membership.js';

/** The member graphs of a read graph, in the order a build copies them. */
export interface ReadGraphMemberGraphs {
  /** The membership's constant names, each copied in a batch of its own. */
  readonly constants: readonly string[];
  /** Every other member graph, in code-point order. */
  readonly listed: readonly string[];
}

/**
 * The names to list for a membership test: the exact IRIs it can hold and the
 * prefixes every other member starts with. `undefined` when the test has a
 * branch that no IRI or prefix bounds. A `not` only filters.
 */
export function readGraphEnumerationRoots(test: GraphNameTest): { readonly iris: readonly string[]; readonly prefixes: readonly string[] } | undefined {
  const iris = new Set<string>();
  const prefixes = new Set<string>();
  const walk = (inner: GraphNameTest): boolean => {
    switch (inner.kind) {
      case 'equals': iris.add(inner.iri); return true;
      case 'prefix':
      case 'one-segment-after':
      case 'address-after': prefixes.add(inner.prefix); return true;
      case 'any': return inner.tests.every(walk);
      // Every branch of `all` must hold, so one bounded branch bounds it.
      case 'all': return inner.tests.some((branch) => readGraphEnumerationRoots(branch) !== undefined && walk(branch));
      default: return false;
    }
  };
  if (!walk(test)) return undefined;
  const sorted = [...prefixes].sort(compareCodePoint);
  const outer = sorted.filter((prefix, index) => !sorted.slice(0, index).some((shorter) => prefix.startsWith(shorter)));
  return { iris: [...iris].filter((iri) => !outer.some((prefix) => iri.startsWith(prefix))).sort(compareCodePoint), prefixes: outer };
}

/**
 * The member graphs of `readGraph` under `membership`, listed once per job.
 * The membership's constant names come first: the root graph and the
 * shared-memory bucket can be large, so each gets a batch of its own. An
 * absent constant copies nothing.
 */
export async function listReadGraphMemberGraphs(
  store: TripleStore,
  readGraph: string,
  membership: GraphNameTest,
  options: QueryOptions,
): Promise<ReadGraphMemberGraphs> {
  const roots = readGraphEnumerationRoots(membership);
  if (!roots) throw new ReadGraphJobError(`The members of ${readGraph} cannot be listed by name`);
  const listed = new Set<string>();
  const add = (graphs: readonly string[], prefix: string) => {
    for (const graph of graphs) {
      if (graph.startsWith(prefix) && !isReadGraphPartitionIri(graph) && matchesGraphNameTest(membership, graph)) listed.add(graph);
    }
  };
  // Blazegraph filters its streamed inventory client-side. Use the backend-scoped query here
  // even through wrappers so unrelated contexts never consume this build's response budget.
  if (roots.prefixes.length > 0 && (isBlazegraph(store) || (!store.readGraphInventory && !store.listGraphsByPrefix))) {
    // Without a prefix listing, one listing of the context graph's own graphs, as a full check lists them: the whole
    // store's list can exceed its internal limit, and must not stop a build of a small context graph.
    // Under the catalog's internal ceiling, as any complete list is read.
    const root = contextGraphDataUri(parseReadGraphIri(readGraph)!.scope.contextGraphId);
    const listing = memberGraphListingQuery(store, root);
    const result = await readCompleteGraphCatalog(options, (internal) => store.query(listing, internal));
    const graphs = result.type === 'bindings' ? result.bindings.flatMap((binding) => (binding.g === undefined ? [] : [binding.g])) : [];
    assertGraphCatalogWithinInternalLimit(graphs);
    for (const prefix of roots.prefixes) add(graphs, prefix);
  } else {
    for (const prefix of roots.prefixes) add((await readGraphInventoryByPrefix(store, prefix, options)).graphs, prefix);
  }
  const constants = roots.iris.filter((iri) => matchesGraphNameTest(membership, iri));
  const unnamed = [...constants, ...listed].filter((graph) => !isSafeName(graph));
  if (unnamed.length > 0) throw new ReadGraphJobError(`${unnamed.length} member graph(s) of ${readGraph} have names no operation can carry`);
  return { constants, listed: [...listed].sort(compareCodePoint) };
}

function isSafeName(graph: string): boolean {
  try {
    assertSafeIri(graph);
    return true;
  } catch {
    return false;
  }
}
