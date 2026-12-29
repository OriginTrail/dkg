// SPDX-License-Identifier: Apache-2.0
/**
 * `POST /api/marketplace/v1/chat/completions` while its budget is busy,
 * against MockChainAdapter with the real seller in the same process: a call
 * whose client closes while it waits is never sent and gets no answer
 * written, and a call with no room in its budget's queue gets 429 with
 * `Retry-After`, at once.
 */
import { EventEmitter } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AccessKeys,
  Buyer,
  BuyerStore,
  Gateway,
  Router,
  Seller,
  decodeMessage,
  encodeMessage,
  serviceIdOf,
  signServiceOffer,
  type QuoteResponse,
} from '@origintrail-official/dkg-marketplace';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:gateway-route';
const CHAT = { model: MODEL, messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 20 };
const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } };
const calls = ['a', 'b'].map(id => ({ type: 'function' as const, id, function: { name: 'lookup', arguments: '{}' } }));
const PATH = '/api/marketplace/v1/chat/completions';

let dir: string;
let chain: MarketplaceChainAdapter;
let gateway: Gateway;
let keys: AccessKeys;
let secret: string;
let sends: number;
let gate: Promise<void> | undefined;

/** A request through the route, and its response as a client would see it; `res` closes as a client that goes away. */
function request(body: unknown, raw = JSON.stringify(body)) {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false, destroyed: false });
  res.writeHead = (status: number, headers?: Record<string, string>) => { res.statusCode = status; res.headers = headers; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = Object.assign(new EventEmitter(), { method: 'POST', url: PATH, __dkgPrebufferedBody: Buffer.from(raw) });
  const url = new URL(`http://127.0.0.1${PATH}`);
  const done = handleMarketplaceRoutes({
    req, res, url, path: url.pathname, marketplaceGateway: gateway,
    actor: { authentication: requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: secret }) },
  } as unknown as RequestContext);
  const close = () => { res.destroyed = true; res.emit('close'); };
  return { res, done, close };
}

const turnsOf = () => (gateway as unknown as { turns: { size: number } }).turns.size;
const waitingOf = () => (gateway as unknown as { turns: { waiting: number } }).turns.waiting;

