import { describe, expect, it, vi } from 'vitest';
import {
  BlazegraphStore, OxigraphStore, readExactGraph, readExactGraphWithDiscoveredCount, SparqlHttpStore,
  type QueryOptions, type QueryResult, type TripleStore,
} from '../src/index.js';
import { startOxigraphSparqlEndpoint } from './helpers/oxigraph-sparql-endpoint.js';

const graph = 'urn:test:single-read';
const row = { s: 'urn:s', p: 'urn:p', o: '"value"' };

describe('bounded exact graph verification', () => {
  function fixture(rows: Record<string, string>[], count = rows.length) {
    const store = new BlazegraphStore('http://store.test/query');
    const query = vi.spyOn(store, 'query').mockImplementation(async (sparql): Promise<QueryResult> => {
      if (sparql.includes('COUNT(*)')) return { type: 'bindings', bindings: [{ count: String(count) }] };
      return { type: 'bindings', bindings: rows };
    });
    return { store, query };
  }

  it('verifies a bounded payload then checks the live count without a preflight scan', async () => {
    const { store, query } = fixture([row]);
    await expect(readExactGraph(store, graph, { expectedQuadCount: 1, profile: 'bounded-single-result' }))
      .resolves.toEqual([{ subject: row.s, predicate: row.p, object: row.o, graph }]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]![0]).toContain('LIMIT 2');
    expect(query.mock.calls[1]![0]).toContain('COUNT(*)');
  });

  it.each([
    { name: 'missing row', rows: [], expected: 1, actual: 0 },
    { name: 'overflow sentinel', rows: [row, { ...row, s: 'urn:extra' }], expected: 1, actual: 2 },
    { name: 'unexpected row in an empty graph', rows: [row], expected: 0, actual: 1 },
  ])('rejects $name from the bounded response without trusting COUNT', async ({ rows, expected, actual }) => {
    const { store, query } = fixture(rows, expected);
    await expect(readExactGraph(store, graph, { expectedQuadCount: expected, profile: 'bounded-single-result' }))
      .rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', expected, actual });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]).toContain(`LIMIT ${expected + 1}`);
  });

  it.each([0, 2])('rejects a graph changing to %i rows after the payload query', async actual => {
    const { store, query } = fixture([row], actual);
    await expect(readExactGraph(store, graph, { expectedQuadCount: 1, profile: 'bounded-single-result' }))
      .rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', expected: 1, actual });
    expect(query.mock.calls.map(([sparql]) => sparql.includes('COUNT(*)'))).toEqual([false, true]);
  });

  it('verifies an empty graph with a one-row overflow sentinel and final count', async () => {
    const { store, query } = fixture([]);
    await expect(readExactGraph(store, graph, { expectedQuadCount: 0, profile: 'bounded-single-result' }))
      .resolves.toEqual([]);
    expect(query.mock.calls[0]![0]).toContain('LIMIT 1');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('rejects cancellation while the payload is being read', async () => {
    const { store, query } = fixture([row]);
    const controller = new AbortController();
    query.mockImplementation(async (_sparql: string, options?: QueryOptions) => {
      expect(options?.signal).toBe(controller.signal);
      controller.abort(new Error('cancelled verification'));
      return { type: 'bindings', bindings: [row] };
    });
    await expect(readExactGraph(store, graph, { expectedQuadCount: 1, profile: 'bounded-single-result',
      queryOptions: { signal: controller.signal } }))
      .rejects.toThrow('cancelled verification');
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('an exact graph whose count the caller does not know', () => {
  const quads = (count: number) => Array.from({ length: count }, (_, n) => (
    { subject: `urn:s:${n}`, predicate: 'urn:p', object: `"line ${n}"`, graph }));
  const sorted = (rows: { subject: string }[]) => [...rows].sort((a, b) => (a.subject < b.subject ? -1 : 1));
  /** The questions a store gets: its counts, its unsorted reads and its pages. */
  function asked(store: TripleStore) {
    const query = vi.spyOn(store, 'query');
    return () => query.mock.calls.map(([sparql]) => (
      sparql.includes('COUNT(*)') ? 'count' : sparql.includes('CONSTRUCT') ? 'document' : sparql.includes('ORDER BY') ? 'page' : 'whole'));
  }
  async function onEndpoint(run: (store: TripleStore) => Promise<void>) {
    const endpoint = await startOxigraphSparqlEndpoint();
    try { await run(new SparqlHttpStore({ ...endpoint })); } finally { await endpoint.close(); }
  }

  it.each([0, 1, 600])('reads %i rows in one answer between two counts', async (count) => {
    await onEndpoint(async (store) => {
      await store.insert(quads(count));
      const questions = asked(store);
      const read = await readExactGraphWithDiscoveredCount(store, graph, { outputGraph: 'urn:out', queryOptions: { source: 'test' } });
      expect(sorted(read)).toEqual(sorted(quads(count).map(quad => ({ ...quad, graph: 'urn:out' }))));
      expect(questions()).toEqual(['count', 'whole', 'count']);
      for (const [, options] of vi.mocked(store.query).mock.calls) expect(options?.source).toBe('test');
    });
  });

  it('reads pages from a store that cannot limit its answers, without another count', async () => {
    const store = new OxigraphStore();
    await store.insert(quads(600));
    const questions = asked(store);
    expect(sorted(await readExactGraphWithDiscoveredCount(store, graph))).toEqual(sorted(quads(600)));
    expect(questions()).toEqual(['count', 'page', 'page', 'page', 'count']);
  });

  it('starts again with pages where one answer is too large, and reads blank nodes in one document', async () => {
    await onEndpoint(async (store) => {
      const long = quads(18).map((quad, n) => ({ ...quad, object: `"${String(n).padEnd(10_000, 'x')}"` }));
      await store.insert(long);
      const questions = asked(store);
      const queryOptions = { maxResponseBytes: 100_000 };
      const pages = readExactGraphWithDiscoveredCount(store, graph, { queryOptions, pageSize: 5 });
      expect(sorted(await pages)).toEqual(sorted(long));
      expect(questions()).toEqual(['count', 'whole', 'count', 'page', 'page', 'page', 'page', 'count']);
    });
    await onEndpoint(async (store) => {
      await store.insert([{ subject: '_:a', predicate: 'urn:p', object: '"value"', graph }]);
      const questions = asked(store);
      expect(await readExactGraphWithDiscoveredCount(store, graph)).toMatchObject([{ predicate: 'urn:p', object: '"value"', graph }]);
      expect(questions()).toContain('document');
    });
  });

  it('keeps the limits and the kinds of error of the pages', async () => {
    const embedded = new OxigraphStore();
    await embedded.insert(quads(3));
    await onEndpoint(async (store) => {
      await store.insert(quads(3));
      for (const either of [store, embedded]) {
        await expect(readExactGraphWithDiscoveredCount(either, graph, { maxQuadCount: 2 }))
          .rejects.toMatchObject({ kind: 'limit', code: 'QUAD_COUNT_LIMIT_EXCEEDED', actual: 3, limit: 2 });
        await expect(readExactGraphWithDiscoveredCount(either, graph, { maxNQuadsBytes: 60 }))
          .rejects.toMatchObject({ kind: 'limit', code: 'NQUADS_BYTE_LIMIT_EXCEEDED', limit: 60 });
      }
      // A row that arrives after the first count.
      const query = store.query.bind(store);
      let isFirst = true;
      vi.spyOn(store, 'query').mockImplementation(async (...args) => {
        const result = await query(...args);
        if (isFirst) { isFirst = false; await store.insert([{ ...quads(1)[0]!, object: '"late"' }]); }
        return result;
      });
      await expect(readExactGraphWithDiscoveredCount(store, graph))
        .rejects.toMatchObject({ kind: 'integrity', code: 'QUAD_COUNT_MISMATCH', expected: 3, actual: 4 });
    });
  });
});
