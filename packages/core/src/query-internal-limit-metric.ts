import { getMetrics } from './telemetry-api.js';

export const STORE_GRAPH_CATALOG_LIMIT_NAME = 'STORE_GRAPH_CATALOG_MAX_BYTES';
export const QUERY_CATALOG_LIMIT_NAME = 'QUERY_CATALOG_MAX_RESPONSE_BYTES';
const KNOWN_LIMIT_NAMES: ReadonlySet<string> = new Set([STORE_GRAPH_CATALOG_LIMIT_NAME, QUERY_CATALOG_LIMIT_NAME]);

/** Count one node-side limit hit with a bounded label; telemetry cannot affect the read. */
export function recordStoreInternalLimit(limitName: string): void {
  try {
    getMetrics().queryInternalLimitTotal.add(1, { limit: KNOWN_LIMIT_NAMES.has(limitName) ? limitName : 'other' });
  } catch { /* A telemetry failure must never change the read's outcome. */ }
}