async function setUp(turns?: { waitingPerKey: number; calls: number }): Promise<void> {
  const mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  await mock.ensureProfile();
  const store = new BuyerStore(join(dir, 'buyer'));
  const buyer = new Buyer({ chain, store, config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const { epoch } = await chain.getEpochTimes();
  await buyer.fund({ epoch, source: { kind: 'wallet' }, services: [{ serviceId: serviceIdOf(MODEL), serviceClass: 1, value: 10n ** 6n, maxPricePerUnit: 100n }] });
  const seller = new Seller({
    chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{
      model: MODEL, serviceId: serviceIdOf(MODEL), pricePerUnit: 10n, capacity: null, provenance: 'upstream-claimed',
      tools: true,
      connector: { kind: 'openai', complete: async input => input.tools?.length
        ? { content: null, tool_calls: calls, promptTokens: 7, completionTokens: 5 }
        : { content: 'synthetic answer', promptTokens: 7, completionTokens: 5 } },
    }],
  });
  await seller.load();
  await seller.tick();
  const offers = [await signServiceOffer(chain, NODE.address, (await chain.getMarketplaceContracts()).requestDomain, {
    seller: seller.gate.identityId, serviceId: serviceIdOf(MODEL), serviceClass: 1, unit: 'token', model: MODEL, provenance: 'upstream-claimed',
    capacity: null, peerId: 'seller-peer', pricePerUnit: 10n, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  })];
  keys = new AccessKeys(join(dir, 'buyer'));
  gateway = new Gateway({
    chain, buyerWallet: NODE.address, store, keys,
    router: new Router({ chain, offers: async () => offers, quote: async (_peer, services) => seller.quote({ services }) as Promise<QuoteResponse> }),
    send: async (_peer, payload) => {
      sends++;
      await gate;
      return encodeMessage(await seller.serve(decodeMessage(payload), 'buyer-peer'));
    },
    ...(turns ? { turns } : {}),
  });
  await gateway.load();
  ({ secret } = await keys.make({ label: 'test-agent', budget: 10n ** 18n, services: null, rps: 1_000, expiresAt: null }, 0));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-gateway-'));
  sends = 0;
  gate = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('replaying a paid answer over SSE', () => {
  it.each([false, true])('delivers exactly one paid result, tools=%s', async tools => {
    await setUp();
    const { res, done } = request({ ...CHAT, stream: true, ...(tools && { tools: [tool] }) });
    await done;
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toMatch(/^text\/event-stream/);
    const frames = res.body.split('\n\n');
    expect(frames.slice(3)).toEqual(['data: [DONE]', '']);
    const [answer, finish, last] = frames.slice(0, 3).map((frame: string) => {
      expect(frame.startsWith('data: ')).toBe(true);
      return JSON.parse(frame.slice(6));
    });
    for (const chunk of [answer, finish, last]) {
      expect(chunk).toMatchObject({ id: last.marketplace.callId, created: answer.created, model: MODEL, object: 'chat.completion.chunk' });
    }
    const delta = tools
      ? { role: 'assistant', content: null, tool_calls: calls.map((call, index) => ({ ...call, index })) }
      : { role: 'assistant', content: 'synthetic answer' };
    expect(answer.choices).toEqual([{ index: 0, delta, finish_reason: null }]);
    expect(finish.choices).toEqual([{ index: 0, delta: {}, finish_reason: tools ? 'tool_calls' : 'stop' }]);
    expect(last).toMatchObject({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 }, marketplace: { units: 12 } });
    expect(sends).toBe(1);
    expect((await keys.list())[0]!.spent).toBe('120');
  });

  it('refuses an invalid streamed call as JSON without sending it', async () => {
    await setUp();
    const { res, done } = request({ ...CHAT, stream: true, messages: [] });
    await done;
    expect(res).toMatchObject({ statusCode: 400, headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(res.body).error.code).toBe('bad_request');
    expect(sends).toBe(0);
  });
});

describe("the chat route's body", () => {
  const LIMIT = 5 * 1024 * 1024;
  /** The chat call, padded with blanks, which JSON allows, to a body of `bytes`. */
  const sized = (bytes: number) => JSON.stringify(CHAT).padEnd(bytes, ' ');

  it('answers 413 to a body over the limit while the client is still sending it', async () => {
    await setUp();
    const url = new URL(`http://127.0.0.1${PATH}`);
    const server = createServer((req, res) => void handleMarketplaceRoutes({
      req, res, url, path: url.pathname, marketplaceGateway: gateway,
      actor: { authentication: requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: secret }) },
    } as unknown as RequestContext));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    // Over the limit, and never ended: the answer comes while the body is still open.
    const client = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: PATH });
    try {
      const answer = new Promise<{ status?: number; body: string }>((resolve, reject) => {
        client.on('error', reject);
        client.on('response', res => {
          let body = '';
          res.on('data', chunk => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
      });
      client.write(sized(LIMIT + 1));
      const { status, body } = await answer;
      expect(status).toBe(413);
      // With the largest body any seller takes, where the gateway's own refusal has it.
      expect(JSON.parse(body)).toEqual({
        error: { code: 'request_too_large', type: 'marketplace', message: 'the body is larger than 5242880 bytes: send a shorter conversation' },
        max_request_bytes: 5_234_688,
      });
      expect(sends).toBe(0);
    } finally {
      client.destroy();
      server.closeAllConnections();
      server.close();
    }
  });

  it('takes a body of exactly the limit', async () => {
    await setUp();
    const { res, done } = request(undefined, sized(LIMIT));
    await done;
    expect(res.statusCode).toBe(200);
    expect(sends).toBe(1);
  });

  /** The route over real HTTP, its body in chunks without a stated size, or with one. */
  async function post(body: string, headers: Record<string, string | number> = {}, path = PATH) {
    const server = createServer((req, res) => void handleMarketplaceRoutes({
      req, res, url: new URL(`http://127.0.0.1${path}`), path, marketplaceGateway: gateway,
      actor: { authentication: requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: secret }) },
    } as unknown as RequestContext));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      return await new Promise<{ status?: number; retryAfter?: string; body: string }>((resolve, reject) => {
        const client = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path, headers }, res => {
          let text = '';
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, retryAfter: res.headers['retry-after'], body: text }));
        });
        client.on('error', reject);
        // An answer may come before the whole body went out: what the socket says after it no longer matters.
        client.on('socket', socket => socket.on('error', () => undefined));
        client.write(body.slice(0, 1_000));
        client.end(body.slice(1_000));
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it('takes room for a body past 512 KiB before it reads it, gives it back after the answer, and answers 503 without any', async () => {
    await setUp();
    const room = gateway.largeRoom;
    const before = room.free;
    const large = sized(600 * 1024);
    const stated = { 'Content-Length': Buffer.byteLength(large) };
    let open!: () => void;
    gate = new Promise<void>((resolve) => { open = resolve; });
    const running = post(large, stated);
    await vi.waitFor(() => expect(sends).toBe(1));
    expect(room.free).toBe(before - 1);
    open();
    expect((await running).status).toBe(200);
    expect((await post(large)).status).toBe(200);
    expect(room.free).toBe(before);

    const held = Array.from({ length: before }, () => room.take()!);
    try {
      for (const headers of [stated, {}]) {
        const refused = await post(large, headers);
        expect(refused).toMatchObject({ status: 503, retryAfter: '15' });
        expect(JSON.parse(refused.body).error.code).toBe('large_calls_busy');
      }
      // A smaller body needs none, whether or not it states its size.
      const small = sized(1_000);
      expect((await post(small, { 'Content-Length': 1_000 })).status).toBe(200);
      expect((await post(small)).status).toBe(200);
      expect(sends).toBe(4);
    } finally {
      for (const giveBack of held) giveBack();
    }
  });

  it('refuses a body whose stated size no seller takes without reading it, and a call service still takes 512 KiB', async () => {
    await setUp();
    expect(await post(sized(LIMIT + 1), { 'Content-Length': LIMIT + 1 })).toMatchObject({ status: 413 });
    const run = await post(sized(512 * 1024 + 1), {}, '/api/marketplace/v1/calls/run');
    expect(run.status).toBe(413);
    expect(JSON.parse(run.body).error.message).toBe('the body is larger than 512 KiB: send shorter inputs to a call service');
    expect(sends).toBe(0);
  });

  it('answers 400 to a body that is not JSON', async () => {
    await setUp();
    const { res, done } = request(undefined, '{"model":');
    await done;
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toEqual({ code: 'bad_request', type: 'marketplace', message: 'the body must be JSON' });
    expect(sends).toBe(0);
  });
});

