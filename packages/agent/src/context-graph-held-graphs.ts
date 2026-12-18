// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphDataUri, contextGraphMetaUri, contextGraphPrivateUri, contextGraphSharedMemoryMetaUri,
  contextGraphRulesUri, contextGraphCatalogUri, isSafeIri, assertSafeIri, validateSubGraphName, MemoryLayer, memoryLayerSlug,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/**
 * Whether the store holds any graph of a context graph: its root graph, or any graph in one of its
 * reserved partitions (`<root>/_…`), such as its asset graphs, `_meta` or read graphs. No context
 * graph id has a segment that starts with "_", so a reserved partition belongs to this context graph
 * alone. Other graphs under `<root>/` are not counted: a child context graph may own them, with
 * names that match this context graph's own layouts exactly (a child `<id>/context/7` and the
 * per-context-ID graph `<root>/context/7` are one IRI). An id that cannot be written as an IRI
 * holds nothing.
 */
export async function holdsContextGraphGraphs(
  store: Pick<TripleStore, 'hasGraph' | 'listGraphs' | 'listGraphsByPrefix'>,
  contextGraphId: string,
  signal?: AbortSignal,
  acceptPartition?: (graph: string) => Promise<boolean>,
  allowRoot = true,
): Promise<boolean> {
  const root = contextGraphDataUri(contextGraphId);
  if (!isSafeIri(root)) return false;
  if (allowRoot && await store.hasGraph(root, { signal })) return true;
  // Strict callers can also prove a named subgraph partition using a
  // lifecycle pointer in this parent's metadata. Legacy reads stay narrow.
  const prefix = acceptPartition ? `${root}/` : `${root}/_`;
  const graphs = store.listGraphsByPrefix
    ? await store.listGraphsByPrefix(prefix, { signal })
    : (await store.listGraphs({ signal })).filter((graph) => graph.startsWith(prefix));
  if (!acceptPartition) return graphs.length > 0;
  for (const graph of graphs) {
    signal?.throwIfAborted();
    if (graph.startsWith(prefix) && await acceptPartition(graph)) return true;
  }
  return false;
}

/** Legacy stores may have independent roots even inside a reserved partition.
 * Check each possible owner, including the partition itself, before counting it. */
export async function holdsReadPartition(
  id: string, graph: string, signal: AbortSignal, isLocalRoot: (id: string) => Promise<boolean>,
  store: Pick<TripleStore, 'query'>,
): Promise<boolean> {
  const prefix = contextGraphDataUri(id) + '/';
  if (!graph.startsWith(prefix)) return false;
  const path = graph.slice(prefix.length).split('/');
  const named = path.length >= 2 && path.length <= 4 && validateSubGraphName(path[0]).valid;
  const partition = named ? path.slice(1) : path;
  const [layer, identity, number] = partition;
  const vm = memoryLayerSlug(MemoryLayer.VerifiableMemory);
  const swm = memoryLayerSlug(MemoryLayer.SharedWorkingMemory);
  const known = [contextGraphMetaUri(id), contextGraphPrivateUri(id), contextGraphSharedMemoryMetaUri(id),
    contextGraphRulesUri(id), contextGraphCatalogUri(id)];
  if (!known.includes(graph)) {
    if (![vm, swm, memoryLayerSlug(MemoryLayer.WorkingMemory)].includes(layer)) return false;
    if (partition.length > 3 || partition.includes('') || (layer === swm && identity === 'staging')) return false;
    // A bare bucket, a legacy one-segment graph (including its metadata), or a per-KA graph.
    if (partition.length === 3 && (named || number !== '_meta') && !/^\d+$/.test(number)) return false;
  }
  let owner = id;
  for (const segment of path) {
    signal.throwIfAborted();
    owner += '/' + segment;
    if (await isLocalRoot(owner)) return false;
  }
  // An undeclared legacy root and a partition can share the very same
  // URI. Require an explicit link from the requested graph's metadata.
  signal.throwIfAborted();
  if (!isSafeIri(graph)) return false;
  const evidence = await store.query(`ASK { GRAPH <${assertSafeIri(contextGraphMetaUri(id))}> {
    { ?lifecycle <http://dkg.io/ontology/assertionGraph> <${assertSafeIri(graph)}> }
    UNION { <${graph}> <http://dkg.io/ontology/memoryLayer> ?layer }
  } }`, { signal });
  if (evidence.type !== 'boolean') throw new Error('Partition ownership unavailable');
  return evidence.value;
}
