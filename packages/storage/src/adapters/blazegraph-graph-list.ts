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

/** Hand off each validated graph name in wire order, without retaining the decoded rows. */
export async function decodeBlazegraphGraphList(
  response: Response,
  deadline: AdmittedReadDeadline,
  maxResponseBytes: number | undefined,
  consume: (graph: string) => void,
): Promise<void> {
  await deadline.waitFor(decodeSparqlSelectResponse(response, {
    fallback: 'json', managedOxigraph: false, operation: 'listGraphs', maxResponseBytes,
    consumeBinding: row => consume(row.g),
  }));
}

/** Account for every visible graph, but keep only names in the requested prefix. */
export class BlazegraphInventory {
  private readonly complete = new GraphCatalogSize();
  private readonly kept = new GraphCatalogSize();
  private readonly graphs: string[] = [];

  constructor(private readonly prefix: string | undefined) {}

  consume(graph: string): void {
    const bytes = graphCatalogEntryBytes(graph);
    this.complete.add(bytes);
    if (this.prefix !== undefined && !graph.startsWith(this.prefix)) return;
    this.kept.add(bytes);
    this.graphs.push(graph);
  }

  finish(options?: QueryOptions) {
    assertMeasuredGraphCatalogWithinInternalLimit(this.complete.bytes);
    return boundGraphInventory({ graphs: this.graphs, materializedBytes: this.kept.bytes }, options);
  }
}
