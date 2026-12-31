import { DEFAULT_MAX_READ_BYTES } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  BlazegraphStore,
  EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES,
  EXACT_GRAPH_EXPORT_MAX_ROWS,
  ExactGraphReadError,
  SparqlHttpStore,
  StoreResponseTooLargeError,
  quadToNQuad,
  quadsToNQuads,
  readExactGraph,
  readExactGraphPaged,
  readBoundedGraphPayload,
  supportsBoundedExactGraphExport,
  type Quad,
  type QueryOptions,
  type QueryResult,
  type TripleStore,
  type BoundedGraphPayloadProfile,
  asBoundedQueryResponseCapability,
} from '../src/index.js';

describe('canonical storage N-Quads serialization', () => {
  it('formats every Quad term shape at the public storage seam', () => {
    const quads: Quad[] = [
      {
        subject: 'urn:test:iri-subject',
        predicate: 'urn:test:predicate',
        object: 'urn:test:iri-object',
        graph: '',
      },
      {
        subject: 'urn:test:typed-subject',
        predicate: 'urn:test:predicate',
        object: '"value"^^urn:test:datatype',
        graph: 'urn:test:named-graph',
      },
      {
        subject: '_:subject',
        predicate: 'urn:test:predicate',
        object: '_:object',
        graph: 'urn:test:named-graph',
      },
    ];

    expect(quadToNQuad(quads[0])).toBe(
      '<urn:test:iri-subject> <urn:test:predicate> <urn:test:iri-object> .',
    );
    expect(quadsToNQuads(quads)).toBe(
      '<urn:test:iri-subject> <urn:test:predicate> <urn:test:iri-object> .\n' +
        '<urn:test:typed-subject> <urn:test:predicate> "value"^^<urn:test:datatype> <urn:test:named-graph> .\n' +
        '_:subject <urn:test:predicate> _:object <urn:test:named-graph> .',
    );
  });
});

