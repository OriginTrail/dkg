import type { AdmittedReadDeadline } from '../admitted-read-cancellation.js';
import { readSparqlSelectRows } from './sparql-query-response.js';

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
  await deadline.waitFor(readSparqlSelectRows(response, {
    fallback: 'json', managedOxigraph: false, operation: 'listGraphs', maxResponseBytes,
  }, row => consume(row.g)));
}
