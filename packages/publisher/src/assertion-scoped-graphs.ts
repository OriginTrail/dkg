import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { ASSERTION_NAMED_GRAPH_PREFIX, assertionOriginalGraph, assertionScopedGraphUri, assertSafeIri } from '@origintrail-official/dkg-core';

export {
  ASSERTION_NAMED_GRAPH_PREFIX,
  encodeAssertionNamedGraph,
  decodeAssertionNamedGraph,
  assertionScopedGraphUri,
  assertionOriginalGraph,
  isAssertionScopedChildGraph,
} from '@origintrail-official/dkg-core';

export type AssertionScopedGraphRootMode = 'if-present' | 'always' | 'named-only';

export async function listGraphsByPrefix(store: TripleStore, prefix: string): Promise<string[]> {
  return store.listGraphsByPrefix
    ? store.listGraphsByPrefix(prefix)
    : (await store.listGraphs()).filter((graph) => graph.startsWith(prefix));
}

export async function listAssertionScopedGraphUris(
  store: TripleStore,
  wmGraphUri: string,
  rootMode: AssertionScopedGraphRootMode = 'if-present',
): Promise<string[]> {
  const namedGraphs = (await listGraphsByPrefix(store, `${wmGraphUri}${ASSERTION_NAMED_GRAPH_PREFIX}`)).sort();
  if (rootMode === 'named-only') return namedGraphs;
  if (rootMode === 'always') return [wmGraphUri, ...namedGraphs];
  return (await store.hasGraph(wmGraphUri))
    ? [wmGraphUri, ...namedGraphs]
    : namedGraphs;
}

/** Read a physical graph with the graph term restored after CONSTRUCT. */
async function readGraphQuads(store: TripleStore, graph: string, resultGraph = graph, stored?: Quad[]): Promise<Quad[]> {
  const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } }`,
    stored ? { includeStoredTerms: true } : undefined);
  if (result.type !== 'quads') {
    if (stored) throw new Error('Cannot snapshot stored graph');
    return [];
  }
  if (stored) {
    for (const row of result.storedQuads ?? result.quads) stored.push({ ...row, graph });
  }
  return result.quads.map(quad => ({ ...quad, graph: resultGraph }));
}

/** Read the logical draft, restoring callers' default and named graph terms. */
export async function readAssertionScopedQuads(store: TripleStore, root: string, stored?: Quad[]): Promise<Quad[]> {
  const quads: Quad[] = [];
  for (const graph of await listAssertionScopedGraphUris(store, root)) {
    const originalGraph = assertionOriginalGraph(root, graph);
    quads.push(...await readGraphQuads(store, graph, originalGraph, stored));
  }
  return quads;
}

/** Hydrated data and its physical comparison rows must come from the same read. */
export async function readAssertionScopedSnapshot(store: TripleStore, root: string) {
  const stored: Quad[] = [];
  const quads = await readAssertionScopedQuads(store, root, stored);
  return { quads, stored };
}

export async function assertionScopedHasQuads(
  store: TripleStore, root: string, mode: AssertionScopedGraphRootMode = 'if-present',
): Promise<boolean> {
  for (const graph of await listAssertionScopedGraphUris(store, root, mode)) {
    const result = await store.query(`ASK { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } }`);
    if (result.type !== 'boolean') throw new Error('Missing assertion graph occupancy result');
    if (result.value) return true;
  }
  return false;
}

/** Delete logical quads and remove emptied named children, retaining the root. */
export async function deleteAssertionScopedQuads(store: TripleStore, root: string, quads: readonly Quad[]): Promise<void> {
  const byGraph = new Map<string, Quad[]>();
  for (const quad of quads) {
    const graph = assertionScopedGraphUri(root, quad.graph);
    const bucket = byGraph.get(graph) ?? [];
    bucket.push({ ...quad, graph });
    byGraph.set(graph, bucket);
  }
  for (const [graph, bucket] of byGraph) {
    await store.delete(bucket);
    if (graph !== root) {
      const result = await store.query(`ASK { GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o } }`);
      if (result.type === 'boolean' && !result.value) await store.dropGraph(graph);
    }
  }
}

/** Drop named children before the root; fence each physical mutation if required. */
export async function dropAssertionScopedGraphs(
  store: TripleStore, root: string, options: { beforeDrop?: () => Promise<void>; preserveGraph?: string } = {},
): Promise<void> {
  for (const graph of [...await listAssertionScopedGraphUris(store, root, 'named-only'), root]) {
    if (graph === options.preserveGraph) continue;
    await options.beforeDrop?.();
    await store.dropGraph(graph);
  }
}

/** Physical snapshot: logical graph restoration is only for reads, never rollback. */
export interface AssertionScopedGraphSnapshot {
  readonly root: string;
  readonly graphs: readonly string[];
  readonly quads: readonly Quad[];
}

export async function snapshotAssertionScopedGraphs(store: TripleStore, root: string): Promise<AssertionScopedGraphSnapshot> {
  // Preserve import's root-first read boundary, even when the root is empty.
  const quads = await readGraphQuads(store, root);
  const graphs = await listAssertionScopedGraphUris(store, root, 'always');
  for (const graph of graphs) {
    if (graph !== root) quads.push(...await readGraphQuads(store, graph));
  }
  return { root, graphs, quads };
}

export async function restoreAssertionScopedGraphSnapshot(
  store: TripleStore, snapshot: AssertionScopedGraphSnapshot, selectedGraphs?: ReadonlySet<string>,
): Promise<void> {
  const quads = snapshot.quads.filter(quad => selectedGraphs === undefined || selectedGraphs.has(quad.graph));
  if (quads.length > 0) await store.insert(quads);
}

export interface AssertionScopedGraphReplacement {
  drop(): Promise<void>;
  restoreDropped(): Promise<void>;
}

/**
 * Own import replacement's partial-drop bookkeeping. Restore only successful
 * drops; a failed drop leaves that graph's old contents intact under the store
 * contract. Metadata compensation and the final multi-graph insert stay with
 * the caller, which already holds the assertion's mutation lock.
 */
export function createAssertionScopedGraphReplacement(
  store: TripleStore, snapshot: AssertionScopedGraphSnapshot,
): AssertionScopedGraphReplacement {
  const dropped = new Set<string>();
  const children = snapshot.graphs.filter(graph => graph !== snapshot.root).sort((a, b) => a.localeCompare(b));
  return {
    async drop() {
      for (const graph of [...children, snapshot.root]) {
        await store.dropGraph(graph);
        dropped.add(graph);
      }
    },
    restoreDropped: () => restoreAssertionScopedGraphSnapshot(store, snapshot, dropped),
  };
}
