import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { BlazegraphStore } from '@origintrail-official/dkg-storage';
import { QUERY_CATALOG_MAX_RESPONSE_BYTES } from '@origintrail-official/dkg-query';
import { handleQueryRoutes, API_QUERY_MAX_STORE_RESPONSE_BYTES } from '../src/daemon/routes/query.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(['catalog', 'result'] as const)('classifies a real oversized %s stream through unscoped agent admission and /api/query', async target => {
  const agent = await DKGAgent.create({ name: 'query-internal-limit', listenPort: 0, enableMdns: false, syncOnConnectEnabled: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false, sharedMemoryTtlMs: 0 });
  await agent.start();
  const remote = new BlazegraphStore('http://fixture.invalid/sparql');
  const chunk = new Uint8Array(64 * 1024).fill(32);
  let produced = 0;
  const cancel = vi.fn();
  const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { produced += chunk.byteLength; controller.enqueue(chunk); if (produced > API_QUERY_MAX_STORE_RESPONSE_BYTES + 4 * chunk.byteLength) controller.close(); }, cancel,
  }), { headers: { 'content-type': 'application/sparql-results+json' } }));
  vi.stubGlobal('fetch', fetcher);
  const original = agent.store.query.bind(agent.store);
  const streamed: Array<{ sparql: string; maxBytes?: number }> = [];
  vi.spyOn(agent.store, 'query').mockImplementation((sparql, options) => {
    const catalog = options?.source === 'agent.query.privateGraphAccessPolicy';
    if ((target === 'catalog' && catalog) || (target === 'result' && sparql.includes('?s ?p ?o') && options?.source === 'api.query')) {
      streamed.push({ sparql, maxBytes: options?.maxResponseBytes });
      return remote.query(sparql, options);
    }
    return original(sparql, options);
  });
  const req = Object.assign(new EventEmitter(), {
    method: 'POST', aborted: false,
    __dkgPrebufferedBody: Buffer.from(JSON.stringify({ sparql: 'SELECT ?s WHERE { ?s ?p ?o }' })),
  });
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, headersSent: false, writableEnded: false, statusCode: 0, body: '', headers: {},
    writeHead(status: number, headers: Record<string, string>) { this.statusCode = status; this.headers = headers; this.headersSent = true; return this; },
    end(body = '') { this.body = body; this.writableEnded = true; return this; },
  });
  const tracker = { start: vi.fn(), startPhase: vi.fn(), completePhase: vi.fn(), complete: vi.fn(), fail: vi.fn(), cancel: vi.fn() };
  try {
    await handleQueryRoutes({ req, res, agent, tracker, path: '/api/query', url: new URL('http://localhost/api/query'),
      requestAgentAddress: '', validTokens: new Set(), authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }),
    } as unknown as RequestContext);
    const ceiling = target === 'catalog' ? QUERY_CATALOG_MAX_RESPONSE_BYTES : API_QUERY_MAX_STORE_RESPONSE_BYTES;
    expect(res.statusCode).toBe(target === 'catalog' ? 503 : 413);
    expect(JSON.parse(res.body)).toMatchObject(target === 'catalog'
      ? { code: 'STORE_INTERNAL_LIMIT', retryable: true, limitName: 'QUERY_CATALOG_MAX_RESPONSE_BYTES' }
      : { code: 'QUERY_RESULT_TOO_LARGE' });
    expect(streamed).toHaveLength(1);
    expect(streamed[0]!.maxBytes).toBe(ceiling);
    if (target === 'catalog') expect(streamed[0]!.sparql).toContain('"private"');
    expect(produced).toBeGreaterThan(ceiling);
    expect(produced).toBeLessThanOrEqual(ceiling + 2 * chunk.byteLength);
    expect(cancel).toHaveBeenCalledOnce();
    expect(tracker.complete).not.toHaveBeenCalled();
  } finally { await agent.stop(); await agent.store.close(); await remote.close(); }
}, 15_000);
