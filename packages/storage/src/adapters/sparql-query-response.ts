import type { QueryResult, SelectResult } from '../triple-store.js';
import type { StoreOperation } from '../store-operation-outcome.js';
import { decodeSparqlJsonQueryResult } from '../sparql-json-query-result.js';
import { decodeSparqlTsvSelectResponse, readSparqlTsvRows, type SparqlRowSink } from '../sparql-tsv-query-result.js';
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
export async function decodeSparqlSelectResponse(
  response: Response, options: SparqlSelectResponseOptions,
): Promise<SelectResult> {
  return selectReader(response, options).collect();
}

/** Deliver rows in wire order and return the projection. Discard partial output on error. */
export async function readSparqlSelectRows(
  response: Response, options: SparqlSelectResponseOptions, consume: SparqlRowSink,
): Promise<string[] | undefined> {
  return selectReader(response, options).readRows(consume);
}

interface SelectReader {
  collect(): Promise<SelectResult>;
  readRows(consume: SparqlRowSink): Promise<string[] | undefined>;
}

/** Bind both operations to one negotiated format. Each response is read once. */
function selectReader(response: Response, options: SparqlSelectResponseOptions): SelectReader {
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  const tsv = options.fallback === 'tsv'
    ? !contentType.includes('json')
    : contentType.includes('text/tab-separated-values');
  if (tsv) {
    const limits = { maxResponseBytes: options.maxResponseBytes, yieldBetweenChunks: options.operation === 'listGraphs' };
    const inspect = options.managedOxigraph
      ? (line: string) => assertManagedOxigraphSparqlResponseComplete(line, options.operation)
      : undefined;
    return {
      collect: () => decodeSparqlTsvSelectResponse(response, limits, inspect),
      readRows: consume => readSparqlTsvRows(response, limits, consume, inspect),
    };
  }
  const collect = async () => decodeSparqlJsonQueryResult(await readSparqlResponseText(response, options), 'select');
  return {
    collect,
    async readRows(consume) {
      const result = await collect();
      for (const binding of result.bindings) consume(binding);
      return result.variables;
    },
  };
}
