import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { decodeSparqlSelectResponse, readSparqlSelectRows } from '../src/adapters/sparql-query-response.js';
import { BlazegraphInventory, BLAZEGRAPH_GRAPH_LIST_QUERY, GRAPH_LIST_ACCEPT } from '../src/adapters/blazegraph-graph-list.js';
import { createManagedOxigraphSparqlStoreV1 } from '../src/adapters/sparql-http.js';
import { STORE_GRAPH_CATALOG_MAX_BYTES_ENV } from '../src/graph-catalog-internal-limit.js';
import type * as TsvDecoding from '../src/sparql-tsv-query-result.js';

/**
 * The HTTP adapters read a store's complete graph list one graph per line, in
 * SPARQL TSV, and decode it as a stream that lets other work run between
 * chunks (`yieldBetweenChunks`, tested on the decoder itself). Every other TSV
 * read keeps decoding straight through.
 */
const decodes = vi.hoisted(() => [] as Array<boolean | undefined>);
vi.mock('../src/sparql-tsv-query-result.js', async (importOriginal) => {
  const original = await importOriginal<typeof TsvDecoding>();
  return {
    ...original,
    decodeSparqlTsvSelectResponse: (...args: Parameters<typeof original.decodeSparqlTsvSelectResponse>) => {
      decodes.push(args[1]?.yieldBetweenChunks);
      return original.decodeSparqlTsvSelectResponse(...args);
    },
    readSparqlTsvRows: (...args: Parameters<typeof original.readSparqlTsvRows>) => {
      decodes.push(args[1]?.yieldBetweenChunks);
      return original.readSparqlTsvRows(...args);
    },
  };
});

const encoder = new TextEncoder();
function chunked(chunks: readonly string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/tab-separated-values' } });
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  decodes.length = 0;
});

/** Answer every request with `answer`, and record each request's body and Accept header. */
function serve(answer: (body: string) => Response): Array<{ body: string; accept: string }> {
  const requests: Array<{ body: string; accept: string }> = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    requests.push({ body, accept: new Headers(init?.headers).get('accept') ?? '' });
    return answer(body);
  }) as typeof fetch;
  return requests;
}

// IRIs as a TSV answer writes them: `\u` and `\U` escapes, and a hidden staging graph.
const BODY = [
  '?g\n<urn:graph-list:one>\n<did:dkg:context-graph:caf\\u00E9>\n',
  '<urn:dkg:internal:atomic-graph-replace:staged>\n<urn:graph-list:smile-\\U0001F600>\n',
];
const LISTED = ['urn:graph-list:one', 'did:dkg:context-graph:café', 'urn:graph-list:smile-😀'];
const BLAZEGRAPH = 'http://blazegraph.invalid/bigdata/namespace/kb/sparql';
const JSON_BODY = JSON.stringify({ head: { vars: ['g'] }, results: { bindings: [
  { g: { type: 'uri', value: 'urn:graph-list:one' } },
  { g: { type: 'uri', value: 'urn:dkg:internal:atomic-graph-replace:staged' } },
] } });

function withContentType(response: Response, contentType: string | null): Response {
  if (contentType === null) response.headers.delete('content-type');
  else response.headers.set('content-type', contentType);
  return response;
}

