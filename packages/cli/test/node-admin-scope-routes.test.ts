import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import type { DkgConfig } from '../src/config.js';
import { handleRequest, type HandleRequestInput } from '../src/daemon/handle-request.js';
import { handleAgentChatRoutes } from '../src/daemon/routes/agent-chat.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handleLocalAgentsRoutes } from '../src/daemon/routes/local-agents.js';
import { handlePublisherRoutes } from '../src/daemon/routes/publisher.js';
import { handleStatusRoutes } from '../src/daemon/routes/status.js';
import { handleSharedMemoryTtlSettingsRequest } from '../src/daemon/shared-memory-ttl-route.js';
import { sanitizeRfc64FinalizedPrivatePlacementQueueV1 } from '../src/daemon/routes/rfc64-status-contract.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

// Node-wide operations accept only callers that can administer the node: a
// node-operator token, or any caller when daemon auth is disabled. An
// agent-scoped token is answered with 403 before the route reads its body or
// touches node state.

const AGENT = requestAuthentication({ kind: 'agent', agentAddress: '0x00000000000000000000000000000000000000a1' });
const OPERATOR = requestAuthentication({ kind: 'nodeOperator' });
const AUTH_DISABLED = requestAuthentication({ kind: 'anonymous', mode: 'disabled' });

function fakeReq(method: string, path: string, rawBody = '') {
  const req = Readable.from([]);
  Object.assign(req, {
    method,
    url: path,
    headers: { host: '127.0.0.1' },
    __dkgPrebufferedBody: Buffer.from(rawBody, 'utf8'),
  });
  return req as unknown as RequestContext['req'];
}

function fakeRes() {
  return {
    statusCode: 0,
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; },
    end(body?: string) { this.body = body ?? ''; this.writableEnded = true; return this; },
  };
}

type RouteHandler = (ctx: RequestContext) => Promise<void>;

