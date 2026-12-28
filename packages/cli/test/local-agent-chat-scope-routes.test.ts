import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AllowedHttpAuthentication } from '../src/auth.js';
import type { DkgConfig } from '../src/config.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleHermesRoutes } from '../src/daemon/routes/hermes.js';
import { handleOpenclawRoutes } from '../src/daemon/routes/openclaw.js';
import { handlePrimeAgentRoutes } from '../src/daemon/routes/prime-agent.js';
import { daemonState } from '../src/daemon/state.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

// A message to the operator's local OpenClaw, Hermes or Prime Agent arrives in
// the operator's own session, so only the node's operator can send one. An
// agent's token gets 403 before the body is read and before the bridge is
// asked for anything. An agent stores its turns with its own token.

const AGENT_ADDRESS = '0x00000000000000000000000000000000000000a1';
const AGENT = requestAuthentication({ kind: 'agent', agentAddress: AGENT_ADDRESS });
const OPERATOR = requestAuthentication({ kind: 'nodeOperator' });
const AUTH_DISABLED = requestAuthentication({ kind: 'anonymous', mode: 'disabled' });
const BRIDGE = 'http://127.0.0.1:9444';

const CHANNELS = [
  ['openclaw', handleOpenclawRoutes],
  ['hermes', handleHermesRoutes],
  ['prime-agent', handlePrimeAgentRoutes],
] as const;
const CHAT_ROUTES = CHANNELS.flatMap(([id, handler]) =>
  (['send', 'stream'] as const).map((action) => [`/api/${id}-channel/${action}`, handler] as const));

let agentDir: string;
/** Every request the stand-in bridge received, as its path. */
let bridgeRequests: string[];

beforeEach(() => {
  daemonState.openClawBridgeHealth = null;
  agentDir = mkdtempSync(join(tmpdir(), 'dkg-local-agent-chat-scope-'));
  for (const name of ['HOME', 'HERMES_HOME', 'DKG_HOME', 'PRIME_AGENT_CODING_AGENT_DIR']) vi.stubEnv(name, agentDir);
  expect(homedir()).toBe(agentDir);
  const sessions = join(agentDir, '.dkg-adapter-prime-agent', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(sessions, 's1.json'), JSON.stringify({
    sessionId: 's1', bridgeUrl: BRIDGE, pid: process.pid, startedAt: now, lastActiveAt: now,
  }));

  bridgeRequests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const { pathname } = new URL(String(input));
    bridgeRequests.push(pathname);
    if (pathname.endsWith('/health')) return Response.json({ ok: true, sessionId: 's1', pid: process.pid });
    if (pathname.endsWith('/stream')) {
      return new Response('data: {"type":"final","text":"pong","sessionId":"s1","correlationId":"c1"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return Response.json({ text: 'pong', sessionId: 's1', correlationId: 'c1' });
  }));
});

afterEach(() => {
  daemonState.openClawBridgeHealth = null;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
});

async function post(
  path: string,
  handler: (ctx: RequestContext) => Promise<void>,
  authentication: AllowedHttpAuthentication,
  payload: unknown,
) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
    method: 'POST', url: path, headers: {},
  });
  const res = Object.assign(new Readable({ read() {} }), {
    statusCode: 0,
    body: '',
    writableEnded: false,
    headersSent: false,
    writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; },
    flushHeaders() {},
    write(chunk: string | Uint8Array) { this.body += Buffer.from(chunk as Uint8Array).toString('utf8'); return true; },
    end(chunk?: string) { if (chunk) this.body += chunk; this.writableEnded = true; return this; },
  });
  const memoryManager = {
    hasChatTurn: vi.fn(async () => false),
    getChatTurnPersistenceState: vi.fn(async () => null),
    storeChatExchange: vi.fn(async () => {}),
    recordChatTurnPersistenceTransition: vi.fn(async () => {}),
  };
  const localAgentIntegrations = Object.fromEntries(CHANNELS.map(([id]) => [id, {
    enabled: true,
    capabilities: { localChat: true },
    transport: { kind: `${id}-channel`, ...(id === 'prime-agent' ? {} : { bridgeUrl: BRIDGE }) },
  }]));
  await handler({
    req,
    res,
    agent: { store: { query: vi.fn(async () => ({ bindings: [] })) } },
    config: { name: 'test-node', localAgentIntegrations } as unknown as DkgConfig,
    memoryManager,
    bridgeAuthToken: 'bridge-token',
    extractionStatus: new Map(),
    path,
    authentication,
    requestAgentAddress: AGENT_ADDRESS,
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body, bodyRead: req.readableDidRead, memoryManager };
}

describe('chat with the operator\'s local agents', () => {
  const message = { text: 'ping', correlationId: 'c1' };

  it.each(CHAT_ROUTES)('POST %s answers an agent\'s token with 403 and sends nothing', async (path, handler) => {
    const answer = await post(path, handler, AGENT, message);

    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toEqual({
      error: `POST ${path} requires a node-level admin token; agent-scoped tokens cannot send messages to the operator's local agents.`,
    });
    expect(answer.bodyRead).toBe(false);
    expect(bridgeRequests).toEqual([]);
    expect(answer.memoryManager.storeChatExchange).not.toHaveBeenCalled();
  });

  it.each(CHAT_ROUTES.flatMap(([path, handler]) => [
    [path, 'the operator\'s token', handler, OPERATOR],
    [path, 'authentication switched off', handler, AUTH_DISABLED],
  ] as const))('POST %s passes the message on with %s', async (path, _caller, handler, authentication) => {
    const answer = await post(path, handler, authentication, message);

    expect(answer.status).toBe(200);
    expect(answer.body).toContain('pong');
    expect(bridgeRequests.filter((requested) => !requested.endsWith('/health'))).toHaveLength(1);
  });

  it.each(CHANNELS.flatMap(([id, handler]) => [
    [`/api/${id}-channel/persist-turn`, 'an agent\'s token', handler, AGENT],
    [`/api/${id}-channel/persist-turn`, 'the operator\'s token', handler, OPERATOR],
  ] as const))('POST %s stores a turn with %s', async (path, _caller, handler, authentication) => {
    const answer = await post(path, handler, authentication, {
      sessionId: 's1', turnId: 't1', userMessage: 'ping', assistantReply: 'pong',
    });

    expect(answer.status).toBe(200);
    expect(answer.memoryManager.storeChatExchange).toHaveBeenCalledTimes(1);
    expect(bridgeRequests).toEqual([]);
  });
});