describe('BlazegraphStore.listGraphs', () => {
  it('filters normalized graph names while streaming and retains fresh visibility across prefix reads', async () => {
    let calls = 0;
    const requests = serve(() => ++calls === 1 ? chunked(BODY) : chunked(['?g\n<urn:graph-list:new>\n']));
    const store = new BlazegraphStore(BLAZEGRAPH);
    const graphs = [LISTED[0]!, LISTED[2]!];
    const bytes = Buffer.byteLength(JSON.stringify(graphs));
    expect(await store.readGraphInventory('urn:graph-list:', { maxResponseBytes: bytes }))
      .toEqual({ graphs, materializedBytes: bytes });
    expect((await store.readGraphInventory('urn:graph-list:')).graphs).toEqual(['urn:graph-list:new']);
    expect(requests.map(r => r.body)).toEqual([BLAZEGRAPH_GRAPH_LIST_QUERY, BLAZEGRAPH_GRAPH_LIST_QUERY]);
  });

  it('preserves complete and caller budgets and JSON fallback when the prefix discards rows', async () => {
    serve(() => new Response(JSON_BODY));
    const store = new BlazegraphStore(BLAZEGRAPH);
    expect(await store.readGraphInventory('urn:other:', { maxResponseBytes: 2 })).toEqual({ graphs: [], materializedBytes: 2 });
    await expect(store.readGraphInventory('urn:', { maxResponseBytes: 2 })).rejects.toMatchObject({ maxBytes: 2 });
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, '32');
    serve(() => chunked(BODY));
    await expect(store.readGraphInventory('urn:other:')).rejects.toMatchObject({ code: 'STORE_INTERNAL_LIMIT' });
  });

  it.each(['tsv', 'json'])('hides staging graphs even when the prefix matches them (%s)', async format => {
    serve(() => format === 'tsv' ? chunked(BODY) : new Response(JSON_BODY));
    const store = new BlazegraphStore(BLAZEGRAPH);
    expect(await store.readGraphInventory('urn:dkg:internal:atomic-graph-replace:', { maxResponseBytes: 2 }))
      .toEqual({ graphs: [], materializedBytes: 2 });
  });

  it('charges discarded rows even with no HTTP wire limit', () => {
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, '32');
    const inventory = new BlazegraphInventory('urn:keep');
    inventory.consume('urn:discarded:012345678901234567890');
    inventory.consume('urn:keep');
    expect(() => inventory.finish()).toThrow(expect.objectContaining({ code: 'STORE_INTERNAL_LIMIT' }));
  });

  it.each(['tsv', 'json'])('delivers the same ordered bindings when consuming or collecting %s', async format => {
    const response = () => format === 'tsv' ? chunked(BODY) : new Response(JSON_BODY);
    const options = { fallback: 'json', managedOxigraph: false, operation: 'listGraphs' } as const;
    const rows: Array<Record<string, string>> = [];
    expect(await readSparqlSelectRows(response(), options, row => rows.push(row))).toEqual(['g']);
    const staged = 'urn:dkg:internal:atomic-graph-replace:staged';
    const expected = (format === 'tsv'
      ? ['urn:graph-list:one', 'did:dkg:context-graph:café', staged, 'urn:graph-list:smile-😀']
      : ['urn:graph-list:one', staged]).map(g => ({ g }));
    expect(rows).toEqual(expected);
    expect(await decodeSparqlSelectResponse(response(), options)).toEqual({ type: 'bindings', variables: ['g'], bindings: expected });
  });

  it('checks managed Oxigraph cancellation on both SELECT paths before parsing the error line', async () => {
    const response = () => chunked(['?g\n<urn:keep>\n', 'The SPARQL operation has been cancelled\n']);
    const options = { fallback: 'tsv', managedOxigraph: true, operation: 'listGraphs' } as const;
    const consume = vi.fn();
    const timeout = { code: 'STORE_OPERATION_TIMEOUT', backend: 'oxigraph-server', operation: 'listGraphs' };
    await expect(readSparqlSelectRows(response(), options, consume)).rejects.toMatchObject(timeout);
    expect(consume.mock.calls).toEqual([[{ g: 'urn:keep' }]]);
    await expect(decodeSparqlSelectResponse(response(), options)).rejects.toMatchObject(timeout);
  });

  it('checks discarded graphs before the remaining inventory arrives', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c; } }));
    serve(() => withContentType(response, GRAPH_LIST_ACCEPT));
    const store = new BlazegraphStore(BLAZEGRAPH);
    const visible = vi.spyOn(store, 'graphEnumerationVisibility');
    const read = store.readGraphInventory('urn:keep');
    stream.enqueue(encoder.encode('?g\n<urn:discard>\n'));
    const firstRow = vi.waitFor(() => expect(visible).toHaveBeenCalledWith('urn:discard')).finally(() => {
      stream.enqueue(encoder.encode('<urn:keep>\n'));
      stream.close();
    });
    const [inventory] = await Promise.all([read, firstRow]);
    const graphs = ['urn:keep'];
    expect(inventory).toEqual({ graphs, materializedBytes: Buffer.byteLength(JSON.stringify(graphs)) });
  });

  it('reports the physical row number after discarded rows', async () => {
    serve(() => chunked(['?g\n<urn:other>\n<urn:another>\n<urn:malformed>\t<urn:extra>\n']));
    await expect(new BlazegraphStore(BLAZEGRAPH).readGraphInventory('urn:kept:')).rejects.toThrow(/row 2/);
  });

  it('asks for the list one graph per line, decodes it as a stream with its escapes, and drops hidden graphs', async () => {
    const requests = serve(() => chunked(BODY));
    expect(await new BlazegraphStore(BLAZEGRAPH).listGraphs()).toEqual(LISTED);
    expect(requests).toEqual([{ body: BLAZEGRAPH_GRAPH_LIST_QUERY, accept: GRAPH_LIST_ACCEPT }]);
    expect(decodes).toEqual([true]);
  });

  it('answers the internal catalog limit, not a caller limit, when the list is too large', async () => {
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, '32');
    serve(() => chunked(BODY));
    await expect(new BlazegraphStore(BLAZEGRAPH).listGraphs({ maxResponseBytes: 1 })).rejects.toMatchObject({
      code: 'STORE_INTERNAL_LIMIT', limitName: 'STORE_GRAPH_CATALOG_MAX_BYTES', limitBytes: 32,
    });
  });

  it.each([null, 'application/octet-stream', 'application/sparql-results+json'])
  ('keeps the JSON fallback without a TSV declaration (%s)', async (contentType) => {
    serve(() => withContentType(new Response(JSON_BODY), contentType));
    expect(await new BlazegraphStore(BLAZEGRAPH).listGraphs()).toEqual(['urn:graph-list:one']);
    expect(decodes).toEqual([]);
  });

  it('enforces the graph catalog byte limit on the JSON fallback too', async () => {
    vi.stubEnv(STORE_GRAPH_CATALOG_MAX_BYTES_ENV, '32');
    serve(() => withContentType(new Response(JSON_BODY), null));
    await expect(new BlazegraphStore(BLAZEGRAPH).listGraphs()).rejects.toMatchObject({
      code: 'STORE_INTERNAL_LIMIT', limitName: 'STORE_GRAPH_CATALOG_MAX_BYTES', limitBytes: 32,
    });
  });
});

