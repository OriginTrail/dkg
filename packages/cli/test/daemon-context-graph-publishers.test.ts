// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 publisher-list routes, in process over a stub agent: the read, the
 * two changes with the caller the agent checks, and the answer for each
 * refusal. The read's caller gate is in context-graph-route-read-authority.test.ts.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/api-client.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handleContextGraphPublishers, publisherListErrorResponse } from '../src/daemon/routes/context-graph-publishers.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'team-graph';
const CALLER = '0x2222222222222222222222222222222222222222';
const AUTHOR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const LISTED = { contextGraphId: CG, onChainId: '9', publishers: [AUTHOR] };

function fixture(opts: { method?: string; path: string; body?: string; operator?: boolean; agent?: Record<string, unknown> }) {
  const req = Object.assign(new EventEmitter(), {
    method: opts.method ?? 'GET', url: opts.path, headers: {}, aborted: false,
    __dkgPrebufferedBody: Buffer.from(opts.body ?? '{}'),
  });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0, body: '', headers: {} as Record<string, unknown>, destroyed: false, writableEnded: false,
    writeHead(status: number, headers?: Record<string, unknown>) { this.statusCode = status; Object.assign(this.headers, headers); },
    setHeader(key: string, value: unknown) { this.headers[key] = value; },
    end(body = '') { this.body = body; this.writableEnded = true; },
  });
  const agent = {
    listContextGraphs: vi.fn(async () => [{ id: CG, uri: `did:dkg:context-graph:${CG}`, subscribed: true, synced: true }]),
    getContextGraphPublishers: vi.fn(async () => LISTED),
    changeContextGraphPublishers: vi.fn(async () => ({ ...LISTED, changed: [AUTHOR], txHash: '0xfeed' })),
    ...opts.agent,
  };
  const url = new URL(opts.path, 'http://localhost');
  const ctx = {
    req, res, agent, path: url.pathname, url, requestAgentAddress: CALLER,
    authentication: requestAuthentication(opts.operator ? { kind: 'nodeOperator' } : { kind: 'agent', agentAddress: CALLER }),
  } as unknown as RequestContext;
  return { ctx, res, agent, json: () => JSON.parse(res.body) };
}