describe('readExactGraphPaged', () => {
  it('uses a server-side COUNT instead of a materializing store count', async () => {
    const graph = 'urn:test:server-count';
    const store = {
      countQuads: async () => {
        throw new Error('materializing countQuads must not run');
      },
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          return {
            type: 'bindings',
            bindings: [{ count: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>' }],
          };
        }
        return {
          type: 'bindings',
          bindings: [{ s: 'urn:s', p: 'urn:p', o: 'urn:o' }],
        };
      },
    } as Pick<TripleStore, 'countQuads' | 'query'> as TripleStore;

    await expect(readExactGraphPaged(store, graph, {
      expectedQuadCount: 1,
    })).resolves.toEqual([
      { subject: 'urn:s', predicate: 'urn:p', object: 'urn:o', graph },
    ]);
  });

  it('rechecks the exact graph count after the final page', async () => {
    const graph = 'urn:test:postflight-count';
    let countQueries = 0;
    const store = {
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          countQueries++;
          return {
            type: 'bindings',
            bindings: [{ count: `"${countQueries}"` }],
          };
        }
        return {
          type: 'bindings',
          bindings: [{ s: 'urn:s', p: 'urn:p', o: 'urn:o' }],
        };
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 1,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'integrity',
      code: 'QUAD_COUNT_MISMATCH',
      expected: 1,
      actual: 2,
    });
  });

  it('never sends a caller-sized unbounded page to the store', async () => {
    const graph = 'urn:test:bounded-page-size';
    let pageQuery = '';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          return { type: 'bindings', bindings: [{ count: '"5000"' }] };
        }
        pageQuery = sparql;
        return { type: 'bindings', bindings: [] };
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    await readExactGraphPaged(store, graph, {
      expectedQuadCount: 5000,
      pageSize: Number.MAX_SAFE_INTEGER,
    }).catch(() => undefined);

    expect(pageQuery).toMatch(/LIMIT 256\s+OFFSET 0/);
  });

  it('rejects duplicate triples returned across OFFSET pages', async () => {
    const graph = 'urn:test:duplicate-pages';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          return { type: 'bindings', bindings: [{ count: '"2"' }] };
        }
        const offset = Number(sparql.match(/OFFSET (\d+)/)?.[1] ?? 0);
        return {
          type: 'bindings',
          bindings: offset < 2
            ? [{ s: 'urn:s', p: 'urn:p', o: 'urn:o' }]
            : [],
        };
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    await expect(readExactGraphPaged(store, graph, {
      expectedQuadCount: 2,
      pageSize: 1,
    })).rejects.toMatchObject({
      kind: 'integrity',
      code: 'INVALID_QUERY_RESULT',
    });
  });

  it('reads one exact named graph in stable ordered pages', async () => {
    const graph = 'urn:test:exact-graph';
    const queryOptions: QueryOptions = {
      source: 'bounded-rdf-test',
      priority: 'background',
    };
    const queries: string[] = [];
    const seenOptions: Array<QueryOptions | undefined> = [];
    const rows = [
      { s: 'urn:test:s1', p: 'urn:test:p', o: 'urn:test:o1' },
      { s: 'urn:test:s2', p: 'urn:test:p', o: '"literal"' },
      { s: 'urn:test:s3', p: 'urn:test:p', o: 'urn:test:o3' },
    ];
    const store = {
      query: async (sparql: string, options?: QueryOptions): Promise<QueryResult> => {
        seenOptions.push(options);
        if (sparql.includes('COUNT(*)')) {
          return { type: 'bindings', bindings: [{ count: '"3"' }] };
        }
        queries.push(sparql);
        const offset = Number(sparql.match(/OFFSET (\d+)/)?.[1] ?? 0);
        return {
          type: 'bindings',
          bindings: rows.slice(offset, offset + 2),
        };
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    await expect(
      readExactGraphPaged(store, graph, {
        expectedQuadCount: 3,
        pageSize: 2,
        queryOptions,
      }),
    ).resolves.toEqual(rows.map((row) => ({
      subject: row.s,
      predicate: row.p,
      object: row.o,
      graph,
    })));
    expect(queries).toHaveLength(2);
    // By value, numbers and dates have another order on each store, and 1 and 1.0 none at all.
    expect(queries[0]).toMatch(/ORDER BY \?s \?p STR\(\?o\) DATATYPE\(\?o\) LANG\(\?o\) \?o\s+LIMIT 2\s+OFFSET 0/);
    expect(queries[1]).toMatch(/ORDER BY \?s \?p STR\(\?o\) DATATYPE\(\?o\) LANG\(\?o\) \?o\s+LIMIT 2\s+OFFSET 2/);
    expect(seenOptions).toHaveLength(4);
    for (const options of seenOptions) {
      expect(options).toMatchObject(queryOptions);
      expect(options?.maxResponseBytes).toBeGreaterThan(0);
      expect(options?.maxResponseBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
    }
  });

  it('preserves blank-node relationships in one bounded result document', async () => {
    const graph = 'urn:test:paged-blank-node-graph';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          return { type: 'bindings', bindings: [{ count: '"2"' }] };
        }
        if (sparql.includes('CONSTRUCT')) {
          expect(sparql).toContain('LIMIT 3');
          return {
            type: 'quads',
            quads: [
              { subject: 'urn:root', predicate: 'urn:child', object: '_:stable', graph: '' },
              { subject: '_:stable', predicate: 'urn:name', object: '"child"', graph: '' },
            ],
          };
        }
        const offset = Number(sparql.match(/OFFSET (\d+)/)?.[1] ?? 0);
        return {
          type: 'bindings',
          bindings: offset === 0
            ? [{ s: 'urn:root', p: 'urn:child', o: '_:page-one' }]
            : offset === 1
              ? [{ s: '_:page-two', p: 'urn:name', o: '"child"' }]
              : [],
        };
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    await expect(readExactGraphPaged(store, graph, {
      expectedQuadCount: 2,
      pageSize: 1,
      outputGraph: 'urn:test:rewritten-blank-node-graph',
    })).resolves.toEqual([
      {
        subject: 'urn:root',
        predicate: 'urn:child',
        object: '_:stable',
        graph: 'urn:test:rewritten-blank-node-graph',
      },
      {
        subject: '_:stable',
        predicate: 'urn:name',
        object: '"child"',
        graph: 'urn:test:rewritten-blank-node-graph',
      },
    ]);
  });

  it('fails closed before materializing an oversized blank-node graph', async () => {
    const graph = 'urn:test:oversized-blank-node-graph';
    let constructCalled = false;
    const store = {
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          return { type: 'bindings', bindings: [{ count: '"257"' }] };
        }
        if (sparql.includes('CONSTRUCT')) {
          constructCalled = true;
          return { type: 'quads', quads: [] };
        }
        return {
          type: 'bindings',
          bindings: [{ s: '_:page-local', p: 'urn:p', o: '"value"' }],
        };
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 257,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'limit',
      code: 'QUAD_COUNT_LIMIT_EXCEEDED',
      actual: 257,
      limit: 256,
    });
    expect(constructCalled).toBe(false);
  });

  it('fails with a typed limit error before materializing an oversized graph', async () => {
    const graph = 'urn:test:oversized-graph';
    const store = {
      query: async (): Promise<QueryResult> => ({
        type: 'bindings',
        bindings: [{ count: '"2"' }],
      }),
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 1,
      maxQuadCount: 1,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'limit',
      code: 'QUAD_COUNT_LIMIT_EXCEEDED',
      graphIri: graph,
      actual: 2,
      limit: 1,
    });
  });

  it('enforces the cumulative N-Quads budget in UTF-8 bytes', async () => {
    const graph = 'urn:test:utf8-graph';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => sparql.includes('COUNT(*)')
        ? { type: 'bindings', bindings: [{ count: '"1"' }] }
        : {
            type: 'bindings',
            bindings: [{ s: 'urn:s', p: 'urn:p', o: '"😀"' }],
          },
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 1,
      maxNQuadsBytes: 22,
      outputGraph: '',
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'limit',
      code: 'NQUADS_BYTE_LIMIT_EXCEEDED',
      graphIri: graph,
      actual: 24,
      limit: 22,
    });
  });

  it('fails with a typed integrity error when the final page count is not exact', async () => {
    const graph = 'urn:test:changing-graph';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => sparql.includes('COUNT(*)')
        ? { type: 'bindings', bindings: [{ count: '"2"' }] }
        : {
            type: 'bindings',
            bindings: [{ s: 'urn:s', p: 'urn:p', o: 'urn:o' }],
          },
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 2,
      pageSize: 2,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'integrity',
      code: 'QUAD_COUNT_MISMATCH',
      graphIri: graph,
      expected: 2,
      actual: 1,
    });
  });

  it('classifies a non-SELECT store response as an integrity failure', async () => {
    const graph = 'urn:test:wrong-result-shape';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => sparql.includes('COUNT(*)')
        ? { type: 'bindings', bindings: [{ count: '"1"' }] }
        : { type: 'quads', quads: [] },
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 1,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'integrity',
      code: 'INVALID_QUERY_RESULT',
      graphIri: graph,
    });
  });

  it('classifies malformed runtime bindings as an integrity failure', async () => {
    const graph = 'urn:test:malformed-bindings';
    const store = {
      query: async (sparql: string): Promise<QueryResult> => {
        if (sparql.includes('COUNT(*)')) {
          return { type: 'bindings', bindings: [{ count: '"1"' }] };
        }
        return {
          type: 'bindings',
          bindings: [null],
        } as unknown as QueryResult;
      },
    } as Pick<TripleStore, 'query'> as TripleStore;

    const error = await readExactGraphPaged(store, graph, {
      expectedQuadCount: 1,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ExactGraphReadError);
    expect(error).toMatchObject({
      kind: 'integrity',
      code: 'INVALID_QUERY_RESULT',
      graphIri: graph,
    });
  });
});