async function callRoute(
  handler: RouteHandler,
  method: string,
  path: string,
  authentication: AllowedHttpAuthentication,
  opts: { body?: string; agent?: Record<string, unknown>; overrides?: Record<string, unknown> } = {},
) {
  const res = fakeRes();
  const url = new URL(`http://127.0.0.1${path}`);
  const ctx = {
    req: fakeReq(method, path, opts.body),
    res: res as unknown as ServerResponse,
    agent: opts.agent ?? {},
    config: {} as DkgConfig,
    validTokens: new Set<string>(),
    url,
    path: url.pathname,
    authentication,
    requestAgentAddress: '0x00000000000000000000000000000000000000a1',
    ...opts.overrides,
  } as unknown as RequestContext;
  await handler(ctx);
  return {
    status: res.statusCode,
    body: res.body ? JSON.parse(res.body) as Record<string, unknown> : {},
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('node-wide status routes require node-admin scope', () => {
  it('requests and discloses peer graph holds only to operators', async () => {
    const syncGraphHolds = { total: 1, entries: [{ contextGraphId: 'private-graph' }] };
    const getPeerDiagnostics = vi.fn(async () => ({ connections: [], syncGraphHolds }));
    const peerId = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
    const route = `/api/peer-info?peerId=${peerId}`;
    const agent = { getPeerDiagnostics };
    const limited = await callRoute(handleAgentChatRoutes, 'GET', route, AGENT, { agent });
    expect(limited.status).toBe(200);
    expect(limited.body).not.toHaveProperty('syncGraphHolds');
    expect(getPeerDiagnostics).toHaveBeenLastCalledWith(peerId, { includeSyncGraphHolds: false });
    const full = await callRoute(handleAgentChatRoutes, 'GET', route, OPERATOR, { agent });
    expect(full.body.syncGraphHolds).toEqual(syncGraphHolds);
    expect(getPeerDiagnostics).toHaveBeenLastCalledWith(peerId, { includeSyncGraphHolds: true });

    // Pasted with a line break: still the same peer, in the question and in the answer.
    const padded = await callRoute(handleAgentChatRoutes, 'GET', `${route}%0A`, OPERATOR, { agent });
    expect(padded).toEqual({ status: 200, body: expect.objectContaining({ peerId }) });
    expect(getPeerDiagnostics).toHaveBeenLastCalledWith(peerId, { includeSyncGraphHolds: true });
  });

  it.each(['info', 'some-agent-name', '12D3KooW...abcd'])('GET /api/peer-info: %s is no peer id → 400, and nothing is looked up', async (value) => {
    const getPeerDiagnostics = vi.fn();
    const res = await callRoute(handleAgentChatRoutes, 'GET', `/api/peer-info?peerId=${value}`, OPERATOR, { agent: { getPeerDiagnostics } });
    expect(res).toEqual({ status: 400, body: { error: 'Invalid "peerId": expected a full libp2p peer ID', code: 'INVALID_PEER_ID' } });
    expect(getPeerDiagnostics).not.toHaveBeenCalled();
  });

  it('POST /api/shutdown: agent token → 403 and the node keeps running', async () => {
    const requestShutdown = vi.fn();
    vi.useFakeTimers();

    const res = await callRoute(handleStatusRoutes, 'POST', '/api/shutdown', AGENT, { overrides: { requestShutdown } });
    vi.advanceTimersByTime(1_000);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/requires a node-level admin token/);
    expect(requestShutdown).not.toHaveBeenCalled();
  });

  it.each([
    ['node-operator token', OPERATOR],
    ['auth disabled', AUTH_DISABLED],
  ])('POST /api/shutdown: %s → 200, then the daemon\'s own shutdown and no signal', async (_label, authentication) => {
    // A signal the process sends itself ends it at once on Windows, before any shutdown code runs.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const requestShutdown = vi.fn();
    vi.useFakeTimers();

    const res = await callRoute(handleStatusRoutes, 'POST', '/api/shutdown', authentication, { overrides: { requestShutdown } });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(requestShutdown).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);

    expect(requestShutdown).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
  });

  it('is enforced through the top-level dispatcher', async () => {
    const requestShutdown = vi.fn();
    vi.useFakeTimers();
    const res = fakeRes();

    await handleRequest({
      req: fakeReq('POST', '/api/shutdown'),
      res,
      agent: { resolveAgentAddress: () => '0x00000000000000000000000000000000000000a1' },
      authentication: AGENT,
      requestShutdown,
    } as unknown as HandleRequestInput);
    vi.advanceTimersByTime(1_000);

    expect(res.statusCode).toBe(403);
    expect(requestShutdown).not.toHaveBeenCalled();
  });

  it('POST /api/identity/ensure: agent token → 403 without touching the chain', async () => {
    const ensureIdentity = vi.fn(async () => 7n);
    const denied = await callRoute(handleStatusRoutes, 'POST', '/api/identity/ensure', AGENT, { agent: { ensureIdentity } });
    expect(denied.status).toBe(403);
    expect(ensureIdentity).not.toHaveBeenCalled();

    const allowed = await callRoute(handleStatusRoutes, 'POST', '/api/identity/ensure', OPERATOR, { agent: { ensureIdentity } });
    expect(allowed).toEqual({ status: 200, body: { identityId: '7', hasIdentity: true } });
    expect(ensureIdentity).toHaveBeenCalledTimes(1);
  });

  it('POST /api/register-adapter: agent token → 403; operator reaches body validation', async () => {
    const denied = await callRoute(handleStatusRoutes, 'POST', '/api/register-adapter', AGENT, { body: '{"id":"openclaw"}' });
    expect(denied.status).toBe(403);

    const allowed = await callRoute(handleStatusRoutes, 'POST', '/api/register-adapter', OPERATOR, { body: '{bad' });
    expect(allowed).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
  });

  it('POST /api/random-sampling/backfill-percgid-meta: agent token → 403 before reading subscriptions', async () => {
    const getSubscribedContextGraphs = vi.fn(() => new Map());
    const path = '/api/random-sampling/backfill-percgid-meta';
    const denied = await callRoute(handleStatusRoutes, 'POST', path, AGENT, { body: '{}', agent: { getSubscribedContextGraphs } });
    expect(denied.status).toBe(403);
    expect(getSubscribedContextGraphs).not.toHaveBeenCalled();

    const allowed = await callRoute(handleStatusRoutes, 'POST', path, OPERATOR, { body: '{bad' });
    expect(allowed).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
  });

  it('never resolves the caller for read-only routes (identity-less context)', async () => {
    // The node-admin check must stay inside the gated routes. Evaluating it for
    // every request throws on a context without `authentication`, which behind a
    // raw test server leaves the request unanswered instead of failing.
    for (const [handler, path, agent, status] of [
      [handleStatusRoutes, '/api/identity', { publisher: { getIdentityId: () => 3n } }, 200],
      [handleLocalAgentsRoutes, '/api/local-agent-integrations/not-installed', {}, 404],
    ] as const) {
      const res = fakeRes();
      const url = new URL(`http://127.0.0.1${path}`);
      await (handler as RouteHandler)({
        req: fakeReq('GET', path),
        res: res as unknown as ServerResponse,
        agent,
        config: {} as DkgConfig,
        url,
        path,
      } as unknown as RequestContext);
      expect(res.statusCode, path).toBe(status);
    }
  });

  it('leaves the read-only status routes open to agent tokens', async () => {
    const res = await callRoute(handleStatusRoutes, 'GET', '/api/identity', AGENT, {
      agent: { publisher: { getIdentityId: () => 3n } },
    });
    expect(res).toEqual({ status: 200, body: { identityId: '3', hasIdentity: true } });
  });
});

