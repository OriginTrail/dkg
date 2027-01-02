import type { QueryResult, SelectResult } from '../triple-store.js';
import type { StoreOperation } from '../store-operation-outcome.js';
import { decodeSparqlJsonQueryResult } from '../sparql-json-query-result.js';
import { decodeSparqlTsvSelectResponse, readSparqlTsvRows, type SparqlRowSink, type SparqlTsvResponseOptions } from '../sparql-tsv-query-result.js';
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

/** Return the decoder's own result, including the original bindings array for JSON. */
export function decodeSparqlSelectResponse(
  response: Response, options: SparqlSelectResponseOptions,
): Promise<SelectResult> {
  return dispatchSelect(response, options, {
    tsv: (limits, inspect) => decodeSparqlTsvSelectResponse(response, limits, inspect),
    json: result => result,
  });
}

/** Deliver rows in wire order and return the projection. Discard partial output on error. */
export function readSparqlSelectRows(
  response: Response, options: SparqlSelectResponseOptions, consume: SparqlRowSink,
): Promise<string[] | undefined> {
  return dispatchSelect<string[] | undefined>(response, options, {
    tsv: (limits, inspect) => readSparqlTsvRows(response, limits, consume, inspect),
    json(result) {
      for (const binding of result.bindings) consume(binding);
      return result.variables;
    },
  });
}

async function dispatchSelect<T>(
  response: Response,
  options: SparqlSelectResponseOptions,
  handle: {
    tsv(limits: SparqlTsvResponseOptions, inspect?: (line: string) => void): Promise<T>;
    json(result: SelectResult): T;
  },
): Promise<T> {
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  const tsv = options.fallback === 'tsv'
    ? !contentType.includes('json')
    : contentType.includes('text/tab-separated-values');
  if (tsv) {
    const limits = { maxResponseBytes: options.maxResponseBytes, yieldBetweenChunks: options.operation === 'listGraphs' };
    const inspect = options.managedOxigraph
      ? (line: string) => assertManagedOxigraphSparqlResponseComplete(line, options.operation)
      : undefined;
    return handle.tsv(limits, inspect);
  }
  const result = decodeSparqlJsonQueryResult(await readSparqlResponseText(response, options), 'select');
  if (result.type !== 'bindings') throw new Error('Expected SELECT bindings');
  return handle.json(result);
}