describe('storage-owned exact graph profiles', () => {
  const graph = 'urn:test:exact-profile';
  const row = { s: 'urn:s', p: 'urn:p', o: '"😀"' };
  const quad = { subject: row.s, predicate: row.p, object: row.o, graph: '' };
  const profiles = ['paged', 'bounded-single-result'] as const;

  function httpStore(rows: Array<Record<string, string>>, options: {
    counts?: string[];
    oversized?: boolean;
    /** An answer with more rows than this is too large. */
    mostRows?: number;
  } = {}) {
    const store = new BlazegraphStore('http://store.test/query');
    let counts = 0;
    const query = vi.spyOn(store, 'query').mockImplementation(async (sparql): Promise<QueryResult> => {
      if (sparql.includes('COUNT(*)')) {
        return { type: 'bindings', bindings: [{ count: options.counts?.[counts++] ?? String(rows.length) }] };
      }
      if (options.oversized && !sparql.includes('ORDER BY')) {
        throw new StoreResponseTooLargeError(EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES,
          EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES + 1);
      }
      const offset = Number(/OFFSET\s+(\d+)/.exec(sparql)?.[1] ?? 0);
      const limit = Number(/LIMIT\s+(\d+)/.exec(sparql)![1]);
      const page = rows.slice(offset, offset + limit);
      if (page.length > (options.mostRows ?? Infinity)) {
        throw new StoreResponseTooLargeError(EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES,
          EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES + 1);
      }
      return { type: 'bindings', bindings: page };
    });
    return { store, query };
  }

  const manyRows = (length: number) => Array.from({ length }, (_, index) => ({ s: `urn:s:${index}`, p: 'urn:p', o: 'urn:o' }));
  /** Rows and place of every sorted page that was asked for, with the limit of its answer. */
  const pagesOf = ({ mock }: ReturnType<typeof httpStore>['query']) => mock.calls.flatMap(([sparql, options]) => {
    const page = /ORDER BY \?s \?p .+ \?o\s+LIMIT (\d+)\s+OFFSET (\d+)/.exec(sparql);
    return page ? [{ rows: Number(page[1]), at: Number(page[2]), maxResponseBytes: options?.maxResponseBytes }] : [];
  });

  it('uses one bounded payload and a final count fence and keeps queries on decorators', async () => {
    const { store: innerStore, query } = httpStore([row]);
    const outerQuery = vi.fn((sparql: string, options?: QueryOptions) => innerStore.query(sparql, options));
    const store = { innerStore, query: outerQuery } as unknown as TripleStore;
    const signal = new AbortController().signal;
    expect(supportsBoundedExactGraphExport(store)).toBe(true);
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile: 'bounded-single-result', outputGraph: '',
      queryOptions: { source: 'test.exact-profile', priority: 'background', signal },
    })).resolves.toEqual([quad]);
    expect(outerQuery).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]![0]).toContain('LIMIT 2');
    expect(query.mock.calls[0]![0]).not.toMatch(/ORDER BY|OFFSET/);
    expect(query.mock.calls.map(([, options]) => options?.maxResponseBytes)).toEqual([
      EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES, 64 * 1024,
    ]);
    for (const [, options] of query.mock.calls) {
      expect(options).toMatchObject({ source: 'test.exact-profile', priority: 'background' });
      expect(options?.signal).toBe(signal);
    }
  });

  it.each(profiles)('%s applies the same canonical duplicate and COUNT validators', async (profile) => {
    const duplicate = httpStore([
      { s: 'urn:s', p: 'urn:p', o: '"1"^^urn:type' },
      { s: 'urn:s', p: 'urn:p', o: '"1"^^<urn:type>' },
    ]);
    await expect(readExactGraph(duplicate.store, graph, {
      expectedQuadCount: 2, profile, outputGraph: '',
    })).rejects.toMatchObject({ kind: 'integrity', code: 'INVALID_QUERY_RESULT' });
    const count = httpStore([row], { counts: ['1.0'] });
    await expect(readExactGraph(count.store, graph, {
      expectedQuadCount: 1, profile,
    })).rejects.toMatchObject({ kind: 'integrity', code: 'INVALID_QUERY_RESULT' });
    expect(count.query).toHaveBeenCalledTimes(profile === 'paged' ? 1 : 2);
  });

  it.each(profiles)('%s enforces caller row, UTF-8 and response ceilings', async (profile) => {
    const { store, query } = httpStore([row]);
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile, maxQuadCount: 0,
    })).rejects.toMatchObject({ code: 'QUAD_COUNT_LIMIT_EXCEEDED', actual: 1, limit: 0 });
    expect(query).not.toHaveBeenCalled();
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile, outputGraph: '', maxNQuadsBytes: 22,
    })).rejects.toMatchObject({ code: 'NQUADS_BYTE_LIMIT_EXCEEDED', actual: 24, limit: 22 });
    query.mockClear();
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile, outputGraph: '', maxNQuadsBytes: 24,
      queryOptions: { maxResponseBytes: 1024 },
    })).resolves.toEqual([quad]);
    for (const [, options] of query.mock.calls) expect(options?.maxResponseBytes).toBe(1024);
  });

  it('keeps both count fences around paged reads', async () => {
    const profile = 'paged';
    const before = httpStore([row], { counts: ['2'] });
    await expect(readExactGraph(before.store, graph, {
      expectedQuadCount: 1, profile,
    })).rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', expected: 1, actual: 2 });
    expect(before.query).toHaveBeenCalledTimes(1);
    const after = httpStore([row], { counts: ['"1"^^<urn:integer>', '2'] });
    await expect(readExactGraph(after.store, graph, {
      expectedQuadCount: 1, profile,
    })).rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', expected: 1, actual: 2 });
    expect(after.query).toHaveBeenCalledTimes(3);
  });

  it('falls back to complete bounded pages for an unsupported store', async () => {
    const { store: innerStore, query } = httpStore([row]);
    const store = { query: (sparql: string, options?: QueryOptions) => innerStore.query(sparql, options) } as TripleStore;
    expect(supportsBoundedExactGraphExport(store)).toBe(false);
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile: 'bounded-single-result', outputGraph: '',
    })).resolves.toEqual([quad]);
    expect(query.mock.calls[1]![0]).toMatch(/ORDER BY[\s\S]+LIMIT 2[\s\S]+OFFSET 0/);
  });

  // The store sorts the whole graph again for every page, so their number decides how long the read takes.
  it('reads a graph beyond one answer in pages as large as one answer', async () => {
    const rows = manyRows(EXACT_GRAPH_EXPORT_MAX_ROWS + 1);
    const { store, query } = httpStore(rows);
    const quads = await readExactGraph(store, graph, {
      expectedQuadCount: rows.length, profile: 'bounded-single-result', outputGraph: '',
    });
    expect(quads.map(({ subject }) => subject)).toEqual(rows.map(({ s }) => s));
    expect(pagesOf(query)).toEqual([
      { rows: EXACT_GRAPH_EXPORT_MAX_ROWS, at: 0, maxResponseBytes: EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES },
      { rows: 2, at: EXACT_GRAPH_EXPORT_MAX_ROWS, maxResponseBytes: DEFAULT_MAX_READ_BYTES },
    ]);
    // Two counts besides the pages, and nothing else.
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('asks at the same place for half as many rows when a page is too large', async () => {
    const rows = manyRows(1500);
    const { store, query } = httpStore(rows, { mostRows: 600 });
    const quads = await readExactGraph(store, graph, { expectedQuadCount: rows.length, profile: 'paged', outputGraph: '' });
    expect(quads.map(({ subject }) => subject)).toEqual(rows.map(({ s }) => s));
    expect(pagesOf(query).map(({ rows: asked, at }) => [asked, at])).toEqual([
      [1501, 0], [750, 0], [375, 0], [375, 375], [375, 750], [375, 1125], [1, 1500],
    ]);
    expect(query.mock.calls.filter(([sparql]) => sparql.includes('COUNT(*)'))).toHaveLength(2);
  });

  it('gives up on a page of 256 rows that is too large, and on any other error at once', async () => {
    const rows = manyRows(1500);
    const long = httpStore(rows, { mostRows: 200 });
    await expect(readExactGraph(long.store, graph, { expectedQuadCount: rows.length, profile: 'paged' }))
      .rejects.toBeInstanceOf(StoreResponseTooLargeError);
    expect(pagesOf(long.query).map(({ rows: asked }) => asked)).toEqual([1501, 750, 375, 256]);
    const broken = httpStore(rows);
    const answer = broken.query.getMockImplementation()!;
    broken.query.mockImplementation(async (sparql, options) => {
      if (sparql.includes('ORDER BY')) throw new Error('store is gone');
      return answer.call(broken.store, sparql, options);
    });
    await expect(readExactGraph(broken.store, graph, { expectedQuadCount: rows.length, profile: 'paged' }))
      .rejects.toThrow('store is gone');
    expect(pagesOf(broken.query)).toHaveLength(1);
  });

  it('keeps small pages for a store that cannot limit its answers, and the page size and the limit of its caller', async () => {
    const rows = manyRows(600);
    const limited = httpStore(rows);
    const store = { query: (sparql: string, options?: QueryOptions) => limited.store.query(sparql, options) } as TripleStore;
    await expect(readExactGraph(store, graph, { expectedQuadCount: rows.length, profile: 'paged' })).resolves.toHaveLength(rows.length);
    expect(pagesOf(limited.query).map(({ rows: asked, at }) => [asked, at])).toEqual([[256, 0], [256, 256], [89, 512]]);
    limited.query.mockClear();
    await expect(readExactGraph(limited.store, graph, { expectedQuadCount: rows.length, profile: 'paged', pageSize: 500 }))
      .resolves.toHaveLength(rows.length);
    expect(pagesOf(limited.query).map(({ rows: asked, at }) => [asked, at])).toEqual([[500, 0], [101, 500]]);
    limited.query.mockClear();
    await readExactGraph(limited.store, graph, { expectedQuadCount: rows.length, profile: 'paged', queryOptions: { maxResponseBytes: 1_000_000 } });
    expect(pagesOf(limited.query)).toEqual([{ rows: 601, at: 0, maxResponseBytes: 1_000_000 }]);
  });

  it('restarts oversized results with fresh count fences instead of retaining a prefix', async () => {
    const rows = Array.from({ length: 300 }, (_, index) => ({ s: `urn:s:${index}`, p: 'urn:p', o: 'urn:o' }));
    const { store, query } = httpStore(rows, { oversized: true });
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: rows.length, profile: 'bounded-single-result',
    })).resolves.toHaveLength(rows.length);
    expect(query.mock.calls.filter(([sparql]) => sparql.includes('COUNT(*)'))).toHaveLength(2);
    expect(pagesOf(query).map(({ rows: asked, at }) => [asked, at])).toEqual([[301, 0]]);
    const raced = httpStore([row], { oversized: true, counts: ['2'] });
    await expect(readExactGraph(raced.store, graph, {
      expectedQuadCount: 1, profile: 'bounded-single-result',
    })).rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', expected: 1, actual: 2 });
    expect(raced.query.mock.calls.filter(([sparql]) => sparql.includes('OFFSET'))).toHaveLength(0);
  });

  it('restarts blank-node rows in one bounded CONSTRUCT document', async () => {
    const { store, query } = httpStore([{ s: 'urn:root', p: 'urn:p', o: '_:select-local' }]);
    query.mockImplementation(async (sparql): Promise<QueryResult> => {
      if (sparql.includes('COUNT(*)')) return { type: 'bindings', bindings: [{ count: '1' }] };
      if (sparql.includes('CONSTRUCT')) return {
        type: 'quads', quads: [{ subject: 'urn:root', predicate: 'urn:p', object: '_:document', graph: '' }],
      };
      return { type: 'bindings', bindings: [{ s: 'urn:root', p: 'urn:p', o: '_:select-local' }] };
    });
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile: 'bounded-single-result', outputGraph: '',
    })).resolves.toEqual([{ subject: 'urn:root', predicate: 'urn:p', object: '_:document', graph: '' }]);
    expect(query.mock.calls.filter(([sparql]) => sparql.includes('CONSTRUCT'))).toHaveLength(1);
    expect(query.mock.calls.filter(([sparql]) => sparql.includes('COUNT(*)'))).toHaveLength(2);
  });

  it('rejects a server ignoring the single-result overflow LIMIT', async () => {
    const { store, query } = httpStore([row]);
    query.mockImplementation(async (sparql): Promise<QueryResult> => sparql.includes('COUNT(*)')
      ? { type: 'bindings', bindings: [{ count: '1' }] }
      : { type: 'bindings', bindings: [row, row, row] });
    await expect(readExactGraph(store, graph, {
      expectedQuadCount: 1, profile: 'bounded-single-result',
    })).rejects.toMatchObject({ code: 'INVALID_QUERY_RESULT' });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('bounded single-result payload boundary', () => {
  const graph = 'urn:test:payload';
  const row = { s: 'urn:s', p: 'urn:p', o: '"😀"' };
  const profile: BoundedGraphPayloadProfile = {
    maxRows: 2, maxResponseBytes: 1024, maxNQuadsBytes: 1024, maxHeapBytes: 1024,
    rowOverheadBytes: 160, heapAccounting: 'output-graph',
  };
  function payloadStore(result: unknown = { type: 'bindings', bindings: [row] }) {
    const store = new BlazegraphStore('http://store.test/query');
    const query = vi.spyOn(store, 'query').mockResolvedValue(result as QueryResult);
    return { store, query };
  }

  it('performs only one payload query and bounds graph-free UTF-8 while charging retained graph strings', async () => {
    const { store, query } = payloadStore();
    const outer = { innerStore: store, query: vi.fn((sparql: string, options?: QueryOptions) => store.query(sparql, options)) } as unknown as TripleStore;
    const signal = new AbortController().signal;
    const heapBytes = 160 + 2 * (row.s.length + row.p.length + row.o.length + graph.length);
    const result = await readBoundedGraphPayload(outer, graph, {
      expectedQuadCount: 1, outputGraph: graph, canonicalGraph: '',
      profile: { ...profile, maxNQuadsBytes: 24, maxHeapBytes: heapBytes },
      queryOptions: { source: 'test.payload', priority: 'background', signal, maxResponseBytes: 512 },
    });
    expect(result).toEqual({ status: 'read', canonicalBytes: 24, heapBytes,
      quads: [{ subject: row.s, predicate: row.p, object: row.o, graph }] });
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]![0]).toMatch(/SELECT \?s \?p \?o[\s\S]+LIMIT 2$/);
    expect(query.mock.calls[0]![0]).not.toMatch(/COUNT|OFFSET|ORDER BY/);
    expect(query.mock.calls[0]![1]).toEqual({ source: 'test.payload', priority: 'background', signal, maxResponseBytes: 512 });
    for (const [limit, reason] of [[{ maxNQuadsBytes: 23 }, 'canonical-byte-profile'],
      [{ maxHeapBytes: heapBytes - 1 }, 'heap-profile']] as const) {
      await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, canonicalGraph: '',
        profile: { ...profile, ...limit } })).resolves.toEqual({ status: 'refused', reason });
    }
  });

  it.each([
    null, { type: 'quads', quads: [] }, { type: 'bindings', bindings: null },
    { type: 'bindings', bindings: [null] }, { type: 'bindings', bindings: [{ s: 'urn:s', p: 'urn:p' }] },
    { type: 'bindings', bindings: [row, row, row] },
  ])('rejects malformed or unbounded SELECT results without fallback: %j', async result => {
    const { store, query } = payloadStore(result);
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile }))
      .rejects.toMatchObject({ code: 'INVALID_QUERY_RESULT' });
    expect(query).toHaveBeenCalledOnce();
  });

  it('rejects count mismatch and canonical duplicates through the shared integrity validator', async () => {
    const short = payloadStore({ type: 'bindings', bindings: [] });
    await expect(readBoundedGraphPayload(short.store, graph, { expectedQuadCount: 1, profile }))
      .rejects.toMatchObject({ code: 'QUAD_COUNT_MISMATCH', expected: 1, actual: 0 });
    const duplicate = payloadStore({ type: 'bindings', bindings: [
      { ...row, o: '"1"^^urn:type' }, { ...row, o: '"1"^^<urn:type>' },
    ] });
    await expect(readBoundedGraphPayload(duplicate.store, graph, { expectedQuadCount: 2, profile }))
      .rejects.toMatchObject({ code: 'INVALID_QUERY_RESULT' });
  });

  it('returns explicit capability, row, HTTP-byte and blank-node refusals without a second query', async () => {
    const { store, query } = payloadStore();
    const unsupported = { query: vi.fn() } as unknown as TripleStore;
    await expect(readBoundedGraphPayload(unsupported, graph, { expectedQuadCount: 1, profile }))
      .resolves.toEqual({ status: 'refused', reason: 'store-capability' });
    expect(unsupported.query).not.toHaveBeenCalled();
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 3, profile }))
      .resolves.toEqual({ status: 'refused', reason: 'row-profile' });
    expect(query).not.toHaveBeenCalled();
    query.mockRejectedValueOnce(new StoreResponseTooLargeError(1024, 1025));
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile }))
      .resolves.toEqual({ status: 'refused', reason: 'store-byte-profile' });
    query.mockResolvedValueOnce({ type: 'bindings', bindings: [{ ...row, o: '_:local' }] });
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile }))
      .resolves.toEqual({ status: 'refused', reason: 'blank-nodes' });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('does not let a caller raise the single-result row or physical response ceilings', async () => {
    const { store, query } = payloadStore();
    const enlarged = { ...profile, maxRows: Number.MAX_SAFE_INTEGER, maxResponseBytes: Number.MAX_SAFE_INTEGER };
    await expect(readBoundedGraphPayload(store, graph, {
      expectedQuadCount: EXACT_GRAPH_EXPORT_MAX_ROWS + 1, profile: enlarged,
    })).resolves.toEqual({ status: 'refused', reason: 'row-profile' });
    expect(query).not.toHaveBeenCalled();
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile: enlarged,
      queryOptions: { maxResponseBytes: Number.MAX_SAFE_INTEGER } })).resolves.toMatchObject({ status: 'read' });
    expect(query.mock.calls[0]![1]?.maxResponseBytes).toBe(EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES);
  });

  it('drains an uncooperative physical query before cancellation and propagates operational errors', async () => {
    const { store, query } = payloadStore();
    const controller = new AbortController();
    let drain!: (result: QueryResult) => void;
    query.mockImplementationOnce(() => new Promise(resolve => { drain = resolve; }));
    let settled = false;
    const cancellation = new Error('payload cancelled');
    const pending = readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile,
      queryOptions: { signal: controller.signal } }).finally(() => { settled = true; });
    const observed = pending.catch(error => error);
    controller.abort(cancellation);
    await Promise.resolve();
    expect(settled).toBe(false);
    drain({ type: 'bindings', bindings: [row] });
    expect(await observed).toBe(cancellation);
    expect(query).toHaveBeenCalledOnce();
    const unavailable = new Error('payload unavailable');
    query.mockRejectedValueOnce(unavailable);
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile })).rejects.toBe(unavailable);
  });

  it.each(['throw', 'reject'] as const)('isolates observation %s failures from the returned payload', async mode => {
    const { store, query } = payloadStore();
    const onQuerySettled = vi.fn(() => {
      if (mode === 'throw') throw new Error('observation failed');
      return Promise.reject(new Error('observation failed'));
    });
    await expect(readBoundedGraphPayload(store, graph, { expectedQuadCount: 1, profile, onQuerySettled }))
      .resolves.toMatchObject({ status: 'read' });
    await Promise.resolve();
    expect(onQuerySettled).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledOnce();
  });
});

