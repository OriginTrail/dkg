import { describe, expect, it, vi } from 'vitest';
import {
  BlazegraphStore, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES, EXACT_GRAPH_EXPORT_MAX_ROWS, mayReadExactGraphInLargeAnswers, OxigraphStore,
  readBoundedGraphPayload, readExactGraph, readExactGraphWithDiscoveredCount, SparqlHttpStore,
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

const quads = (count: number) => Array.from({ length: count }, (_, n) => (
  { subject: `urn:s:${n}`, predicate: 'urn:p', object: `"line ${n}"`, graph }));
const sorted = (rows: { subject: string }[]) => [...rows].sort((a, b) => (a.subject < b.subject ? -1 : 1));
/** The questions a store gets: its counts, the size question, its unsorted reads and its pages. */
function asked(store: TripleStore) {
  const query = vi.spyOn(store, 'query');
  return () => query.mock.calls.map(([sparql]) => (
    sparql.includes('?characters') ? 'size' : sparql.includes('COUNT(*)') ? 'count' : sparql.includes('CONSTRUCT') ? 'document' : sparql.includes('ORDER BY') ? 'page' : 'whole'));
}

describe('an exact graph whose count the caller does not know', () => {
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

describe('a store that cannot limit its answers, asked for the size first', () => {
  const PAGES = ['count', 'page', 'page', 'count'];
  async function embedded(rows: ReturnType<typeof quads>) {
    const store = new OxigraphStore();
    await store.insert(rows);
    return store;
  }
  /** Both ways to read a graph: with a count that the caller knows, and without one. */
  const known = (store: TripleStore, expectedQuadCount: number, options = {}) => (
    readExactGraph(store, graph, { expectedQuadCount, profile: 'bounded-single-result', askSizeFirst: true, ...options }));
  const unknown = (store: TripleStore, options = {}) => readExactGraphWithDiscoveredCount(store, graph, { askSizeFirst: true, ...options });
  /** The store says something else about the size, or something happens right after it has answered. */
  function afterSize(store: TripleStore, change: (answer: QueryResult) => QueryResult | Promise<QueryResult>) {
    const query = store.query.bind(store);
    store.query = async (sparql, options) => {
      const answer = await query(sparql, options);
      return sparql.includes('?characters') ? change(answer) : answer;
    };
  }
  const size = (rows: unknown, characters?: unknown) => () => (
    { type: 'bindings', bindings: [{ rows, ...(characters !== undefined && { characters }) }] }) as QueryResult;

  it.each([0, 1, 300])('reads %i rows in one answer', async (count) => {
    const store = await embedded(quads(count));
    const questions = asked(store);
    const queryOptions = { source: 'test' };
    expect(sorted(await known(store, count, { queryOptions }))).toEqual(sorted(quads(count)));
    expect(sorted(await unknown(store, { queryOptions }))).toEqual(sorted(quads(count)));
    expect(questions()).toEqual(['size', 'whole', 'count', 'size', 'whole', 'count']);
    for (const [, options] of vi.mocked(store.query).mock.calls) expect(options?.source).toBe('test');
  });

  it('counts every part of a triple', async () => {
    const store = await embedded([
      { subject: 'urn:s', predicate: 'urn:p', object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', graph },
      { subject: 'urn:s', predicate: 'urn:p', object: 'urn:o', graph },
    ]);
    let answer: QueryResult | undefined;
    afterSize(store, (result) => { answer = result; return result; });
    expect(await unknown(store)).toHaveLength(2);
    const { characters } = (answer as { bindings: Record<string, string>[] }).bindings[0]!;
    expect(Number(/[0-9]+/.exec(characters!)![0])).toBe(10 + 1 + 'http://www.w3.org/2001/XMLSchema#integer'.length + 10 + 5);
  });

  it.each([
    ['at the limits', size(300, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES), ['whole', 'count']],
    ['with too many characters', size(300, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES + 1), PAGES],
    ['with too many rows', size(EXACT_GRAPH_EXPORT_MAX_ROWS + 1, 10), ['count', 'page', 'count']],
    ['without a sum', size(300), PAGES],
    ['with an answer that is no number', size('many', 10), PAGES],
    ['with an answer that is no table', () => ({ type: 'boolean', value: true }) as QueryResult, PAGES],
  ])('reads a graph %s in the right way', async (_what, answer, then) => {
    const store = await embedded(quads(300));
    afterSize(store, (result) => {
      const said = answer();
      // The adapters hand numbers out as text.
      if (said.type === 'bindings') for (const row of said.bindings) for (const key of Object.keys(row)) row[key] = `"${row[key]}"^^<urn:integer>`;
      return result && said;
    });
    const questions = asked(store);
    expect(sorted(await unknown(store))).toEqual(sorted(quads(300)));
    expect(questions()).toEqual(['size', ...then]);
    expect(sorted(await known(store, 300))).toEqual(sorted(quads(300)));
  });

  it('reads a graph beyond one answer in pages as large as one answer, when it is small enough', async () => {
    const rows = quads(EXACT_GRAPH_EXPORT_MAX_ROWS + 1);
    const store = await embedded(rows);
    const questions = asked(store);
    expect(sorted(await known(store, rows.length))).toEqual(sorted(rows));
    expect(sorted(await unknown(store))).toEqual(sorted(rows));
    const large = ['size', 'count', 'page', 'page', 'count'];
    expect(questions()).toEqual([...large, ...large]);
    const limits = vi.mocked(store.query).mock.calls.flatMap(([sparql]) => /LIMIT (\d+)\s+OFFSET/.exec(sparql)?.[1] ?? []);
    expect(limits.map(Number)).toEqual([EXACT_GRAPH_EXPORT_MAX_ROWS, 2, EXACT_GRAPH_EXPORT_MAX_ROWS, 2]);
  });

  it('asks for half as many rows when the letters take more bytes than there are characters', async () => {
    const rows = quads(8_000).map((quad, n) => ({ ...quad, object: `"${String(n).padEnd(550, 'ж')}"` }));
    const store = await embedded(rows);
    const questions = asked(store);
    expect(sorted(await known(store, rows.length))).toEqual(sorted(rows));
    expect(questions()).toEqual(['size', 'whole', 'count', 'page', 'page', 'page', 'page', 'count']);
    const pages = vi.mocked(store.query).mock.calls.flatMap(([sparql]) => /LIMIT (\d+)\s+OFFSET (\d+)/.exec(sparql)?.slice(1).join(' from ') ?? []);
    expect(pages).toEqual(['8001 from 0', '4000 from 0', '4000 from 4000', '1 from 8000']);
  });

  it('does not ask for a caller that has not asked for it', async () => {
    const store = await embedded(quads(300));
    const questions = asked(store);
    await expect(known(store, EXACT_GRAPH_EXPORT_MAX_ROWS + 1)).rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', actual: 300 });
    await readExactGraph(store, graph, { expectedQuadCount: 300, profile: 'bounded-single-result' });
    await readExactGraphWithDiscoveredCount(store, graph);
    expect(questions()).toEqual(['size', 'count', ...PAGES, ...PAGES]);
    const profile = { maxRows: 300, maxResponseBytes: 100_000, maxNQuadsBytes: 100_000, maxHeapBytes: 1_000_000, rowOverheadBytes: 0 };
    expect(await readBoundedGraphPayload(store, graph, { expectedQuadCount: 300, profile: { ...profile, heapAccounting: 'output-graph' } }))
      .toEqual({ status: 'refused', reason: 'store-capability' });
  });

  it('tells a caller that has its own pages whether they may be large', async () => {
    const store = await embedded(quads(300));
    const questions = asked(store);
    expect(await mayReadExactGraphInLargeAnswers(store, graph, { source: 'test' })).toBe(true);
    await expect(mayReadExactGraphInLargeAnswers(store, 'urn:a> { ?s ?p ?o } #')).rejects.toThrow();
    expect(questions()).toEqual(['size']);
    expect(vi.mocked(store.query).mock.calls[0]![1]?.source).toBe('test');
    // Any number of rows will do, since each page has a limit. All of them together have to fit.
    for (const [answer, may] of [
      [size(EXACT_GRAPH_EXPORT_MAX_ROWS * 2, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES), true],
      [size(3, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES + 1), false], [size(3), false], [size('many', 10), false],
    ] as const) {
      const other = await embedded([]);
      afterSize(other, answer);
      expect(await mayReadExactGraphInLargeAnswers(other, graph)).toBe(may);
    }
    const limitsItsAnswers = new BlazegraphStore('http://store.test/query');
    const query = vi.spyOn(limitsItsAnswers, 'query');
    expect(await mayReadExactGraphInLargeAnswers(limitsItsAnswers, graph)).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('reads blank nodes in one document', async () => {
    const store = await embedded([{ subject: '_:a', predicate: 'urn:p', object: '"value"', graph }]);
    const questions = asked(store);
    expect(await unknown(store)).toMatchObject([{ predicate: 'urn:p', object: '"value"', graph }]);
    expect(await known(store, 1)).toHaveLength(1);
    expect(questions()).toEqual(expect.arrayContaining(['size', 'document']));
    expect(questions()).not.toContain('whole');
  });

  it('refuses a graph that grows between the question and the answer', async () => {
    for (const read of [unknown, (store: TripleStore) => known(store, 3)]) {
      const store = await embedded(quads(3));
      afterSize(store, async (result) => { await store.insert([{ ...quads(1)[0]!, object: '"late"' }]); return result; });
      await expect(read(store)).rejects.toMatchObject({ kind: 'integrity', code: 'QUAD_COUNT_MISMATCH', expected: 3, actual: 4 });
    }
  });

  it('reads pages when the answer is larger than its limit after all', async () => {
    const long = quads(18).map((quad, n) => ({ ...quad, object: `"${String(n).padEnd(10_000, 'x')}"` }));
    const store = await embedded(long);
    const questions = asked(store);
    expect(sorted(await unknown(store, { queryOptions: { maxResponseBytes: 100_000 }, pageSize: 5 }))).toEqual(sorted(long));
    expect(questions()).toEqual(['size', 'whole', 'count', 'page', 'page', 'page', 'page', 'count']);
  });

  it('keeps the limits and the kinds of error of the pages', async () => {
    const store = await embedded(quads(3));
    await expect(unknown(store, { maxQuadCount: 2 })).rejects.toMatchObject({ kind: 'limit', code: 'QUAD_COUNT_LIMIT_EXCEEDED', actual: 3, limit: 2 });
    await expect(known(store, 3, { maxQuadCount: 2 })).rejects.toMatchObject({ kind: 'limit', code: 'QUAD_COUNT_LIMIT_EXCEEDED', actual: 3, limit: 2 });
    await expect(known(store, 2)).rejects.toMatchObject({ kind: 'integrity', code: 'QUAD_COUNT_MISMATCH', expected: 2, actual: 3 });
    for (const read of [() => unknown(store, { maxNQuadsBytes: 60 }), () => known(store, 3, { maxNQuadsBytes: 60 })]) {
      await expect(read()).rejects.toMatchObject({ kind: 'limit', code: 'NQUADS_BYTE_LIMIT_EXCEEDED', limit: 60 });
    }
  });
});
