import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { ApiClient } from '../src/api-client.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

async function startRouteServer(agent: Record<string, unknown>, requestAgentAddress?: string): Promise<Server> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await handleContextGraphRoutes({
      req,
      res,
      agent,
      publisherControl: {},
      publisherRuntime: null,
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
      fileStore: {},
      extractionStatus: new Map(),
      assertionImportLocks: new Map(),
      vectorStore: {},
      embeddingProvider: null,
      validTokens: new Set(),
      apiHost: '127.0.0.1',
      apiPortRef: { value: 0 },
      routePlugins: [],
      url,
      path: url.pathname,
      requestAgentAddress,
      authentication: requestAuthentication({ kind: 'nodeOperator' }),
    } as any);
    if (!res.writableEnded) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function routeUrl(server: Server, contextGraphId: string): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('route test server did not bind');
  return `http://127.0.0.1:${address.port}/api/context-graph/${encodeURIComponent(contextGraphId)}/request-join`;
}

describe('POST /api/context-graph/{id}/request-join', () => {
  let server: Server | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server!.close((error) => (error ? reject(error) : resolve()));
    });
    server = undefined;
  });

  it('lets the repair-aware curator admission path handle an expired retry', async () => {
    const contextGraphId = 'private-expired-repair';
    const peerId = '12D3KooWExpiredRepairCurator';
    const delegation = {
      agentAddress: '0x2222222222222222222222222222222222222222',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now() - 2_000,
      expiresAtMs: Date.now() - 1_000,
      delegateePeerId: peerId,
      signature: `0x${'11'.repeat(65)}`,
    };
    const verifyJoinRequest = vi.fn(() => {
      throw new Error('verifyAgentDelegation: delegation expired');
    });
    const processIncomingJoinRequest = vi.fn().mockResolvedValue({
      status: 'approved',
      autoApproved: true,
      alreadyMember: true,
    });
    const agent = {
      peerId,
      verifyJoinRequest,
      isCuratorOf: vi.fn().mockResolvedValue(true),
      processIncomingJoinRequest,
      resolveAgentByToken: () => undefined,
    };

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handleContextGraphRoutes({
        req,
        res,
        agent,
        publisherControl: {},
        publisherRuntime: null,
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
        fileStore: {},
        extractionStatus: new Map(),
        assertionImportLocks: new Map(),
        vectorStore: {},
        embeddingProvider: null,
        validTokens: new Set(),
        apiHost: '127.0.0.1',
        apiPortRef: { value: 0 },
        routePlugins: [],
        url,
        path: url.pathname,
        requestAgentAddress: undefined,
        authentication: requestAuthentication({ kind: 'nodeOperator' }),
      } as any);
      if (!res.writableEnded) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('route test server did not bind');

    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/context-graph/${encodeURIComponent(contextGraphId)}/request-join`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delegation, agentName: 'expired-repair-joiner' }),
      },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: 'already-member',
      alreadyMember: true,
      autoApproved: true,
    });
    expect(verifyJoinRequest).not.toHaveBeenCalled();
    expect(processIncomingJoinRequest).toHaveBeenCalledWith(
      contextGraphId,
      delegation,
      'expired-repair-joiner',
      peerId,
    );
  });

  it('publishes a cold joiner profile before forwarding the signed request', async () => {
    const contextGraphId = 'private-cold-join';
    const curatorPeerId = '12D3KooWColdJoinCurator';
    const callOrder: string[] = [];
    const ensureProfilePublished = vi.fn(async () => {
      callOrder.push('profile');
    });
    const forwardJoinRequest = vi.fn(async () => {
      callOrder.push('join');
      return { delivered: 1, errors: [], autoApproved: true };
    });
    const agent = {
      peerId: '12D3KooWColdJoiner',
      isCuratorOf: vi.fn().mockResolvedValue(false),
      ensureProfilePublished,
      forwardJoinRequest,
      resolveAgentByToken: () => undefined,
    };
    const delegation = {
      agentAddress: '0x3333333333333333333333333333333333333333',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(),
      delegateePeerId: agent.peerId,
      signature: `0x${'22'.repeat(65)}`,
    };

    server = await startRouteServer(agent);
    const response = await fetch(routeUrl(server, contextGraphId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delegation, curatorPeerId, agentName: 'cold-joiner' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: 'approved',
      autoApproved: true,
    });
    expect(callOrder).toEqual(['profile', 'join']);
  });

  it('reports a durably queued join request as pending instead of a transport failure', async () => {
    const contextGraphId = 'private-queued-join';
    const curatorPeerId = '12D3KooWQueuedJoinCurator';
    const delegation = {
      agentAddress: '0x5555555555555555555555555555555555555555',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(),
      delegateePeerId: '12D3KooWQueuedJoiner',
      signature: `0x${'44'.repeat(65)}`,
    };
    const agent = {
      peerId: delegation.delegateePeerId,
      isCuratorOf: vi.fn().mockResolvedValue(false),
      ensureProfilePublished: vi.fn().mockResolvedValue(undefined),
      forwardJoinRequest: vi.fn().mockResolvedValue({
        delivered: 0,
        queued: true,
        errors: [],
      }),
      resolveAgentByToken: () => undefined,
    };

    server = await startRouteServer(agent);
    const response = await fetch(routeUrl(server, contextGraphId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delegation, curatorPeerId, agentName: 'queued-joiner' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: 'pending',
      delivered: 0,
      queued: true,
    });
  });

  it.each([
    ['was sent', { delivered: 1 }, { status: 'pending', delivered: 1 }],
    ['is queued', { delivered: 0, queued: true }, { status: 'pending', delivered: 0, queued: true }],
    ['has its approval already', { delivered: 0, alreadyMember: true, approvedMetadataPending: true },
      { status: 'approved', joinState: 'approved-metadata-pending', delivered: 0, alreadyMember: true }],
  ])('says that a request counts, and that the wish for the graph was not stored, when it %s', async (_what, result, told) => {
    const contextGraphId = 'private-wish-not-stored';
    const peerId = '12D3KooWWishNotStoredJoiner';
    const forwardJoinRequest = vi.fn().mockResolvedValue({ errors: [], ...result, wishNotStored: 'the disk is full' });
    server = await startRouteServer({
      peerId, isCuratorOf: vi.fn().mockResolvedValue(false), ensureProfilePublished: vi.fn().mockResolvedValue(undefined),
      forwardJoinRequest, resolveAgentByToken: () => undefined,
    });
    const client = new ApiClient(new URL(routeUrl(server, contextGraphId)).origin);
    const ask = () => client.requestJoin(contextGraphId, {
      agentAddress: '0x5555555555555555555555555555555555555555', scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(), delegateePeerId: peerId, signature: `0x${'44'.repeat(65)}`,
    }, '12D3KooWWishNotStoredCurator');

    expect(await ask()).toEqual({ ok: true, ...told, warning: expect.stringMatching(/could not store .*\(the disk is full\).*ask to join again/) });
    forwardJoinRequest.mockResolvedValue({ errors: [], ...result });
    expect(await ask()).toEqual({ ok: true, ...told });
  });

  describe('a join request that was not accepted (#1685)', () => {
    const NOT_REACHED = 'Could not deliver join request to curator. No reachable curator found.';
    const contextGraphId = 'private-refused-join';
    const curatorPeerId = '12D3KooWRefusedJoinCurator';
    const delegation = {
      agentAddress: '0x8888888888888888888888888888888888888888',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(),
      delegateePeerId: '12D3KooWRefusedJoiner',
      signature: `0x${'77'.repeat(65)}`,
    };

    /** The error the client behind `dkg context-graph request-join` throws; the command prints its message. */
    async function requestJoinError(result: { errors: string[]; refusal?: string }) {
      server = await startRouteServer({
        peerId: delegation.delegateePeerId,
        isCuratorOf: vi.fn().mockResolvedValue(false),
        ensureProfilePublished: vi.fn().mockResolvedValue(undefined),
        forwardJoinRequest: vi.fn().mockResolvedValue({ delivered: 0, ...result }),
        resolveAgentByToken: () => undefined,
      });
      const client = new ApiClient(new URL(routeUrl(server, contextGraphId)).origin);
      return client.requestJoin(contextGraphId, delegation, curatorPeerId).then(
        () => { throw new Error('the join request was accepted'); },
        (error: Error & { httpStatus?: number; responseBody?: unknown }) => error,
      );
    }

    it('gives the reason of a peer that was reached and refused', async () => {
      const refusal = 'verifyAgentDelegation: delegation expired at 1 (now=2)';
      const error = await requestJoinError({ errors: [`nCurator: ${refusal}`], refusal });

      expect(error.httpStatus).toBe(502);
      expect(error.message).toBe(`The peer named as the curator did not accept the join request: ${refusal}`);
      expect(error.responseBody).toEqual({ error: error.message, refusal, errors: [`nCurator: ${refusal}`] });
    });

    it.each(['unknown CG', 'not curator'])(
      'points at the invite when the peer answers "%s", which any peer can answer',
      async (refusal) => {
        const error = await requestJoinError({ errors: [`nCurator: ${refusal}`], refusal });

        expect(error.httpStatus).toBe(502);
        expect(error.message).toBe(
          `The peer named as the curator did not accept the join request: ${refusal}. `
          + 'Check the context graph id and the curator peer id in the invite.',
        );
      },
    );

    it('reports the refusal when other peers were not reached', async () => {
      const errors = ['aaaaaaaa: dial failed (timeout)', 'nCurator: peer rate limit reached'];
      const error = await requestJoinError({ errors, refusal: 'peer rate limit reached' });

      expect(error.message).toContain('peer rate limit reached');
      expect(error.message).not.toContain('No reachable curator');
      expect(error.responseBody).toMatchObject({ errors });
    });

    it('still says that no curator was reachable when nobody answered', async () => {
      const errors = ['nCurator: dial failed (timeout)'];
      const error = await requestJoinError({ errors });

      expect(error.httpStatus).toBe(502);
      expect(error.responseBody).toEqual({ error: NOT_REACHED, errors });
      expect(error.message).toBe(NOT_REACHED);
    });
  });

  it.each([
    ['a held approval whose member list is pending', { approvedMetadataPending: true }, { status: 'approved', joinState: 'approved-metadata-pending' }],
    ['an approval that came before a refusal, with the member list', {}, { status: 'already-member' }],
  ])('answers %s instead of a transport failure (#3421)', async (_what, pending, told) => {
    const contextGraphId = 'public-approved-pending-metadata';
    const curatorPeerId = '12D3KooWPendingMetadataCurator';
    const delegation = {
      agentAddress: '0x6666666666666666666666666666666666666666',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(),
      delegateePeerId: '12D3KooWPendingMetadataJoiner',
      signature: `0x${'55'.repeat(65)}`,
    };
    const forwardJoinRequest = vi.fn().mockResolvedValue({
      delivered: 0,
      errors: [],
      alreadyMember: true,
      ...pending,
    });
    const agent = {
      peerId: delegation.delegateePeerId,
      isCuratorOf: vi.fn().mockResolvedValue(false),
      ensureProfilePublished: vi.fn().mockResolvedValue(undefined),
      forwardJoinRequest,
      resolveAgentByToken: () => undefined,
    };

    server = await startRouteServer(agent);
    const response = await fetch(routeUrl(server, contextGraphId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delegation, curatorPeerId }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      delivered: 0,
      alreadyMember: true,
      ...told,
    });
    expect(forwardJoinRequest).toHaveBeenCalledWith(
      contextGraphId,
      delegation,
      undefined,
      curatorPeerId,
      { reRequest: undefined },
    );
  });

  it('passes an explicit re-request on and refuses one that is not a boolean', async () => {
    const contextGraphId = 'public-explicit-re-request';
    const curatorPeerId = '12D3KooWReRequestCurator';
    const delegation = {
      agentAddress: '0x7777777777777777777777777777777777777777',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(),
      delegateePeerId: '12D3KooWReRequestJoiner',
      signature: `0x${'66'.repeat(65)}`,
    };
    const forwardJoinRequest = vi.fn().mockResolvedValue({ delivered: 1, errors: [] });
    const agent = {
      peerId: delegation.delegateePeerId,
      isCuratorOf: vi.fn().mockResolvedValue(false),
      ensureProfilePublished: vi.fn().mockResolvedValue(undefined),
      forwardJoinRequest,
      resolveAgentByToken: () => undefined,
    };
    server = await startRouteServer(agent);
    const post = (body: Record<string, unknown>) => fetch(routeUrl(server!, contextGraphId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delegation, curatorPeerId, ...body }),
    });

    const malformed = await post({ reRequest: 'yes' });
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toEqual({ error: '"reRequest" must be a boolean when supplied' });
    expect(forwardJoinRequest).not.toHaveBeenCalled();

    const explicit = await post({ reRequest: true });
    expect(explicit.status).toBe(200);
    await expect(explicit.json()).resolves.toMatchObject({ ok: true, status: 'pending', delivered: 1 });
    expect(forwardJoinRequest).toHaveBeenCalledWith(
      contextGraphId,
      delegation,
      undefined,
      curatorPeerId,
      { reRequest: true },
    );
  });

  it('fails closed and does not forward when the cold profile cannot publish', async () => {
    const contextGraphId = 'private-profile-unavailable';
    const ensureProfilePublished = vi.fn().mockRejectedValue(new Error('registry unavailable'));
    const forwardJoinRequest = vi.fn();
    const agent = {
      peerId: '12D3KooWColdJoiner',
      isCuratorOf: vi.fn().mockResolvedValue(false),
      ensureProfilePublished,
      forwardJoinRequest,
      resolveAgentByToken: () => undefined,
    };
    const delegation = {
      agentAddress: '0x4444444444444444444444444444444444444444',
      scope: `join:test:${contextGraphId}`,
      issuedAtMs: Date.now(),
      delegateePeerId: agent.peerId,
      signature: `0x${'33'.repeat(65)}`,
    };

    server = await startRouteServer(agent);
    const response = await fetch(routeUrl(server, contextGraphId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        delegation,
        curatorPeerId: '12D3KooWColdJoinCurator',
        agentName: 'cold-joiner',
      }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Agent profile is not ready; join request was not sent.',
      cause: 'registry unavailable',
    });
    expect(forwardJoinRequest).not.toHaveBeenCalled();
  });
});

describe('GET /api/context-graphs/pending-redeliveries', () => {
  const caller = '0x4444444444444444444444444444444444444444';
  let server: Server | undefined;

  afterEach(async () => {
    const started = server;
    server = undefined;
    if (started) await new Promise<void>((resolve) => { started.close(() => resolve()); });
  });

  const list = async (listPendingJoinApprovalRetries: (callerAgentAddress?: string) => unknown) => {
    server = await startRouteServer({ listPendingJoinApprovalRetries }, caller);
    const response = await fetch(new URL('/api/context-graphs/pending-redeliveries', routeUrl(server, 'any')));
    return { status: response.status, body: await response.json() };
  };

  it('answers with the approvals still to deliver that the agent lists for this caller', async () => {
    const entry = {
      contextGraphId: 'private-waiting',
      agentAddress: '0x5555555555555555555555555555555555555555',
      attempts: 2,
      firstFailureAt: 1_000_000,
      nextAttemptAt: 1_021_000,
      lastError: 'connection reset',
    };
    const listPending = vi.fn(async (_callerAgentAddress?: string) => [entry]);

    await expect(list(listPending)).resolves.toEqual({ status: 200, body: { pending: [entry] } });
    expect(listPending).toHaveBeenCalledExactlyOnceWith(caller);
  });

  it('answers with an error, not with an empty list, when the agent can\'t tell', async () => {
    await expect(list(async () => { throw new Error('approvals still to deliver are unknown'); }))
      .resolves.toEqual({ status: 500, body: { error: 'approvals still to deliver are unknown' } });
  });
});
