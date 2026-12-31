import { createServer } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { GraphComputer } from '../../graph-computer/src/index.js';
import { bindingInput, cleanupRuntimeFixtures, fixture, graph, operation, ownerWallet, request } from './_helpers/semantic-runtime-api-fixture.js';

afterEach(cleanupRuntimeFixtures);

it('traverses approval pages with long filters over HTTP using the default header limit', async () => {
  const f = await fixture();
  expect((await f.activate()).status).toBe(201);
  const secondOperation = operation + ':second';
  expect((await request(f.target, 'owner', 'POST', '/api/programs/bindings', {
    binding: { ...bindingInput(), operationIri: secondOperation },
  })).status).toBe(201);
  // Keep Node's normal HTTP parser/header limit; only bridge accepted requests into the route fixture.
  const server = createServer(async (req, res) => {
    try {
      const result = await request(f.target, 'owner', req.method!, req.url!, undefined, {
        wallet: ownerWallet, headers: req.headers as Record<string, string>,
      });
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    } catch (error) {
      console.error(error);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"the route failed"}');
    }
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = new GraphComputer({ nodeUrl: `http://127.0.0.1:${port}`, peerId: f.agent.peerId, signer: ownerWallet, retries: 0 });
    const filters = { graphId: graph, limit: 1,
      excludeProgramPrefixes: Array.from({ length: 4 }, (_, i) => `urn:excluded:${i}:` + 'x'.repeat(2000)) };
    const first = await client.programs.listApprovalsPage(filters);
    expect(first.items.map(item => item.operationIri)).toEqual([operation]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await client.programs.listApprovalsPage({ ...filters, cursor: first.nextCursor! });
    expect(second.items.map(item => item.operationIri)).toEqual([secondOperation]);
    expect(second.nextCursor).toBeNull();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