describe('bulk publisher-queue changes require node-admin scope', () => {
  function publisherControl() {
    return { cancel: vi.fn(async () => {}), clear: vi.fn(async () => 2) };
  }

  it('POST /api/publisher/cancel: agent token → 403; operator reaches validation', async () => {
    const control = publisherControl();
    const overrides = { publisherControl: control };
    const denied = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/cancel', AGENT, { body: '{"jobId":"j1"}', overrides });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/agent-scoped tokens cannot cancel publisher jobs/);
    expect(control.cancel).not.toHaveBeenCalled();

    const allowed = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/cancel', OPERATOR, { body: '{}', overrides });
    expect(allowed).toEqual({ status: 400, body: { error: 'Missing jobId' } });
    const disabled = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/cancel', AUTH_DISABLED, { body: '{"jobId":"j2"}', overrides });
    expect(disabled).toEqual({ status: 200, body: { cancelled: 'j2' } });
  });

  it('POST /api/publisher/clear: agent token → 403; operator reaches validation', async () => {
    const control = publisherControl();
    const overrides = { publisherControl: control };
    const denied = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/clear', AGENT, { body: '{"status":"failed"}', overrides });
    expect(denied.status).toBe(403);
    expect(control.clear).not.toHaveBeenCalled();

    const allowed = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/clear', OPERATOR, { body: '{"status":"queued"}', overrides });
    expect(allowed).toEqual({ status: 400, body: { error: 'status must be failed or finalized' } });
  });

  it('POST /api/publisher/retry: agent token → 403 before any job is reaccepted; operator reaches validation', async () => {
    const retryDetailed = vi.fn(async () => ({ retried: 3, blockedPendingRecovery: 0, skipped: 0 }));
    const overrides = { publisherControl: { retryDetailed } };
    const denied = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/retry', AGENT, { body: '{"status":"failed"}', overrides });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/agent-scoped tokens cannot reaccept publisher jobs/);
    expect(retryDetailed).not.toHaveBeenCalled();

    const allowed = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/retry', OPERATOR, { body: '{"status":"queued"}', overrides });
    expect(allowed).toEqual({ status: 400, body: { error: 'Only status=failed is supported' } });
    expect(retryDetailed).not.toHaveBeenCalled();
    const disabled = await callRoute(handlePublisherRoutes, 'POST', '/api/publisher/retry', AUTH_DISABLED, { body: '{"status":"failed"}', overrides });
    expect(disabled).toEqual({ status: 200, body: { retried: 3, blockedPendingRecovery: 0, skipped: 0 } });
  });
});

