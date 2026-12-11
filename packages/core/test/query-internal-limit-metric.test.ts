import { afterEach, expect, it, vi } from 'vitest';
import { getMetrics } from '../src/telemetry-api.js';
import { recordStoreInternalLimit, QUERY_CATALOG_LIMIT_NAME, STORE_GRAPH_CATALOG_LIMIT_NAME } from '../src/query-internal-limit-metric.js';

afterEach(() => vi.restoreAllMocks());
it('bounds labels from both packages and tolerates a failed metric sink', () => {
  const add = vi.spyOn(getMetrics().queryInternalLimitTotal, 'add').mockImplementation(() => {});
  for (const name of [QUERY_CATALOG_LIMIT_NAME, STORE_GRAPH_CATALOG_LIMIT_NAME, 'unbounded-caller-value']) recordStoreInternalLimit(name);
  expect(add.mock.calls).toEqual([[1, { limit: QUERY_CATALOG_LIMIT_NAME }], [1, { limit: STORE_GRAPH_CATALOG_LIMIT_NAME }], [1, { limit: 'other' }]]);
  add.mockImplementation(() => { throw new Error('metric sink unavailable'); });
  expect(() => recordStoreInternalLimit(QUERY_CATALOG_LIMIT_NAME)).not.toThrow();
});
