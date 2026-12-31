import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { openLargeCatalogStore, removeLargeCatalogGraphs } from '../../../scripts/lib/large-catalog-store.mjs';
import { loadLargeCatalog, unrelatedGraphNames } from '../test-live/large-catalog-fixture.js';

interface Request {
  method?: string;
  path?: string;
  /** The `queryId` parameter: the Blazegraph adapter names each SPARQL update, so it can cancel one it gives up on. */
  queryId: string | null;
  contentType: string;
  body: string;
}

const QUERY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function endpoint(kind: string, status = 204) {
  const requests: Request[] = [];
  const expectedPath = kind === 'blazegraph' ? '/namespace/catalog/sparql' : '/update';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, queryId: url.searchParams.get('queryId'),
      contentType: req.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('utf8') });
    const knownParameters = [...url.searchParams.keys()].every(key => key === 'queryId');
    res.statusCode = url.pathname === expectedPath && knownParameters && req.method === 'POST' ? status : 404;
    res.end(res.statusCode === 204 ? undefined : 'fixture store refused the write');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture server address');
  const base = `http://127.0.0.1:${address.port}`;
  const store = openLargeCatalogStore(kind, kind === 'blazegraph' ? base + expectedPath : base + '/');
  return { store, requests, expectedPath, async close() {
    await store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}

describe.each(['blazegraph', 'oxigraph-server'])('large catalog helper HTTP boundary (%s)', kind => {
  it('loads through the real adapter and removes only unrelated fixture graphs in bounded batches', async () => {
    const f = await endpoint(kind);
    try {
      const fixture = await loadLargeCatalog(f.store, { unrelatedGraphs: 3 });
      expect(fixture.graphCount).toBe(309);
      const inserted = f.requests.splice(0);
      expect(inserted.length).toBeGreaterThan(0);
      for (const request of inserted) {
        expect(request.method).toBe('POST');
        expect(request.path).toBe(f.expectedPath);
        expect(request.contentType).toContain(kind === 'blazegraph' ? 'text/x-nquads' : 'application/sparql-update');
        // Only a SPARQL update to Blazegraph is named: neither an N-Quads insert nor the generic endpoint's update is.
        expect(request.queryId).toBeNull();
        if (kind === 'oxigraph-server') expect(request.body).toMatch(/^INSERT DATA/);
      }
      const body = inserted.map(request => request.body).join('\n');
      for (const graph of [...fixture.smallGraphs, ...Array.from(unrelatedGraphNames()).slice(0, 3)]) {
        expect(body).toContain(`<${graph}>`);
      }
      expect(body).toContain('<http://schema.org/name> "orders"');
      expect(await removeLargeCatalogGraphs(f.store)).toBe(100_000);
      expect(f.requests).toHaveLength(50);
      const removed: string[] = [];
      for (const request of f.requests) {
        expect(request.method).toBe('POST');
        expect(request.path).toBe(f.expectedPath);
        expect(request.contentType).toContain('application/sparql-update');
        if (kind === 'blazegraph') expect(request.queryId).toMatch(QUERY_ID);
        else expect(request.queryId).toBeNull();
        const statements = request.body.split(' ;\n');
        expect(statements).toHaveLength(2_000);
        removed.push(...statements.map(statement => {
          expect(statement).toMatch(/^DROP SILENT GRAPH <[^>]+>$/);
          return statement.slice('DROP SILENT GRAPH <'.length, -1);
        }));
      }
      if (kind === 'blazegraph') expect(new Set(f.requests.map(request => request.queryId)).size).toBe(50);
      expect(removed).toEqual(Array.from(unrelatedGraphNames()));
      expect(removed.some(graph => fixture.smallGraphs.includes(graph))).toBe(false);
    } finally { await f.close(); }
  });

  it.each(['load', 'remove'])('propagates HTTP failure during %s', async command => {
    const f = await endpoint(kind, 503);
    try {
      await expect(command === 'load'
        ? loadLargeCatalog(f.store, { unrelatedGraphs: 3 })
        : removeLargeCatalogGraphs(f.store)).rejects.toThrow(/503/);
      // One request: an update that the store answered, even with an error, is not cancelled.
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0].path).toBe(f.expectedPath);
      if (kind === 'blazegraph' && command === 'remove') expect(f.requests[0].queryId).toMatch(QUERY_ID);
      else expect(f.requests[0].queryId).toBeNull();
    } finally { await f.close(); }
  });
});