describe('publisher-list routes', () => {
  it('reads the list for a caller the read gate admits', async () => {
    const h = fixture({ path: `/api/context-graph/${CG}/publishers`, operator: true });
    await expect(handleContextGraphPublishers(h.ctx)).resolves.toBe(true);
    expect(h.res.statusCode).toBe(200);
    expect(h.json()).toEqual(LISTED);
    expect(h.agent.getContextGraphPublishers).toHaveBeenCalledWith(CG);
  });

  it.each(['add', 'remove'] as const)('%s-publishers passes the change and the requesting agent to the agent', async (change) => {
    const h = fixture({
      method: 'POST', path: `/api/context-graph/${CG}/${change}-publishers`, body: JSON.stringify({ publishers: [AUTHOR] }),
    });
    await handleContextGraphRoutes(h.ctx);
    expect(h.res.statusCode).toBe(200);
    expect(h.json()).toEqual({ ...LISTED, changed: [AUTHOR], txHash: '0xfeed' });
    expect(h.agent.changeContextGraphPublishers).toHaveBeenCalledWith(CG, change, [AUTHOR], CALLER);
  });

  it('answers each refusal the agent or the chain names', async () => {
    const refusals: Array<[Error, number]> = [
      [Object.assign(new Error('publishers must name at least one address.'), { code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS' }), 400],
      [Object.assign(new Error('owned by another wallet'), { code: 'CONTEXT_GRAPH_OWNER_NOT_HELD' }), 403],
      [new Error(`Only the context graph curator can change its publisher list for "${CG}".`), 403],
      [Object.assign(new Error('not registered on-chain'), { code: 'CG_NOT_REGISTERED' }), 409],
      [Object.assign(new Error('older than 10.1.0'), { code: 'CONTEXT_GRAPH_PUBLISHER_LISTS_UNSUPPORTED' }), 501],
    ];
    for (const [refusal, status] of refusals) {
      const h = fixture({
        method: 'POST', path: `/api/context-graph/${CG}/add-publishers`, body: JSON.stringify({ publishers: [AUTHOR] }),
        agent: { changeContextGraphPublishers: vi.fn(async () => { throw refusal; }) },
      });
      await handleContextGraphPublishers(h.ctx);
      expect([h.res.statusCode, h.json().error]).toEqual([status, refusal.message]);
    }
    const unregistered = fixture({
      path: `/api/context-graph/${CG}/publishers`, operator: true,
      agent: { getContextGraphPublishers: vi.fn(async () => { throw refusals[3][0]; }) },
    });
    await handleContextGraphPublishers(unregistered.ctx);
    expect(unregistered.res.statusCode).toBe(409);
    expect(unregistered.json()).toMatchObject({ code: 'CG_NOT_REGISTERED' });
  });

  it('passes on an error it cannot name', async () => {
    const h = fixture({
      path: `/api/context-graph/${CG}/publishers`, operator: true,
      agent: { getContextGraphPublishers: vi.fn(async () => { throw new Error('store closed'); }) },
    });
    await expect(handleContextGraphPublishers(h.ctx)).rejects.toThrow('store closed');
  });

  it('refuses a bad id or body before asking the agent', async () => {
    for (const [path, body] of [
      ['/api/context-graph/%E0%A4%A/publishers', undefined],
      ['/api/context-graph/not%20valid/add-publishers', '{}'],
      [`/api/context-graph/${CG}/add-publishers`, 'not json'],
    ] as const) {
      const h = fixture({ method: body === undefined ? 'GET' : 'POST', path, body, operator: true });
      await handleContextGraphPublishers(h.ctx);
      expect(h.res.statusCode).toBe(400);
      expect(h.agent.getContextGraphPublishers).not.toHaveBeenCalled();
      expect(h.agent.changeContextGraphPublishers).not.toHaveBeenCalled();
    }
    const unknown = fixture({
      method: 'POST', path: '/api/context-graph/other-graph/remove-publishers', body: JSON.stringify({ publishers: [AUTHOR] }),
    });
    await handleContextGraphPublishers(unknown.ctx);
    expect(unknown.res.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ code: 'CONTEXT_GRAPH_NOT_FOUND' });
    expect(unknown.agent.changeContextGraphPublishers).not.toHaveBeenCalled();
  });

  it('leaves other methods and paths to the other routes', async () => {
    for (const [method, path] of [['POST', `/api/context-graph/${CG}/publishers`], ['GET', `/api/context-graph/${CG}/add-publishers`]]) {
      await expect(handleContextGraphPublishers(fixture({ method, path }).ctx)).resolves.toBe(false);
    }
  });

  it('maps a chain transport failure, a missing graph and a curator not synced yet', () => {
    expect(publisherListErrorResponse(Object.assign(new Error('all endpoints failed'), { code: 'RPC_ENDPOINTS_EXHAUSTED' })))
      .toMatchObject({ status: 503, body: { code: 'RPC_ENDPOINTS_EXHAUSTED' } });
    expect(publisherListErrorResponse(new Error('Context graph 9 does not exist on chain.'))).toMatchObject({ status: 404 });
    expect(publisherListErrorResponse(new Error(`Context graph "${CG}" has no registered owner; cannot change its publisher list.`)))
      .toMatchObject({ status: 503, body: { hint: expect.stringContaining('Retry') } });
    expect(publisherListErrorResponse('plain failure')).toBeUndefined();
    expect(publisherListErrorResponse(Object.assign(new Error('odd'), { code: 'constructor' }))).toBeUndefined();
  });
});

describe('ApiClient.publishers', () => {
  it('reads and changes a list at the publisher-list routes', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(LISTED), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const client = new ApiClient(9200, 'token');
      await expect(client.publishers.list('a/b')).resolves.toEqual(LISTED);
      await client.publishers.add('a/b', [AUTHOR]);
      await client.publishers.remove('a/b', [AUTHOR]);
      const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
      expect(calls.map(([url, init]) => [new URL(url).pathname, init.method ?? 'GET', init.body ?? null])).toEqual([
        ['/api/context-graph/a%2Fb/publishers', 'GET', null],
        ['/api/context-graph/a%2Fb/add-publishers', 'POST', JSON.stringify({ publishers: [AUTHOR] })],
        ['/api/context-graph/a%2Fb/remove-publishers', 'POST', JSON.stringify({ publishers: [AUTHOR] })],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