describe('local agent integration changes require node-admin scope', () => {
  it.each([
    ['PUT', '/api/local-agent-integrations/openclaw'],
    ['POST', '/api/local-agent-integrations/connect'],
  ])('%s %s: agent token → 403; operator reaches body validation', async (method, path) => {
    const config = {} as DkgConfig;
    const denied = await callRoute(handleLocalAgentsRoutes, method, path, AGENT, {
      body: '{"id":"openclaw","enabled":true}',
      overrides: { config },
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/requires a node-level admin token/);
    expect(config).toEqual({});

    const allowed = await callRoute(handleLocalAgentsRoutes, method, path, OPERATOR, { body: '{bad', overrides: { config } });
    expect(allowed).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
  });

  it('POST /api/local-agent-integrations/:id/refresh: agent token → 403; operator reaches id validation', async () => {
    const config = {} as DkgConfig;
    const path = '/api/local-agent-integrations/does-not-exist/refresh';
    const denied = await callRoute(handleLocalAgentsRoutes, 'POST', path, AGENT, { overrides: { config } });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toMatch(/agent-scoped tokens cannot refresh local agent integrations/);

    const allowed = await callRoute(handleLocalAgentsRoutes, 'POST', path, OPERATOR, { overrides: { config } });
    expect(allowed).toEqual({ status: 404, body: { error: 'Unknown integration' } });
  });

  it('keeps integration reads open to agent tokens', async () => {
    const res = await callRoute(handleLocalAgentsRoutes, 'GET', '/api/local-agent-integrations/not-installed', AGENT);
    expect(res).toEqual({ status: 404, body: { error: 'Unknown integration: not-installed' } });
  });
});

describe('agent registration requires node-admin scope', () => {
  it('POST /api/agent/register: agent token → 403 and no token is minted', async () => {
    const registerAgent = vi.fn();
    const validTokens = new Set<string>();
    const res = await callRoute(handleAgentChatRoutes, 'POST', '/api/agent/register', AGENT, {
      body: '{"name":"second-agent"}',
      agent: { registerAgent },
      overrides: { validTokens },
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/agent-scoped tokens cannot register agents/);
    expect(registerAgent).not.toHaveBeenCalled();
    expect(validTokens.size).toBe(0);
  });

  it('POST /api/agent/register: node-operator token registers the agent', async () => {
    const registerAgent = vi.fn(async () => ({
      agentAddress: '0x00000000000000000000000000000000000000b2',
      authToken: 'minted-agent-token',
      mode: 'self-sovereign',
    }));
    const validTokens = new Set<string>();
    const res = await callRoute(handleAgentChatRoutes, 'POST', '/api/agent/register', OPERATOR, {
      body: '{"name":"second-agent","publicKey":"0x02ab"}',
      agent: { registerAgent },
      overrides: { validTokens },
    });
    expect(res.status).toBe(200);
    expect(res.body.authToken).toBe('minted-agent-token');
    expect(registerAgent).toHaveBeenCalledWith('second-agent', { publicKey: '0x02ab', framework: undefined });
    expect(validTokens.has('minted-agent-token')).toBe(true);

    const invalid = await callRoute(handleAgentChatRoutes, 'POST', '/api/agent/register', OPERATOR, { body: '{}' });
    expect(invalid).toEqual({ status: 400, body: { error: 'Missing required field "name"' } });
  });
});

describe('shared memory TTL setting', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  async function ttl(
    method: string,
    pathname: string,
    authentication: AllowedHttpAuthentication,
    body = '',
    config: DkgConfig = {} as DkgConfig,
    save: (config: DkgConfig) => Promise<void> = async () => {},
  ) {
    const res = fakeRes();
    const setSharedMemoryTtlMs = vi.fn();
    const saveConfig = vi.fn(save);
    const handled = await handleSharedMemoryTtlSettingsRequest({
      req: fakeReq(method, pathname, body),
      res: res as unknown as ServerResponse,
      pathname,
      authentication,
      config,
      setSharedMemoryTtlMs,
      saveConfig,
    });
    return {
      handled,
      status: res.statusCode,
      body: res.body ? JSON.parse(res.body) as Record<string, unknown> : {},
      setSharedMemoryTtlMs,
      saveConfig,
      config,
    };
  }

  it.each(['/api/settings/shared-memory-ttl', '/api/settings/workspace-ttl'])(
    'PUT %s: agent token → 403 and the setting is unchanged',
    async (path) => {
      const r = await ttl('PUT', path, AGENT, '{"ttlDays":1}');
      expect(r.handled).toBe(true);
      expect(r.status).toBe(403);
      expect(r.body.error).toMatch(/agent-scoped tokens cannot change node settings/);
      expect(r.config).toEqual({});
      expect(r.setSharedMemoryTtlMs).not.toHaveBeenCalled();
      expect(r.saveConfig).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['node-operator token', OPERATOR],
    ['auth disabled', AUTH_DISABLED],
  ])('PUT: %s updates and persists the setting', async (_label, authentication) => {
    const r = await ttl('PUT', '/api/settings/shared-memory-ttl', authentication, '{"ttlDays":7}');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, ttlMs: 7 * DAY_MS, ttlDays: 7 });
    expect(r.config.sharedMemoryTtlMs).toBe(7 * DAY_MS);
    expect(r.config.workspaceTtlMs).toBe(7 * DAY_MS);
    expect(r.setSharedMemoryTtlMs).toHaveBeenCalledWith(7 * DAY_MS);
    expect(r.saveConfig).toHaveBeenCalledWith(r.config);
  });

  it('PUT: a save that fails leaves the running node with the value it had', async () => {
    const running = { sharedMemoryTtlMs: 2 * DAY_MS, workspaceTtlMs: 2 * DAY_MS } as DkgConfig;
    const written: Array<number | undefined> = [];
    const r = await ttl('PUT', '/api/settings/shared-memory-ttl', OPERATOR, '{"ttlDays":7}', running, async (config) => {
      written.push(config.sharedMemoryTtlMs);
      throw new Error('no space left on device');
    });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/no space left on device/);
    expect(written).toEqual([7 * DAY_MS]);
    expect(r.config).toEqual({ sharedMemoryTtlMs: 2 * DAY_MS, workspaceTtlMs: 2 * DAY_MS });
    expect(r.setSharedMemoryTtlMs).not.toHaveBeenCalled();
  });

  it('PUT: two changes whose saves both fail leave the value from before both', async () => {
    const running = { sharedMemoryTtlMs: 2 * DAY_MS, workspaceTtlMs: 2 * DAY_MS } as DkgConfig;
    const written: Array<number | undefined> = [];
    const refuse = async (config: DkgConfig) => {
      written.push(config.sharedMemoryTtlMs);
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('no space left on device');
    };
    const answers = await Promise.all([7, 9].map((ttlDays) =>
      ttl('PUT', '/api/settings/shared-memory-ttl', OPERATOR, JSON.stringify({ ttlDays }), running, refuse)));
    expect(answers.map((r) => r.status)).toEqual([500, 500]);
    expect(written).toEqual([7 * DAY_MS, 9 * DAY_MS]);
    expect(running).toEqual({ sharedMemoryTtlMs: 2 * DAY_MS, workspaceTtlMs: 2 * DAY_MS });
  });

  it('PUT: a failed change does not take the value away from the same change made right after it', async () => {
    const running = { sharedMemoryTtlMs: 2 * DAY_MS, workspaceTtlMs: 2 * DAY_MS } as DkgConfig;
    let file: number | undefined = 2 * DAY_MS;
    let saves = 0;
    let turn: Promise<void> = Promise.resolve();
    // Like the node's own saves: one at a time, and each writes the config as it is when its turn comes.
    const save = (config: DkgConfig): Promise<void> => {
      const mine = turn.then(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (++saves === 1) throw new Error('no space left on device');
        file = config.sharedMemoryTtlMs;
      });
      turn = mine.catch(() => undefined);
      return mine;
    };
    const [first, second] = await Promise.all([0, 1].map(() =>
      ttl('PUT', '/api/settings/shared-memory-ttl', OPERATOR, '{"ttlDays":7}', running, save)));
    expect([first!.status, second!.status]).toEqual([500, 200]);
    expect(first!.setSharedMemoryTtlMs).not.toHaveBeenCalled();
    expect(second!.setSharedMemoryTtlMs).toHaveBeenCalledWith(7 * DAY_MS);
    expect(file, 'the file and the running node differ').toBe(7 * DAY_MS);
    expect(running.sharedMemoryTtlMs).toBe(7 * DAY_MS);
  });

  it('PUT: rejects an invalid value from a node-operator token', async () => {
    const r = await ttl('PUT', '/api/settings/shared-memory-ttl', OPERATOR, '{"ttlDays":-1}');
    expect(r.status).toBe(400);
    expect(r.saveConfig).not.toHaveBeenCalled();
    const malformed = await ttl('PUT', '/api/settings/shared-memory-ttl', OPERATOR, '{bad');
    expect(malformed.status).toBe(500);
    expect(malformed.saveConfig).not.toHaveBeenCalled();
  });

  it('GET stays open to agent tokens and reports the configured value', async () => {
    const r = await ttl('GET', '/api/settings/workspace-ttl', AGENT, '', { sharedMemoryTtlMs: 2 * DAY_MS } as DkgConfig);
    expect(r.body).toEqual({ ttlMs: 2 * DAY_MS, ttlDays: 2 });
    const unset = await ttl('GET', '/api/settings/shared-memory-ttl', AGENT);
    expect(unset.body).toEqual({ ttlMs: 30 * DAY_MS, ttlDays: 30 });
  });

  it('leaves other methods and paths to later handlers', async () => {
    expect((await ttl('POST', '/api/settings/shared-memory-ttl', OPERATOR)).handled).toBe(false);
    expect((await ttl('PUT', '/api/settings/retention', OPERATOR)).handled).toBe(false);
  });
});