describe('the graph list of a managed oxigraph-server', () => {
  const managed = () => createManagedOxigraphSparqlStoreV1({ queryEndpoint: 'http://127.0.0.1:7878/query' }, {});

  it.each([null, 'application/octet-stream', 'TEXT/TAB-SEPARATED-VALUES; charset=utf-8'])
  ('keeps the TSV fallback without a JSON declaration (%s)', async (contentType) => {
    serve(() => withContentType(chunked(BODY), contentType));
    const store = managed();
    try {
      expect(await store.listGraphs()).toEqual(LISTED);
      expect(decodes).toEqual([true]);
    } finally { await store.close(); }
  });

  it('keeps explicit JSON proxy responses on the buffered path', async () => {
    serve(() => withContentType(new Response(JSON_BODY), 'application/sparql-results+json'));
    const store = managed();
    try {
      expect(await store.listGraphs()).toEqual(['urn:graph-list:one']);
      expect(decodes).toEqual([]);
    } finally { await store.close(); }
  });

  it('is decoded as a stream that lets other work run between chunks; another SELECT is not', async () => {
    serve((body) => body.startsWith('SELECT ?g') ? chunked(BODY) : chunked(['?s\n<urn:graph-list:s>\n']));
    const store = managed();
    try {
      expect(await store.listGraphs()).toEqual(LISTED);
      expect(await store.query('SELECT ?s WHERE { ?s ?p ?o }')).toMatchObject({ bindings: [{ s: 'urn:graph-list:s' }] });
      expect(decodes).toEqual([true, false]);
    } finally {
      await store.close();
    }
  });
});

const server = process.env.OXIGRAPH_SERVER_URL;
if (server) {
  describe('the graph list of a managed oxigraph-server (live server)', () => {
    it('lists graphs whose names need escapes', async () => {
      const store = createManagedOxigraphSparqlStoreV1({ queryEndpoint: `${server}/query`, updateEndpoint: `${server}/update` }, {});
      const root = `urn:graph-list:${randomUUID()}`;
      const graphs = [`${root}:café`, `${root}:smile-😀`, `${root}:a%20b`, `${root}:plain`];
      try {
        await store.insert(graphs.map((graph, i) => ({ subject: `${root}:s${i}`, predicate: 'urn:p', object: '"x"', graph })));
        expect((await store.listGraphs()).filter((graph) => graph.startsWith(root)).sort()).toEqual([...graphs].sort());
        expect(decodes).toContain(true);
      } finally {
        for (const graph of graphs) await store.dropGraph(graph);
        await store.close();
      }
    });
  });
}
