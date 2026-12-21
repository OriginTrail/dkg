import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { bindToolCancellation } from '../src/tool-cancellation.js';
import { describe, expect, it } from 'vitest';
import { DkgClient } from '../src/client.js';
import { makeConfig } from './harness.js';

describe('DkgClient context-graph registration', () => {
  const makeClient = () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new DkgClient({
      config: makeConfig(),
      fetcher: (async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({
          registered: 'pca-private',
          onChainId: '42',
          txHash: '0xreg',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });
    return { client, calls };
  };

  it('serializes publishPolicy and a uint256-safe PCA id', async () => {
    const { client, calls } = makeClient();
    await client.registerContextGraph({
      id: 'did:dkg:context-graph:pca-private',
      accessPolicy: 1,
      publishPolicy: 0,
      pcaAccountId: 9007199254740993n,
    });

    expect(calls[0].url).toContain('/api/context-graph/register');
    expect(calls[0].body).toEqual({
      id: 'pca-private',
      accessPolicy: 1,
      publishPolicy: 0,
      pcaAccountId: '9007199254740993',
    });
  });

  it('rejects invalid PCA ids before making an HTTP request', async () => {
    const { client, calls } = makeClient();
    await expect(client.registerContextGraph({
      id: 'pca-private',
      pcaAccountId: '0',
    })).rejects.toThrow(/positive decimal integer/);
    expect(calls).toHaveLength(0);
  });
});

it('repeats a query on a temporary authority refusal under the same deadline', async () => {
  const calls: RequestInit[] = [];
  const client = new DkgClient({ config: makeConfig(), fetcher: async (_url, init) => {
    calls.push(init!);
    return calls.length === 1
      ? Response.json({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true }, { status: 503 })
      : Response.json({ result: { bindings: [] } });
  } });
  await client.query({ sparql: 'SELECT * WHERE { ?s ?p ?o }' });
  expect(calls).toHaveLength(2);
  expect(calls[1]!.signal).toBe(calls[0]!.signal);
  expect(calls[1]!.body).toBe(calls[0]!.body);
});

it('keeps the original publish refusal and never replays the mutation', async () => {
  const body = { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true };
  let calls = 0;
  const client = new DkgClient({ config: makeConfig(), fetcher: async () => {
    calls++;
    return Response.json(body, { status: 503 });
  } });
  await expect(client.knowledgeAssetPublish({ contextGraphId: 'cg', name: 'asset' })).rejects.toMatchObject({ status: 503, body });
  expect(calls).toBe(1);
});

it('cancels an MCP tool during a retry delay without sending another query', async () => {
  const server = new McpServer({ name: 'dkg', version: '1' });
  bindToolCancellation(server);
  const sent = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<void>();
  let calls = 0;
  const daemon = new DkgClient({ config: makeConfig(), fetcher: async () => {
    calls++;
    sent.resolve();
    return Response.json({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true }, { status: 503 });
  } });
  server.registerTool('query', {}, async () => {
    try {
      await daemon.query({ sparql: 'SELECT * WHERE { ?s ?p ?o }' });
      return { content: [] };
    } finally { retired.resolve(); }
  });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const controller = new AbortController();
    const call = client.callTool({ name: 'query' }, undefined, { signal: controller.signal });
    await sent.promise;
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await expect(call).rejects.toBeDefined();
    await retired.promise;
    expect(calls).toBe(1);
  } finally { await Promise.all([client.close(), server.close()]); }
});
