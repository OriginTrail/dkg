import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DkgClient } from '../src/client.js';
import { DkgToolServer } from '../src/tool-cancellation.js';
import { main } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { makeConfig } from './harness.js';
const bridge = vi.hoisted(() => ({ server: undefined as unknown }));
vi.mock('../src/bounded-stdio-transport.js', () => ({
  BoundedStdioServerTransport: class {
    constructor() {
      return bridge.server as object;
    }
  },
}));
vi.mock('../src/config.js', async (original) => ({
  ...(await original<typeof import('../src/config.js')>()),
  loadConfig: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(loadConfig).mockReturnValue(makeConfig());
  vi.stubEnv('DKG_ADAPTERS', '');
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('boots the real MCP server, advertises its tool families, and serves a daemon-backed request', async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  bridge.server = serverTransport;
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ contextGraphs: [{ id: 'team', name: 'Shared knowledge', callerInvolved: true }] }),
  );
  vi.stubGlobal('fetch', fetcher);
  const client = new Client({ name: 'startup-contract-test', version: '1.0.0' });
  try {
    await main(['node', 'umbrella-cli']);
    await client.connect(clientTransport);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of [
      'dkg_query',
      'dkg_memory_search',
      'dkg_knowledge_asset_create',
      'dkg_status',
      'dkg_send_message',
      'dkg_query_catalog_list',
    ])
      expect(tools).toContain(name);
    expect(new Set(tools).size).toBe(tools.length);
    const result = await client.callTool({ name: 'dkg_list_context_graphs', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('Shared knowledge') },
    ]);
    expect(fetcher).toHaveBeenCalledWith(
      'http://localhost:9200/api/context-graph/list',
      expect.objectContaining({ headers: { Authorization: 'Bearer test-token' } }),
    );
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('token=[set]'));
    expect(process.stderr.write).not.toHaveBeenCalledWith(expect.stringContaining('test-token'));
  } finally {
    await client.close();
    await serverTransport.close();
  }
});

it.each(['list', 'catalog'])('cancels a registered %s read during backoff', async kind => {
  const [transport, server] = InMemoryTransport.createLinkedPair();
  bridge.server = server;
  const client = new Client({ name: 'cancel', version: '1' });
  const fetcher = vi.fn(async () => Response.json(
    { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true }, { status: 503 },
  ));
  vi.stubGlobal('fetch', fetcher);
  const list = DkgClient.prototype.listProjects;
  let finished = false;
  const catalog = DkgClient.prototype.readQueryCatalog;
  vi.spyOn(DkgClient.prototype, 'listProjects').mockImplementation(async function (this: DkgClient) {
    try { return await list.call(this); } finally { finished = true; }
  });
  vi.spyOn(DkgClient.prototype, 'readQueryCatalog').mockImplementation(async function (this: DkgClient, id: string) {
    try { return await catalog.call(this, id); } finally { finished = true; }
  });
  try {
    await main(['node', 'umbrella-cli']);
    await client.connect(transport);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const controller = new AbortController();
    const call = client.callTool(kind === 'catalog'
      ? { name: 'dkg_query_catalog_list', arguments: { projectId: 'sample' } }
      : { name: 'dkg_list_context_graphs', arguments: {} }, undefined, { signal: controller.signal });
    for (let turn = 0; turn < 20 && !timers.mock.calls.some(([, delay]) => delay === 1000); turn++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(timers.mock.calls.some(([, delay]) => delay === 1000)).toBe(true);
    expect(finished).toBe(false);
    controller.abort();
    await expect(call).rejects.toBeDefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(finished).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await client.close();
    await server.close();
  }
});

it('dispatches the supplied CLI arguments and exits without starting an MCP transport', async () => {
  const exit = new Error('intercepted process exit');
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw exit;
  });
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  await expect(main(['node', 'umbrella-cli', 'help'])).rejects.toBe(exit);
  expect(process.exit).toHaveBeenCalledWith(0);
  expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('USAGE'));
  expect(loadConfig).not.toHaveBeenCalled();
});

it('does not self-start when imported by an evaluator without a script argument', async () => {
  vi.resetModules();
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node']);
  const config = await import('../src/config.js');
  vi.mocked(config.loadConfig).mockClear();
  await import('../src/index.js');
  expect(config.loadConfig).not.toHaveBeenCalled();
});

it.each(['stack', 'message', 'string'] as const)(
  'direct entrypoint reports fatal %s failures and exits nonzero',
  async (kind) => {
    vi.resetModules();
    vi.spyOn(process, 'argv', 'get').mockReturnValue([
      'node',
      fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    ]);
    const failure = kind === 'string' ? 'configuration failed' : new Error('configuration failed');
    if (kind === 'message' && failure instanceof Error) failure.stack = undefined;
    const config = await import('../src/config.js');
    vi.mocked(config.loadConfig).mockImplementation(() => {
      throw failure;
    });
    // In production exit terminates the process; returning here lets us inspect
    // the terminal error handler, whose final action is exit(1).
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await import('../src/index.js');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('[dkg-mcp] fatal:'));
    expect(process.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining('configuration failed'),
    );
  },
);

