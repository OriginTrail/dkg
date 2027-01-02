import type { QueryResult, SelectResult } from '../triple-store.js';
import type { StoreOperation } from '../store-operation-outcome.js';
import { decodeSparqlJsonQueryResult } from '../sparql-json-query-result.js';
import { readSparqlTsvRows, type SparqlRowSink } from '../sparql-tsv-query-result.js';
import { SparqlHttpResponseError } from './sparql-http-response-error.js';
import {
  assertManagedOxigraphSparqlResponseComplete,
  readSparqlResponseText,
} from './sparql-response-policy.js';

export type SparqlQueryResponseMode = 'ask-json' | 'select-json' | 'select-tsv';

export function sparqlQueryResponseAccept(mode: SparqlQueryResponseMode): string {
  return mode === 'select-tsv' ? 'text/tab-separated-values' : 'application/sparql-results+json';
}

export interface SparqlQueryResponseOptions {
  readonly mode: SparqlQueryResponseMode;
  readonly managedOxigraph: boolean;
  readonly maxResponseBytes?: number;
  readonly operation: StoreOperation;
}

/** Own response-format negotiation and decoding outside the oversized adapter. */
export async function decodeSparqlHttpQueryResponse(
  response: Response,
  options: SparqlQueryResponseOptions,
): Promise<QueryResult> {
  if (!response.ok) {
    const text = await readSparqlResponseText(response, {
      maxResponseBytes: options.maxResponseBytes,
      managedOxigraph: options.managedOxigraph,
      operation: options.operation,
      tolerateReadFailure: true,
    });
    throw new SparqlHttpResponseError('query', response.status, text.slice(0, 300));
  }

  if (options.mode === 'select-tsv') {
    return decodeSparqlSelectResponse(response, { ...options, fallback: 'tsv' });
  }
  const text = await readSparqlResponseText(response, options);
  return decodeSparqlJsonQueryResult(text, options.mode === 'ask-json' ? 'ask' : 'select');
}

export interface SparqlSelectResponseOptions extends Omit<SparqlQueryResponseOptions, 'mode'> {
  /** Managed Oxigraph defaults to TSV; Blazegraph proxies without a TSV header retain JSON. */
  readonly fallback: 'tsv' | 'json';
}

/**
 * Deliver validated bindings in response order and return the projection.
 * A later parse error invalidates all delivered rows. JSON fallback is buffered.
 */
export async function readSparqlSelectRows(
  response: Response,
  options: SparqlSelectResponseOptions,
  consume: SparqlRowSink,
): Promise<string[] | undefined> {
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  const tsv = options.fallback === 'tsv'
    ? !contentType.includes('json')
    : contentType.includes('text/tab-separated-values');
  if (tsv) {
    return readSparqlTsvRows(response, {
      maxResponseBytes: options.maxResponseBytes,
      yieldBetweenChunks: options.operation === 'listGraphs',
    }, consume, options.managedOxigraph
      ? line => assertManagedOxigraphSparqlResponseComplete(line, options.operation)
      : undefined);
  }
  const result = decodeSparqlJsonQueryResult(await readSparqlResponseText(response, options), 'select');
  if (result.type !== 'bindings') throw new Error('Expected SELECT bindings');
  for (const binding of result.bindings) consume(binding);
  return result.variables;
}

export async function decodeSparqlSelectResponse(
  response: Response,
  options: SparqlSelectResponseOptions,
): Promise<SelectResult> {
  const bindings: SelectResult['bindings'] = [];
  const variables = await readSparqlSelectRows(response, options, row => bindings.push(row));
  return Object.freeze({ type: 'bindings', bindings, variables });
}