describe('bounded HTTP query responses', () => {
  it.each([
    ['SPARQL HTTP', 'SELECT ?o WHERE { ?s ?p ?o }', () => new SparqlHttpStore({ queryEndpoint: 'http://store.test/query' })],
    ['SPARQL HTTP', 'ASK { ?s ?p ?o }', () => new SparqlHttpStore({ queryEndpoint: 'http://store.test/query' })],
    ['Blazegraph', 'SELECT ?o WHERE { ?s ?p ?o }', () => new BlazegraphStore('http://store.test/query')],
    ['Blazegraph', 'ASK { ?s ?p ?o }', () => new BlazegraphStore('http://store.test/query')],
  ])('rejects an oversized %s JSON response for %s before materialization', async (_name, sparql, makeStore) => {
    const originalFetch = globalThis.fetch;
    const body = JSON.stringify({
      head: { vars: ['o'] },
      results: {
        bindings: [{ o: { type: 'literal', value: 'x'.repeat(256) } }],
      },
    });
    globalThis.fetch = (async () => new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/sparql-results+json' },
    })) as typeof fetch;

    try {
      const store = makeStore();
      expect(asBoundedQueryResponseCapability(store)).toBe(store);
      await expect(store.query(
        sparql,
        { maxResponseBytes: 64 },
      )).rejects.toMatchObject({
        code: 'STORE_RESPONSE_TOO_LARGE',
        maxBytes: 64,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    ['SPARQL HTTP', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', () => new SparqlHttpStore({ queryEndpoint: 'http://store.test/query' })],
    ['SPARQL HTTP', 'DESCRIBE <urn:test:subject>', () => new SparqlHttpStore({ queryEndpoint: 'http://store.test/query' })],
    ['Blazegraph', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', () => new BlazegraphStore('http://store.test/query')],
    ['Blazegraph', 'DESCRIBE <urn:test:subject>', () => new BlazegraphStore('http://store.test/query')],
  ])('rejects an oversized %s N-Quads response for %s before parsing', async (_name, sparql, makeStore) => {
    const originalFetch = globalThis.fetch;
    // Deliberately malformed: parsing before enforcing the byte limit would
    // surface an RDF parser error instead of STORE_RESPONSE_TOO_LARGE.
    const body = `<urn:test:s> <urn:test:p> "unterminated-${'x'.repeat(256)}`;
    globalThis.fetch = (async () => new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/n-quads' },
    })) as typeof fetch;

    try {
      const store = makeStore();
      expect(asBoundedQueryResponseCapability(store)).toBe(store);
      await expect(store.query(sparql, { maxResponseBytes: 64 }))
        .rejects.toMatchObject({
          code: 'STORE_RESPONSE_TOO_LARGE',
          maxBytes: 64,
        });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
