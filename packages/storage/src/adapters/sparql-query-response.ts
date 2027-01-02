import type { QueryResult } from '../triple-store.js';
import type { StoreOperation } from '../store-operation-outcome.js';
import { decodeSparqlJsonQueryResult } from '../sparql-json-query-result.js';
import { consumeSparqlTsvSelectResponse, decodeSparqlTsvSelectResponse, type SparqlRowSink } from '../sparql-tsv-query-result.js';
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

function tsvSettings(response: Response, options: SparqlSelectResponseOptions) {
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  const tsv = options.fallback === 'tsv'
    ? !contentType.includes('json')
    : contentType.includes('text/tab-separated-values');
  if (!tsv) return undefined;
  return {
    options: { maxResponseBytes: options.maxResponseBytes, yieldBetweenChunks: options.operation === 'listGraphs' },
    inspectLine: options.managedOxigraph
      ? (line: string) => assertManagedOxigraphSparqlResponseComplete(line, options.operation)
      : undefined,
  };
}

async function readJsonSelect(response: Response, options: SparqlSelectResponseOptions) {
  return decodeSparqlJsonQueryResult(await readSparqlResponseText(response, options), 'select');
}

/** Decode a successful SELECT body with the adapter's explicit format fallback. */
export async function decodeSparqlSelectResponse(
  response: Response,
  options: SparqlSelectResponseOptions,
): Promise<QueryResult> {
  const tsv = tsvSettings(response, options);
  if (tsv) return decodeSparqlTsvSelectResponse(response, tsv.options, tsv.inspectLine);
  return readJsonSelect(response, options);
}

/** Consume rows in wire order, streaming TSV and using the buffered JSON fallback. */
export async function consumeSparqlSelectResponse(
  response: Response,
  options: SparqlSelectResponseOptions,
  consume: SparqlRowSink,
): Promise<void> {
  const tsv = tsvSettings(response, options);
  if (tsv) return consumeSparqlTsvSelectResponse(response, tsv.options, consume, tsv.inspectLine);
  const result = await readJsonSelect(response, options);
  if (result.type === 'bindings') for (const binding of result.bindings) consume(binding);
}