it.each(['backoff', 'read', 'body', 'publish'] as const)('honors cancellation after callback replacement during %s', async mode => {
  const [transport, endpoint] = InMemoryTransport.createLinkedPair();
  const server = new DkgToolServer({ name: 'update', version: '1' });
  const client = new Client({ name: 'caller', version: '1' });
  let observe!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>(resolve => { observe = resolve; });
  let release!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const signal = init!.signal!;
    if (mode === 'body') return new Response(new ReadableStream({
      pull(controller) {
        observe(signal);
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    }, { highWaterMark: 0 }), { status: 200 });
    observe(signal);
    if (mode === 'backoff') return Response.json(
      { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true }, { status: 503 });
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      void pending.then(resolve);
    });
  });
  const daemon = new DkgClient({ config: makeConfig(), fetcher, readRequestSignal: server.readRequestSignal });
  const tool = server.registerTool('probe', {}, async () => ({ content: [] }));
  const finished = vi.fn();
  tool.update({ description: 'check cancellation' });
  tool.update({ callback: async () => {
    try {
      if (mode === 'publish') await daemon.knowledgeAssetPublish({ contextGraphId: 'cg', name: 'asset' });
      else await daemon.listProjects();
      return { content: [] };
    } finally { finished(); }
  } });
  try {
    await server.connect(endpoint);
    await client.connect(transport);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const controller = new AbortController();
    const call = client.callTool({ name: 'probe', arguments: {} }, undefined, { signal: controller.signal });
    const signal = await entered;
    if (mode === 'backoff') {
      for (let turn = 0; turn < 20 && !timers.mock.calls.some(([, ms]) => ms === 1000); turn++)
        await new Promise(resolve => setImmediate(resolve));
      expect(timers.mock.calls.some(([, ms]) => ms === 1000)).toBe(true);
    }
    controller.abort();
    await expect(call).rejects.toBeDefined();
    await new Promise(resolve => setImmediate(resolve));
    expect(signal.aborted).toBe(mode !== 'publish');
    expect(finished).toHaveBeenCalledTimes(mode === 'publish' ? 0 : 1);
    release(Response.json({}));
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    release(Response.json({}));
    vi.restoreAllMocks();
    vi.useRealTimers();
    await client.close();
    await server.close();
  }
});

it.each(['empty', 'input'])('isolates overlapping calls when cancelling %s and leaves resources independent', async cancelled => {
  const [transport, endpoint] = InMemoryTransport.createLinkedPair();
  const server = new DkgToolServer({ name: 'overlap', version: '1' });
  const client = new Client({ name: 'caller', version: '1' });
  const calls: Array<{ signal: AbortSignal; resolve: (response: Response) => void }> = [];
  const daemon = new DkgClient({
    config: makeConfig(), readRequestSignal: server.readRequestSignal,
    fetcher: async (_url, init) => new Promise<Response>((resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      calls.push({ signal, resolve });
    }),
  });
  const read = async () => {
    await daemon.listProjects();
    return { content: [{ type: 'text' as const, text: 'done' }] };
  };
  const began = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  server.registerTool('empty', {}, async () => {
    began.resolve();
    await resume.promise;
    return read();
  });
  const other = server.registerTool('input', { inputSchema: { id: z.string() } }, async () => ({ content: [] }));
  other.update({ callback: read });
  server.registerResource('info', 'dkg://info', {}, async uri => ({
    contents: [{ uri: uri.href, text: server.readRequestSignal() ? 'tool' : 'resource' }],
  }));
  try {
    await server.connect(endpoint);
    await client.connect(transport);
    const cancel = new AbortController();
    const first = client.callTool({ name: 'empty', arguments: {} }, undefined,
      cancelled === 'empty' ? { signal: cancel.signal } : {});
    await began.promise;
    const second = client.callTool({ name: 'input', arguments: { id: 'second' } }, undefined,
      cancelled === 'input' ? { signal: cancel.signal } : {});
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    resume.resolve();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    const [aborted, live] = cancelled === 'input' ? calls : [...calls].reverse();
    cancel.abort();
    await expect(cancelled === 'input' ? second : first).rejects.toBeDefined();
    await vi.waitFor(() => expect(aborted!.signal.aborted).toBe(true));
    expect(live!.signal.aborted).toBe(false);
    live!.resolve(Response.json({ contextGraphs: [] }));
    await expect(cancelled === 'input' ? first : second).resolves.toMatchObject({ content: [{ type: 'text', text: 'done' }] });
    await expect(client.readResource({ uri: 'dkg://info' })).resolves.toMatchObject({ contents: [{ text: 'resource' }] });
  } finally {
    resume.resolve();
    for (const call of calls) call.resolve(Response.json({}));
    await client.close();
    await server.close();
  }
});
