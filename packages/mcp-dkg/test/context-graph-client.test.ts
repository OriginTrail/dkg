import { describe, expect, it } from 'vitest';
import { DkgClient, DkgHttpError } from '../src/client.js';
import { FakeServer, makeConfig } from './harness.js';
import { registerAssertionTools } from '../src/tools/assertions.js';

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

it.each(['CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE'])('keeps the original publish refusal and never replays the mutation (%s)', async code => {
  const body = { code, retryable: true };
  let calls = 0;
  const client = new DkgClient({ config: makeConfig(), fetcher: async () => {
    calls++;
    return Response.json(body, { status: 503 });
  } });
  await expect(client.knowledgeAssetPublish({ contextGraphId: 'cg', name: 'asset' })).rejects.toMatchObject({ status: 503, body });
  expect(calls).toBe(1);
});

it('retries a catalog read on a temporary authority refusal', async () => {
  let calls = 0;
  const client = new DkgClient({
    config: makeConfig(),
    fetcher: async () => ++calls === 1
      ? Response.json({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true }, { status: 503 })
      : Response.json({ items: [] }),
  });
  await expect(client.readQueryCatalog('cg')).resolves.toEqual({ items: [] });
  expect(calls).toBe(2);
});

it('keeps HTTP 503 and warns about uncertain submission when the publish error body times out', async () => {
  const server = new FakeServer();
  let attempts = 0;
  const config = makeConfig();
  const client = new DkgClient({ config, readTimeoutMs: 100, longTimeoutMs: 100, fetcher: async (url, init) => {
    expect(String(url)).toContain('/vm/publish');
    attempts++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"receipt lookup'));
        init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true });
      },
    }), { status: 503 });
  } });
  registerAssertionTools(server.asMcpServer(), client, config);
  const result = await server.call('dkg_knowledge_asset_publish', { name: 'doc' });
  expect(result.isError).toBeFalsy();
  expect(result.content[0].text).toContain('HTTP 503');
  expect(result.content[0].text).toContain('outcome unknown');
  expect(result.content[0].text).toContain('dkg_knowledge_asset_history');
  expect(attempts).toBe(1);
  await expect(client.knowledgeAssetPublish({ name: 'doc', contextGraphId: 'cg' })).rejects.toMatchObject({
    name: 'DkgOutcomeUnknownError', reason: 'response-body-timeout', status: 503, code: 'OUTCOME_UNKNOWN',
  });
});

it.each([
  [503, 'UND_ERR_BODY_TIMEOUT', 'response-body-timeout'],
  [503, 'UND_ERR_SOCKET', 'response-body-failure'],
  [200, 'UND_ERR_SOCKET', 'response-body-failure'],
  [409, 'UND_ERR_SOCKET', 'refused'],
] as const)('classifies an interrupted publish after HTTP %s and %s before expiry', async (status, code, reason) => {
  const server = new FakeServer();
  const config = makeConfig();
  const failure = new TypeError('terminated', { cause: { code } });
  const signals: AbortSignal[] = [];
  const client = new DkgClient({ config, fetcher: async (_url, init) => {
    signals.push(init!.signal!);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"receipt'));
        queueMicrotask(() => controller.error(failure));
      },
    }), { status });
  } });
  registerAssertionTools(server.asMcpServer(), client, config);
  const result = await server.call('dkg_knowledge_asset_publish', { name: 'doc' });
  expect(result.content[0].text).toContain(`HTTP ${status}`);
  expect(signals).toHaveLength(1);
  expect(signals[0]!.aborted).toBe(false);
  const call = client.knowledgeAssetPublish({ name: 'doc', contextGraphId: 'cg' });
  if (reason === 'refused') {
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('outcome unknown');
    await expect(call).rejects.toBeInstanceOf(DkgHttpError);
    await expect(call).rejects.toMatchObject({ status });
  } else {
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('outcome unknown');
    expect(result.content[0].text).toContain('dkg_knowledge_asset_history');
    await expect(call).rejects.toMatchObject({
      name: 'DkgOutcomeUnknownError', reason, status, code: 'OUTCOME_UNKNOWN', cause: failure,
    });
  }
  expect(signals).toHaveLength(2);
});

it('keeps the original read deadline while consuming an incomplete 200 response', async () => {
  const caller = new AbortController();
  let attempts = 0;
  const client = new DkgClient({ config: makeConfig(), readTimeoutMs: 100, longTimeoutMs: 100, readRequestSignal: () => caller.signal,
    fetcher: async (_url, init) => {
      attempts++;
      const signal = init!.signal!;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"items":['));
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      }));
    },
  });
  await expect(client.readQueryCatalog('cg')).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(caller.signal.aborted).toBe(false);
  expect(attempts).toBe(1);
}, 2_000);

it('reports the original HTTP status once when a read loses the error body', async () => {
  let requests = 0;
  const client = new DkgClient({ config: makeConfig(), fetcher: async () => {
    requests++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"busy'));
        queueMicrotask(() => controller.error(new TypeError('stream interrupted')));
      },
    }), { status: 503 });
  } });
  const read = client.query({ sparql: 'SELECT * WHERE { ?s ?p ?o }' });
  await expect(read).rejects.toBeInstanceOf(DkgHttpError);
  await expect(read).rejects.toMatchObject({ status: 503 });
  expect(requests).toBe(1);
});
