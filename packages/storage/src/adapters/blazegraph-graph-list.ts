import { assertMeasuredGraphCatalogWithinInternalLimit } from '../graph-catalog-internal-limit.js';
import { graphCatalogEntryBytes, GraphCatalogSize } from '../graph-catalog-response-limit.js';
import { boundGraphInventory } from '../graph-inventory-materialization.js';
import type { QueryOptions } from '../triple-store.js';
import type { AdmittedReadDeadline } from '../admitted-read-cancellation.js';
import { decodeSparqlSelectResponse } from './sparql-query-response.js';

/**
 * Blazegraph's complete graph list. The store answers the graph-list query in
 * SPARQL TSV, one graph per line, and the answer is decoded as a stream: chunk
 * by chunk, letting the rest of the process run between chunks, without first
 * holding the whole body as one string or JSON tree. The response byte limit
 * applies while it streams. An answer that does not declare TSV, as a proxy or
 * a test double may send, keeps the buffered JSON decode.
 */
export const BLAZEGRAPH_GRAPH_LIST_QUERY = 'SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }';
export const GRAPH_LIST_ACCEPT = 'text/tab-separated-values';

/** The graphs of a graph-list answer that `visible` admits, in the order the store sent them. */
export async function decodeBlazegraphGraphList(
  response: Response,
  deadline: AdmittedReadDeadline,
  maxResponseBytes: number | undefined,
  visible: (graph: string) => boolean,
): Promise<string[]> {
  const result = await deadline.waitFor(decodeSparqlSelectResponse(response, {
    fallback: 'json', managedOxigraph: false, operation: 'listGraphs', maxResponseBytes,
    keepBinding: row => visible(row.g),
  }));
  return result.type === 'bindings' ? result.bindings.map((binding) => binding.g) : [];
}

/** Keep the fast DISTINCT query and fresh external visibility, but release nonmatching TSV rows immediately. */
export async function blazegraphInventory(
  prefix: string | undefined,
  options: QueryOptions | undefined,
  read: (visible: (graph: string) => boolean) => Promise<string[]>,
  visible: (graph: string) => boolean,
) {
  const complete = new GraphCatalogSize();
  const kept = new GraphCatalogSize();
  const graphs = await read(graph => {
    if (!visible(graph)) return false;
    const bytes = graphCatalogEntryBytes(graph);
    complete.add(bytes);
    if (prefix !== undefined && !graph.startsWith(prefix)) return false;
    kept.add(bytes);
    return true;
  });
  assertMeasuredGraphCatalogWithinInternalLimit(complete.bytes);
  return boundGraphInventory({ graphs, materializedBytes: kept.bytes }, options);
}