describe('the chat route while its budget is busy', () => {
  it('never sends a call whose client closed while it waited, and writes it no answer', async () => {
    await setUp();
    let open!: () => void;
    gate = new Promise<void>((resolve) => { open = resolve; });
    const running = request(CHAT);
    await vi.waitFor(() => expect(sends).toBe(1));
    const leaving = request(CHAT);
    await vi.waitFor(() => expect(waitingOf()).toBe(1));
    leaving.close();
    await leaving.done;
    expect(leaving.res).toMatchObject({ statusCode: 0, writableEnded: false });
    expect(turnsOf()).toBe(1);
    open();
    await running.done;
    expect(running.res.statusCode).toBe(200);
    expect(JSON.parse(running.res.body)).toMatchObject({ object: 'chat.completion' });
    expect(sends).toBe(1);
    expect((await keys.list())[0]!.spent).toBe('120');
  });

  it.each([true, false])('keeps Retry-After and a JSON 429 when busy, stream=%s', async stream => {
    await setUp({ waitingPerKey: 0, calls: 16 });
    let open!: () => void;
    gate = new Promise<void>((resolve) => { open = resolve; });
    const running = request(CHAT);
    await vi.waitFor(() => expect(sends).toBe(1));
    const refused = request({ ...CHAT, stream });
    await refused.done;
    expect(refused.res).toMatchObject({ statusCode: 429, headers: expect.objectContaining({ 'Retry-After': '5' }) });
    expect(JSON.parse(refused.res.body)).toMatchObject({ error: { code: 'budget_busy', type: 'marketplace' } });
    open();
    await running.done;
    expect(running.res.statusCode).toBe(200);
  });

  it('answers a request that takes no listeners, as a stand-in for one, without watching for its client', async () => {
    await setUp();
    const res: any = { statusCode: 0, body: '' };
    res.writeHead = (status: number) => { res.statusCode = status; };
    res.setHeader = () => undefined;
    res.end = (text: string) => { res.body = text; res.writableEnded = true; };
    const req: any = { method: 'POST', url: PATH, __dkgPrebufferedBody: Buffer.from(JSON.stringify(CHAT)) };
    const url = new URL(`http://127.0.0.1${PATH}`);
    await handleMarketplaceRoutes({
      req, res, url, path: url.pathname, marketplaceGateway: gateway,
      actor: { authentication: requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: secret }) },
    } as unknown as RequestContext);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ object: 'chat.completion' });
  });
});