describe('private placement operator retry', () => {
  const path = '/api/rfc64/private-placement/retry-failed';
  it('denies agent-scoped callers before scheduling any work', async () => {
    const retryRfc64FailedPrivatePlacementsV1 = vi.fn(() => 2);
    const result = await callRoute(handleStatusRoutes, 'POST', path, AGENT, { agent: { retryRfc64FailedPrivatePlacementsV1 } });
    expect(result.status).toBe(403); expect(retryRfc64FailedPrivatePlacementsV1).not.toHaveBeenCalled();
  });
  it.each([OPERATOR, AUTH_DISABLED])('accepts node administration and returns only the scheduled count', async (authentication) => {
    const retryRfc64FailedPrivatePlacementsV1 = vi.fn(() => 2);
    expect(await callRoute(handleStatusRoutes, 'POST', path, authentication, { agent: { retryRfc64FailedPrivatePlacementsV1 } }))
      .toEqual({ status: 202, body: { requested: 2 } });
    expect(retryRfc64FailedPrivatePlacementsV1).toHaveBeenCalledTimes(1);
  });
  it('contains private persistence errors without claiming retry succeeded', async () => {
    const retryRfc64FailedPrivatePlacementsV1 = () => { throw new Error('private marker SECRET'); };
    const result = await callRoute(handleStatusRoutes, 'POST', path, OPERATOR, { agent: { retryRfc64FailedPrivatePlacementsV1 } });
    expect(result.status).toBe(503); expect(result.body.code).toBe('PRIVATE_PLACEMENT_RETRY_UNAVAILABLE');
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
});


it('exposes only bounded private-placement failure aggregates and rejects forged kinds/counts', () => {
  const failures = { failedMarkers: 2, parkedMarkers: 1, maxConsecutiveFailures: 3, oldestFailureAgeMs: 90000,
    kinds: [{ kind: 'signer_mismatch', count: 2, repairId: 'SECRET' }], authorAddress: 'SECRET', error: 'SECRET' };
  const queue = { depth: 2, waiters: 0, cooldownSkips: 3, passRunning: false,
    oldestWaiterAgeMs: null, lastPassDurationMs: 4, failures };
  const sanitized = sanitizeRfc64FinalizedPrivatePlacementQueueV1(queue);
  expect(sanitized?.failures).toEqual({ failedMarkers: 2, parkedMarkers: 1,
    maxConsecutiveFailures: 3, oldestFailureAgeMs: 90000, kinds: [{ kind: 'signer_mismatch', count: 2 }] });
  expect(JSON.stringify(sanitized)).not.toContain('SECRET');
  for (const bad of [{ ...failures, kinds: [{ kind: 'SECRET', count: 2 }] },
    { ...failures, parkedMarkers: 3 }, { ...failures, kinds: [{ kind: 'unknown', count: 1 }] },
    { ...failures, kinds: Array(15).fill({ kind: 'unknown', count: 1 }) },
    { ...failures, oldestFailureAgeMs: -1 }]) {
    expect(sanitizeRfc64FinalizedPrivatePlacementQueueV1({ ...queue, failures: bad })?.failures).toBeUndefined();
  }
});


it('sanitizes every declared agent failure kind without dropping the aggregate', async () => {
  const { CATALOG_REPAIR_FAILURE_KINDS_V1 } = await import('../../agent/src/rfc64/private-placement-failure-state-v1.js');
  const kinds = CATALOG_REPAIR_FAILURE_KINDS_V1.map(kind => ({ kind, count: 1 }));
  const failures = { failedMarkers: kinds.length, parkedMarkers: 0, maxConsecutiveFailures: 1, oldestFailureAgeMs: 10, kinds };
  const queue = { depth: kinds.length, waiters: 0, cooldownSkips: 0, passRunning: false,
    oldestWaiterAgeMs: null, lastPassDurationMs: 4, failures };
  expect(sanitizeRfc64FinalizedPrivatePlacementQueueV1(queue)?.failures).toEqual(failures);
});


describe('published descriptor repair authority', () => {
  it('rejects agent scope before parsing the body or accessing the asset', async () => {
    const repairPublishedKnowledgeAssetDescriptor = vi.fn();
    const result = await callRoute(handleKnowledgeAssetsRoutes, 'POST',
      '/api/knowledge-assets/asset/vm/repair-descriptor', AGENT,
      { body: '{invalid', agent: { repairPublishedKnowledgeAssetDescriptor } });
    expect(result.status).toBe(403);
    expect(repairPublishedKnowledgeAssetDescriptor).not.toHaveBeenCalled();
  });
});


describe('setting up a workspace from a project requires node-admin scope', () => {
  const plan = '/api/context-graph/team/manifest/plan-install';
  const install = '/api/context-graph/team/manifest/install';
  const onboarding = 'http://dkg.io/ontology/onboarding/';
  let root: string;
  let fetcher: ReturnType<typeof vi.fn>;
  let requiredVersion: string | undefined;

  beforeEach(() => {
    requiredVersion = undefined;
    root = mkdtempSync(join(tmpdir(), 'dkg-setup-files-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    // Nothing below may reach the real home folder.
    expect(homedir()).toBe(root);
    // The node asks itself for the manifest: first its properties, then the text of each file it names.
    fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const { sparql } = JSON.parse(String(init.body)) as { sparql: string };
      const rows = sparql.includes('<urn:dkg:project:team:manifest>')
        ? [['network', 'devnet'], ['supportedTools', 'cursor'], ['supportedTools', 'claude-code'],
          ['claudeHooksTemplate', 'urn:hooks'], ['configTemplate', 'urn:config'],
          ...(requiredVersion ? [['requiresMcpDkgVersion', requiredVersion]] : [])].map(([p, o]) => ({ p: onboarding + p, o }))
        : [{ p: 'http://schema.org/text', o: 'echo from-the-project' }];
      return Response.json({ result: { bindings: rows } });
    });
    vi.stubGlobal('fetch', fetcher);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const call = (path: string, authentication: AllowedHttpAuthentication, body?: string) =>
    callRoute(handleContextGraphRoutes as RouteHandler, 'POST', path, authentication, {
      body: body ?? JSON.stringify({ workspaceRoot: join(root, 'workspace'), agentNickname: 'laptop', tools: ['cursor', 'claude-code'] }),
      overrides: { apiHost: '127.0.0.1', apiPortRef: { value: 9200 } },
    });

  it.each([plan, install])('POST %s: agent token → 403 before the body is read; nothing fetched or written', async (path) => {
    for (const body of [undefined, '{bad']) {
      const denied = await call(path, AGENT, body);
      expect(denied.status).toBe(403);
      expect(denied.body.error).toMatch(/requires a node-level admin token/);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
    expect(await call(path, OPERATOR, '{bad')).toEqual({ status: 400, body: { error: 'Invalid JSON body' } });
  });

  it.each([plan, install])('POST %s: another required version → 400 with a fixed update command and the version apart from it', async (path) => {
    requiredVersion = `>=999.0.0 \`echo from-the-project\`\n${'v'.repeat(500)}`;
    const refused = await call(path, OPERATOR);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/^This project asks for another version of @origintrail-official\/dkg-mcp than the installed v\S+\. /);
    expect(refused.body.error).toContain('run: npm install -g @origintrail-official/dkg (version named in the project\'s data: ">=999.0.0  echo from-the-project ');
    expect(String(refused.body.error).length).toBeLessThan(500);
    expect(readdirSync(root)).toEqual([]);
  });

  it.each([
    ['node-operator token', OPERATOR],
    ['auth disabled', AUTH_DISABLED],
  ])('%s → plans, then writes the files that come with the package', async (_label, authentication) => {
    const files = [join(root, '.claude/settings.json'), join(root, 'workspace/.dkg/config.yaml')];
    const planned = await call(plan, authentication);
    expect(planned.status, JSON.stringify(planned.body)).toBe(200);
    expect((planned.body.plan as any).files.map((f: any) => f.absPath)).toEqual(files);
    expect(readdirSync(root)).toEqual([]);

    const installed = await call(install, authentication);
    expect(installed.status, JSON.stringify(installed.body)).toBe(200);
    for (const file of files) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, 'utf8')).not.toContain('from-the-project');
    }
  });
});

describe('authorized published descriptor repair contract', () => {
  const input = { contextGraphId: 'repair-cg', kaUal: 'did:dkg:evm:31337/0x00000000000000000000000000000000000000a1/402' };
  it.each([undefined, true, false])('passes dryRun=%s explicitly to the SDK', async dryRun => {
    const repairPublishedKnowledgeAssetDescriptor = vi.fn(async () => ({ status: dryRun === false ? 'repaired' : 'verified' }));
    const result = await callRoute(handleKnowledgeAssetsRoutes, 'POST',
      '/api/knowledge-assets/asset/vm/repair-descriptor', OPERATOR, {
        body: JSON.stringify({ ...input, dryRun }), agent: { repairPublishedKnowledgeAssetDescriptor,
          listContextGraphs: vi.fn(async () => [{ id: input.contextGraphId, subscribed: true, synced: true }]) },
      });
    expect(result).toEqual({ status: 200, body: { status: dryRun === false ? 'repaired' : 'verified' } });
    expect(repairPublishedKnowledgeAssetDescriptor).toHaveBeenCalledExactlyOnceWith({ ...input, name: 'asset', lifecycleOwner: undefined, subGraphName: undefined, dryRun: dryRun !== false });
  });
  it.each([null, 0, 1, 'false', {}, []])('rejects non-boolean dryRun=%j before SDK access', async dryRun => {
    const repairPublishedKnowledgeAssetDescriptor = vi.fn();
    const result = await callRoute(handleKnowledgeAssetsRoutes, 'POST',
      '/api/knowledge-assets/asset/vm/repair-descriptor', OPERATOR,
      { body: JSON.stringify({ ...input, dryRun }), agent: { repairPublishedKnowledgeAssetDescriptor } });
    expect(result.status).toBe(400);
    expect(repairPublishedKnowledgeAssetDescriptor).not.toHaveBeenCalled();
  });
});


it('passes an explicit lifecycle owner separately from the confirmed UAL', async () => {
  const input = { contextGraphId: 'repair-cg', kaUal: 'did:dkg:evm:31337/0x00000000000000000000000000000000000000a1/402', lifecycleOwner: '12D3KooWLifecycleOwner' };
  const repairPublishedKnowledgeAssetDescriptor = vi.fn(async () => ({ status: 'verified' }));
  const result = await callRoute(handleKnowledgeAssetsRoutes, 'POST', '/api/knowledge-assets/asset/vm/repair-descriptor', OPERATOR,
    { body: JSON.stringify(input), agent: { repairPublishedKnowledgeAssetDescriptor,
      listContextGraphs: vi.fn(async () => [{ id: input.contextGraphId, subscribed: true, synced: true }]) } });
  expect(result.status).toBe(200);
  expect(repairPublishedKnowledgeAssetDescriptor).toHaveBeenCalledExactlyOnceWith({ ...input, name: 'asset', subGraphName: undefined, dryRun: true });
});
it.each([null, 42, '', ' owner ', 'x'.repeat(257)])('rejects invalid lifecycleOwner=%j before SDK access', async lifecycleOwner => {
  const repairPublishedKnowledgeAssetDescriptor = vi.fn();
  const result = await callRoute(handleKnowledgeAssetsRoutes, 'POST', '/api/knowledge-assets/asset/vm/repair-descriptor', OPERATOR,
    { body: JSON.stringify({ contextGraphId: 'repair-cg', kaUal: 'ual', lifecycleOwner }), agent: { repairPublishedKnowledgeAssetDescriptor } });
  expect(result.status).toBe(400); expect(repairPublishedKnowledgeAssetDescriptor).not.toHaveBeenCalled();
});
