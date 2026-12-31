import { describe, expect, it, vi } from 'vitest';
import { SubGraphLookupUnavailableError, SubGraphNotFoundError, SUB_GRAPH_NOT_FOUND_CODE } from '@origintrail-official/dkg-publisher';
import { handleMemoryRoutes } from '../src/daemon/routes/memory.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

function fakeRes() {
  const res: any = { statusCode: 0, body: '', headers: {} as Record<string, string>, writableEnded: false };
  res.writeHead = (status: number, headers?: Record<string, string>) => {
    res.statusCode = status;
    if (headers) Object.assign(res.headers, headers);
  };
  res.setHeader = (key: string, value: string) => {
    res.headers[key] = value;
  };
  res.end = (body: string) => {
    res.body = body;
    res.writableEnded = true;
  };
  return res;
}

function fakeReq(body: unknown) {
  return {
    method: 'POST',
    headers: { authorization: 'Bearer agent-token' },
    __dkgPrebufferedBody: Buffer.from(JSON.stringify(body)),
  } as any;
}

function buildTurnCtx(body: unknown, agent: Record<string, any>, requestAgentAddress: string) {
  const res = fakeRes();
  const url = new URL('http://127.0.0.1/api/memory/turn');
  const ctx = {
    req: fakeReq(body),
    res,
    agent,
    publisherControl: {},
    config: {},
    startedAt: Date.now(),
    dashDb: {},
    opWallets: {},
    network: {},
    tracker: {},
    memoryManager: {},
    bridgeAuthToken: undefined,
    nodeVersion: 'test',
    nodeCommit: 'test',
    catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
    extractionRegistry: {},
    fileStore: {
      put: vi.fn(async () => ({ keccak256: 'abc123' })),
    },
    extractionStatus: new Map(),
    assertionImportLocks: new Map(),
    vectorStore: { insert: vi.fn() },
    embeddingProvider: null,
    validTokens: new Set(['agent-token']),
    apiHost: '127.0.0.1',
    apiPortRef: { value: 0 },
    url,
    path: url.pathname,
    requestAgentAddress,
    authentication: requestAuthentication({ kind: 'agent', agentAddress: requestAgentAddress, token: 'agent-token' }),
    emitMemoryGraphChanged: vi.fn(),
    emitNotification: vi.fn(),
  } as unknown as RequestContext;
  return { ctx, res };
}

describe('/api/memory/turn route', () => {
  it.each([undefined, 'wm'])('writes layer %s only to the authenticated WM lane', async (layer) => {
    const requestAgentAddress = '0x00000000000000000000000000000000000000aa';
    const create = vi.fn(async (
      _contextGraphId: string,
      _name: string,
      opts?: { agentAddress?: string; subGraphName?: string },
    ) => `graph:${opts?.agentAddress ?? 'default'}:${opts?.subGraphName ?? 'root'}`);
    const write = vi.fn(async () => undefined);
    const agent = {
      peerId: 'default-peer',
      resolveAgentByToken: vi.fn((token: string | undefined) =>
        token === 'agent-token' ? requestAgentAddress : undefined),
      async listContextGraphs() {
        return [{ id: 'cg', name: 'cg', subscribed: true, synced: true }];
      },
      async contextGraphExists(contextGraphId: string) {
        return contextGraphId === 'cg';
      },
      assertion: { create, write },
      store: { insert: vi.fn(async () => undefined) },
    };
    const { ctx, res } = buildTurnCtx({
      contextGraphId: 'cg',
      markdown: '# Agent lane turn',
      layer,
      subGraphName: 'team-memory',
      turnId: 'turn-1',
    }, agent, requestAgentAddress);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.layer).toBe('wm');
    expect(body.graph).toBe(`graph:${requestAgentAddress}:team-memory`);
    expect(create).toHaveBeenCalledWith(
      'cg',
      expect.stringMatching(/^turn-[0-9a-f]{32}$/),
      { subGraphName: 'team-memory', agentAddress: requestAgentAddress },
    );
    expect(write).toHaveBeenCalledWith(
      'cg',
      body.assertionName,
      expect.arrayContaining([
        expect.objectContaining({
          subject: body.turnUri,
          predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
        }),
      ]),
      { subGraphName: 'team-memory', agentAddress: requestAgentAddress },
    );
    // Whose file it is.
    expect(agent.store.insert).toHaveBeenCalledExactlyOnceWith([{
      subject: `did:dkg:context-graph:cg/team-memory/assertion/${requestAgentAddress}/${body.assertionName}`,
      predicate: 'http://dkg.io/ontology/mdIntermediateHash', object: '"abc123"', graph: 'did:dkg:context-graph:cg/_meta',
    }]);
  });

  it.each([
    ['nobody holds with 400 SUB_GRAPH_NOT_FOUND', 400, {
      refusal: new SubGraphNotFoundError('cg', 'team-memory', 'none of the 1 peer(s) of the context graph asked holds it'),
      body: { code: SUB_GRAPH_NOT_FOUND_CODE, error: expect.stringContaining('Sub-graph "team-memory" has not been registered in context graph "cg"') },
    }],
    ['its owner has not answered for with a retryable 503', 503, {
      refusal: new SubGraphLookupUnavailableError('cg', 'team-memory', 'the node of the graph\'s owner could not be reached'),
      body: { code: 'SUB_GRAPH_LOOKUP_UNAVAILABLE', retryable: true, error: expect.stringContaining('in half a minute') },
    }],
  ])('answers a turn into a sub-graph %s, not 500 (#3293)', async (_name, status, { refusal, body }) => {
    const requestAgentAddress = '0x00000000000000000000000000000000000000aa';
    const write = vi.fn(async () => undefined);
    const agent = {
      peerId: 'default-peer',
      resolveAgentByToken: vi.fn((token: string | undefined) =>
        token === 'agent-token' ? requestAgentAddress : undefined),
      async listContextGraphs() {
        return [{ id: 'cg', name: 'cg', subscribed: true, synced: true }];
      },
      async contextGraphExists(contextGraphId: string) {
        return contextGraphId === 'cg';
      },
      assertion: {
        create: vi.fn(async () => {
          throw refusal;
        }),
        write,
      },
    };
    const { ctx, res } = buildTurnCtx({
      contextGraphId: 'cg',
      markdown: '# Agent lane turn',
      subGraphName: 'team-memory',
      turnId: 'turn-2',
    }, agent, requestAgentAddress);

    await handleMemoryRoutes(ctx);

    expect(res.statusCode).toBe(status);
    expect(JSON.parse(res.body)).toMatchObject(body);
    expect(write).not.toHaveBeenCalled();
  });
  it.each(['swm', 'vm', null, 'shared'])('rejects layer %s before file or lifecycle writes', async layer => {
    const address = '0x00000000000000000000000000000000000000aa';
    const create = vi.fn(); const write = vi.fn();
    const agent = { peerId: 'peer', contextGraphExists: async () => true,
      listContextGraphs: async () => [{ id: 'cg', subscribed: true, synced: true }],
      assertion: { create, write } };
    const { ctx, res } = buildTurnCtx({ contextGraphId: 'cg', markdown: '# Turn', layer }, agent, address);
    await handleMemoryRoutes(ctx);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain('only supports layer:"wm"');
    expect(ctx.fileStore.put).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
  });

});
