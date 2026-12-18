// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphStorageOwnerCandidates, contextGraphDataUri, contextGraphMetaUri, contextGraphPrivateUri, contextGraphSharedMemoryMetaUri,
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
): Promise<boolean> {
  const root = contextGraphDataUri(contextGraphId);
  if (!isSafeIri(root)) return false;
  if (await store.hasGraph(root, { signal })) return true;
  const prefix = `${root}/_`;
  const graphs = store.listGraphsByPrefix
    ? await store.listGraphsByPrefix(prefix, { signal })
    : (await store.listGraphs({ signal })).filter((graph) => graph.startsWith(prefix));
  return graphs.length > 0;
}

/** Strict endpoint holdings start with the parent's explicit pointers.
 * Never enumerate unrelated graph names to infer possession. */
export async function holdsLinkedReadGraph(
  store: Pick<TripleStore, 'query' | 'hasGraph'>, id: string, signal: AbortSignal,
  isLocalRoot: (id: string) => Promise<boolean>, allowRoot: boolean,
): Promise<boolean> {
  const root = contextGraphDataUri(id);
  if (!isSafeIri(root)) return false;
  if (allowRoot && await store.hasGraph(root, { signal })) return true;
  signal.throwIfAborted();
  const evidence = await store.query(`SELECT DISTINCT ?partition WHERE {
    GRAPH <${assertSafeIri(contextGraphMetaUri(id))}> {
      { ?lifecycle <http://dkg.io/ontology/assertionGraph> ?partition }
      UNION { ?partition <http://dkg.io/ontology/memoryLayer> ?layer }
      FILTER(isIRI(?partition))
    }
  }`, { signal });
  if (evidence.type !== 'bindings') throw new Error('Partition ownership unavailable');
  for (const { partition } of evidence.bindings) {
    signal.throwIfAborted();
    if (partition && isSafeIri(partition) && contextGraphStorageOwnerCandidates(partition)?.includes(id)
      && await holdsReadPartition(id, partition, signal, isLocalRoot)
      && await store.hasGraph(partition, { signal })) return true;
  }
  return false;
}

/** Legacy stores may have independent roots even inside a reserved partition.
 * Check each possible owner, including the partition itself, before counting it. */
async function holdsReadPartition(
  id: string, graph: string, signal: AbortSignal, isLocalRoot: (id: string) => Promise<boolean>,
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
  signal.throwIfAborted();
  return true;
}
