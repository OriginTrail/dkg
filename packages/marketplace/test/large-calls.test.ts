// SPDX-License-Identifier: Apache-2.0
/**
 * Large calls, past 512 KiB or 256 messages, between a gateway and a real
 * seller in one process against MockChainAdapter: which seller gets one, what
 * it sets aside, what is refused before anything is signed, a lost answer, the
 * turns beside other calls, and either side as an older version plays it.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AccessKeys, BUYER_LEDGER_FILE, Buyer, BuyerStore, Gateway, LARGE_CALLS, LargeRoom, MAX_UNSETTLED_PER_SELLER, PEER_LIMITS, Router, STRANGER_BYTES, Seller, UpstreamError,
  decodeMessage, encodeMessage, largeTermsOf, serviceIdOf, signServiceOffer,
  type AccessKey, type Completion, type CompletionCall, type GatewayAnswer, type GatewayDeps, type LargeAsk, type QuoteResponse, type ServeResponse,
  type ServiceOffer,
} from '../src/index.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:large';
const OTHER = 'urn:test:model:large-other';
const PRICE = 10n;
const BUYER_PEER = 'buyer-peer';
const KIB = 1024;
/** 200,000 tokens of context: calls up to 1,000,000 bytes. */
const CONTEXT = 200_000;

let dir: string;
let chain: MarketplaceChainAdapter;
let seller: Seller;
let gateway: Gateway;
let deps: GatewayDeps;
let caller: { key: AccessKey };
let sellerRoom: LargeRoom;
/** A new seller over the same files, in place of the one before. */
let restartSeller: () => Promise<void>;
/** What went over the wire, in order. */
let sent: Array<{ kind: 'serve' | 'serve-large'; id: string; bytes: number; request: { maxUnits: string; nonce: string } }>;
let asked: LargeAsk[];
/** What the backend answers, and the calls it got. */
let backend: { next: (call: CompletionCall) => Promise<Completion>; calls: CompletionCall[]; timeouts: Array<number | undefined> };
/** Changes what a side sends, as an older version or a bad line would. */
let quoteAs: (answer: QuoteResponse) => unknown;
let onLarge: (id: string, answer: () => Promise<Uint8Array>) => Promise<Uint8Array>;

const textOf = (bytes: number) => 'a'.repeat(bytes);
const chat = (content: string, more: object = {}) => ({ model: MODEL, messages: [{ role: 'user', content }], max_tokens: 20, ...more });
const messagesOf = (count: number) => Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'a' }));
const call = (body: unknown, signal?: AbortSignal) => gateway.chatCompletion(caller, body, { signal });
const bodyOf = (a: GatewayAnswer) => a.body as any;
const ledger = async (type: string) => (await readFile(join(dir, 'buyer', BUYER_LEDGER_FILE), 'utf8').catch(() => ''))
  .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === type);
const until = async (done: () => boolean) => { for (let i = 0; i < 1_000 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); expect(done()).toBe(true); };

/** The buyer's `serve-large`, as the seller's protocol handler takes it in: a stream reads what its place allows. */
async function serveLarge(payload: Uint8Array, peer = BUYER_PEER): Promise<Uint8Array> {
  let abort!: (reason: Error) => void;
  const cut = new Promise<never>((_, reject) => { abort = reject; });
  cut.catch(() => undefined);
  const grant = seller.large.grants(peer, abort);
  try {
    if (payload.length > grant.maxBytes) throw new Error('the stream was ended: too many bytes');
    return encodeMessage(await seller.serve(decodeMessage(payload), peer, true));
  } finally {
    grant.release?.();
  }
}

async function setUp(over: { contextTokens?: number; models?: string[]; value?: bigint; buyer?: Partial<GatewayDeps> } = {}): Promise<void> {
  const contextTokens = 'contextTokens' in over ? over.contextTokens : CONTEXT;
  const models = over.models ?? [MODEL];
  const mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  await mock.ensureProfile();
  const store = new BuyerStore(join(dir, 'buyer'));
  const buyer = new Buyer({ chain, store, config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const { epoch } = await chain.getEpochTimes();
  await buyer.fund({
    epoch, source: { kind: 'wallet' },
    services: models.map((m) => ({ serviceId: serviceIdOf(m), serviceClass: 1, value: over.value ?? 10n ** 9n, maxPricePerUnit: 100n })),
  });
  const newSeller = () => new Seller({
    chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300, largeRoom: sellerRoom,
    services: models.map((m) => ({
      model: m, serviceId: serviceIdOf(m), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const,
      ...(contextTokens ? { contextTokens } : {}),
      connector: {
        kind: 'openai' as const,
        complete: async (c: CompletionCall, _scope?: string, timeoutMs?: number) => {
          backend.calls.push(c);
          backend.timeouts.push(timeoutMs);
          return backend.next(c);
        },
      },
    })),
  });
  restartSeller = async () => {
    seller = newSeller();
    await seller.load();
    await seller.tick();
  };
  await restartSeller();
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  const offers: ServiceOffer[] = await Promise.all(models.map((m) => signServiceOffer(chain, NODE.address, domain, {
    seller: seller.gate.identityId, serviceId: serviceIdOf(m), serviceClass: 1, unit: 'token', model: m, provenance: 'upstream-claimed',
    capacity: null, peerId: 'seller-peer', pricePerUnit: PRICE, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  })));
  const router = new Router({
    chain, offers: async () => offers,
    quote: async (_peer, services, large) => {
      if (large) asked.push(large);
      const answer = await seller.quote(decodeMessage(encodeMessage({ services, ...(large ? { large } : {}) })), BUYER_PEER);
      return quoteAs(decodeMessage(encodeMessage(answer)) as QuoteResponse);
    },
  });
  const record = (kind: 'serve' | 'serve-large', id: string, payload: Uint8Array) =>
    sent.push({ kind, id, bytes: payload.length, request: (decodeMessage(payload) as any).request });
  deps = {
    chain, buyerWallet: NODE.address, store, router, keys: new AccessKeys(join(dir, 'buyer')),
    send: async (_peer, payload, id) => {
      record('serve', id, payload);
      return encodeMessage(await seller.serve(decodeMessage(payload), BUYER_PEER));
    },
    large: {
      peerId: BUYER_PEER,
      send: async (_peer, payload, id) => {
        record('serve-large', id, payload);
        return onLarge(id, () => serveLarge(payload));
      },
    },
    modelOf: async (serviceId) => offers.find((o) => o.serviceId === serviceId)?.model,
    ...over.buyer,
  };
  gateway = new Gateway(deps);
  await gateway.load();
  caller = { key: (await deps.keys.make({ label: 'test', budget: 10n ** 30n, services: null, rps: 1_000, expiresAt: null }, 0)).key };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-large-'));
  sent = [];
  asked = [];
  sellerRoom = new LargeRoom(4);
  backend = {
    next: async (c) => ({ content: 'a long answer', promptTokens: JSON.stringify(c.messages).length > 500_000 ? 150_000 : 7, completionTokens: 8 }),
    calls: [], timeouts: [],
  };
  quoteAs = (answer) => answer;
  onLarge = (_id, answer) => answer();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** Nothing was asked of the budget: no nonce, no signed request, nothing sent. */
async function expectUnsigned(): Promise<void> {
  expect(sent).toEqual([]);
  expect(await ledger('nonce')).toEqual([]);
}

describe('a call past 512 KiB', () => {
  it('goes on its own protocol after its seller kept a place, and pays for the tokens the backend counted', async () => {
    await setUp();
    const answer = await call(chat(textOf(900_000)));
    expect(answer.status).toBe(200);
    expect(bodyOf(answer)).toMatchObject({
      choices: [{ message: { content: 'a long answer' } }], marketplace: { units: 150_008, value: String(150_008n * PRICE) },
    });
    expect(sent.map((s) => s.kind)).toEqual(['serve-large']);
    // Input at the most the context holds with its margin, never less than a smaller call may count, and the answer.
    const maxUnits = BigInt(PEER_LIMITS.serveRequestBytes) + 20n;
    expect(sent[0]!.request.maxUnits).toBe(maxUnits.toString());
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ maxUnits: maxUnits.toString(), messages: 1 });
    // The question told the seller no less than what came.
    expect(asked[0]!.bytes).toBeGreaterThanOrEqual(sent[0]!.bytes);
    expect(asked[0]!.bytes - sent[0]!.bytes).toBeLessThan(64);
    expect(backend.timeouts[0]).toBeLessThanOrEqual(LARGE_CALLS.backendMs);
    expect(sellerRoom.free).toBe(4);
  });

  it('is no large call up to the size `serve` takes: no question, the same protocol, its bytes as its units', async () => {
    await setUp();
    // The request's own size varies by a few digits: the largest that still goes on `serve`, and one past it.
    const limit = PEER_LIMITS.serveRequestBytes - PEER_LIMITS.envelopeBytes;
    backend.next = async () => ({ content: 'ok', promptTokens: 7, completionTokens: 5 });
    expect((await call(chat(textOf(1_000)))).status).toBe(200);
    const overhead = sent[0]!.bytes - 1_000;
    const small = textOf(limit - overhead - 64);
    expect((await call(chat(small))).status).toBe(200);
    expect(asked).toEqual([]);
    expect(sent[1]).toMatchObject({ kind: 'serve', request: { maxUnits: String(small.length + 24 + 20) } });
    expect((await call(chat(textOf(limit - overhead + 1)))).status).toBe(200);
    expect(sent[2]!.kind).toBe('serve-large');
    expect(backend.timeouts.slice(0, 2)).toEqual([undefined, undefined]);
  });

  it('is taken just under what the seller states, and refused just over it before anything is signed', async () => {
    await setUp();
    const { maxBytes } = largeTermsOf(CONTEXT);
    expect(maxBytes).toBe(1_000_000);
    expect(await call(chat(textOf(maxBytes)))).toMatchObject({
      status: 413, body: { error: { code: 'request_too_large' }, max_request_bytes: maxBytes - 2 * PEER_LIMITS.envelopeBytes },
    });
    await expectUnsigned();
    expect(asked).toEqual([]);
    // A body of exactly what the answer named goes through.
    const frame = JSON.stringify(chat('')).length;
    expect((await call(chat(textOf(maxBytes - 2 * PEER_LIMITS.envelopeBytes - frame)))).status).toBe(200);
    expect(sent.map((s) => s.kind)).toEqual(['serve-large']);
  });

  it('may have up to 4,096 messages, however small', async () => {
    await setUp();
    expect((await call({ model: MODEL, messages: messagesOf(256), max_tokens: 20 })).status).toBe(200);
    expect((await call({ model: MODEL, messages: messagesOf(257), max_tokens: 200_000 })).status).toBe(200);
    expect((await call({ model: MODEL, messages: messagesOf(4_096), max_tokens: 200_000 })).status).toBe(200);
    expect(sent.map((s) => s.kind)).toEqual(['serve', 'serve-large', 'serve-large']);
    const over = await call({ model: MODEL, messages: messagesOf(4_097), max_tokens: 20 });
    expect(over.status).toBe(400);
    expect(bodyOf(over).error.message).toContain('4096');
    expect(sent).toHaveLength(3);
  });

  it('is shown in the list of models with the largest body a call may have', async () => {
    await setUp();
    expect(bodyOf(await gateway.models()).data[0]).toMatchObject({ max_request_bytes: 1_000_000 - 8 * KIB, context_length: CONTEXT });
  });

  it('needs its longer time before calls stop for the epoch, which a smaller call does not', async () => {
    await setUp();
    const times = await chain.getEpochTimes();
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, now: times.endsAt - 180 - 200 });
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 503, body: { error: { code: 'epoch_ending' } } });
    await expectUnsigned();
  });

  it('keeps records an older version reads: the same fields as for a smaller call', async () => {
    await setUp();
    await call(chat('short'));
    await call(chat(textOf(900_000)));
    const lines = (await readFile(join(dir, 'buyer', BUYER_LEDGER_FILE), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const shapes = lines.filter((l) => l.type !== 'key').map((l) => JSON.stringify(Object.keys(l)));
    const half = shapes.length / 2;
    expect(half).toBeGreaterThan(1);
    expect(shapes.slice(half)).toEqual(shapes.slice(0, half));
    expect(lines.every((l) => JSON.stringify(l).length < 4_096)).toBe(true);
  });
});

describe('an older version at one end', () => {
  /** A quote answer as a version without large calls gives it. */
  const oldQuote = (a: QuoteResponse) => ({ ...a, offers: a.offers.map(({ large: _large, ...rest }) => rest) });

  it('as the seller: it is never sent a large call, and the buyer hears the size it takes', async () => {
    await setUp({ contextTokens: undefined });
    quoteAs = oldQuote;
    expect(await call(chat(textOf(900_000)))).toMatchObject({
      status: 413, body: { error: { code: 'request_too_large' }, max_request_bytes: 516_096 },
    });
    expect(await call({ model: MODEL, messages: messagesOf(257), max_tokens: 20 })).toMatchObject({ status: 400, body: { error: { code: 'bad_request' } } });
    await expectUnsigned();
    expect(asked).toEqual([]);
    expect((await call(chat('short'))).status).toBe(200);
    expect(bodyOf(await gateway.models()).data[0]).toMatchObject({ max_request_bytes: 516_096 });
    expect(bodyOf(await gateway.models()).data[0]).not.toHaveProperty('context_length');
  });

  it('as the seller that went back to it after a quote: no word on the question is a no, and nothing is signed', async () => {
    await setUp();
    quoteAs = (a) => (asked.length > 0 ? oldQuote(a) : a);
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 503, body: { error: { code: 'large_calls_busy' } }, headers: { 'Retry-After': expect.any(String) } });
    expect(asked).toHaveLength(1);
    await expectUnsigned();
  });

  it('as the buyer: its question names services alone, its calls are served as before, and one too large is refused on `serve`', async () => {
    await setUp({ buyer: { large: undefined } });
    expect((await call(chat('short'))).status).toBe(200);
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 413 });
    expect(asked).toEqual([]);
    expect(sent.map((s) => s.kind)).toEqual(['serve']);
    // More messages than `serve` takes, sent all the same: refused as before, without a run.
    const raw = { request: sent[0]!.request, signature: `0x${'11'.repeat(65)}`, body: { messages: messagesOf(257), max_tokens: 20 } };
    expect(await seller.serve(raw, BUYER_PEER)).toMatchObject({ ok: false, code: 'BadRequest' });
    expect(backend.calls).toHaveLength(1);
  });
});

describe('what is refused before the buyer signs', () => {
  it('a call the seller has no room for: 503 with Retry-After, and it goes through once there is room', async () => {
    await setUp();
    const held = Array.from({ length: 4 }, () => sellerRoom.take()!);
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 503, body: { error: { code: 'large_calls_busy' } }, headers: { 'Retry-After': '15' } });
    await expectUnsigned();
    // Smaller calls need no room.
    expect((await call(chat('short'))).status).toBe(200);
    held[0]!();
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
  });

  it('a call its budget does not cover in full', async () => {
    await setUp({ value: 5_000_000n });
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' } } });
    await expectUnsigned();
  });

  it('a call whose client went away while the seller was asked', async () => {
    await setUp();
    const client = new AbortController();
    quoteAs = (a) => {
      if (asked.length > 0) client.abort();
      return a;
    };
    expect(await call(chat(textOf(900_000)), client.signal)).toMatchObject({ status: 499 });
    await expectUnsigned();
  });

  it('a call the seller counts no budget for: 402', async () => {
    await setUp();
    quoteAs = (a) => (asked.length > 0 ? { ...a, offers: a.offers.map((o) => ({ ...o, large: { ...o.large, ready: false, why: 'no_budget' } })) } : a);
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 402, body: { error: { code: 'soft_ceiling' } } });
    await expectUnsigned();
  });

  it('a call its seller would now serve under other terms', async () => {
    await setUp();
    quoteAs = (a) => (asked.length > 0 ? { ...a, offers: a.offers.map((o) => ({ ...o, large: { ...o.large, maxInputUnits: 1 } })) } : a);
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 503 });
    await expectUnsigned();
  });
});

describe('a large call that goes wrong after it was signed', () => {
  it('is asked for and sent once more when its answer is lost, served and charged once', async () => {
    await setUp();
    let tries = 0;
    onLarge = async (_id, answer) => {
      const bytes = await answer();
      if (++tries === 1) throw new Error('the stream broke');
      return bytes;
    };
    const answer = await call(chat(textOf(900_000)));
    expect(answer.status).toBe(200);
    expect(backend.calls).toHaveLength(1);
    expect(sent.map((s) => s.request.nonce)).toEqual(['0', '0']);
    expect(new Set(sent.map((s) => s.id)).size).toBe(1);
    expect(asked).toHaveLength(2);
    expect(seller.ledger.inState('served')).toHaveLength(1);
    expect(sellerRoom.free).toBe(4);
  });

  it('is sent once more when the stream broke before the seller had it all', async () => {
    await setUp();
    let tries = 0;
    onLarge = async (_id, answer) => {
      if (++tries > 1) return answer();
      seller.large.grants(BUYER_PEER, () => undefined).release?.();
      throw new Error('the stream broke');
    };
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
    expect(backend.calls).toHaveLength(1);
  });

  it.each([40, 58])('is served once when the line dropped for %i s while it was sent', async (seconds) => {
    await setUp();
    let back = Infinity;
    onLarge = async (_id, answer) => {
      if (sent.length > 1) return answer();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
      back = Date.now() + seconds * 1_000;
      seller.large.grants(BUYER_PEER, () => undefined).release?.();
      throw new Error('the stream broke');
    };
    // Until the line is back no question reaches the seller.
    const quote = seller.quote.bind(seller);
    vi.spyOn(seller, 'quote').mockImplementation(async (...args) => {
      if (sent.length > 0 && Date.now() < back) throw new Error('unreachable');
      return quote(...args);
    });
    try {
      let answer: GatewayAnswer | undefined;
      const done = call(chat(textOf(900_000))).then((a) => { answer = a; });
      while (sent.length === 0) await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 90 && !answer; i++) await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(answer!.status).toBe(200);
      expect(backend.calls).toHaveLength(1);
      expect(sent.map((s) => s.request.nonce)).toEqual(['0', '0']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves its amount to the next call when its backend refused it, small or large', async () => {
    await setUp();
    const { next } = backend;
    const id = subscriptionIdOf(NODE.address, (await chain.getEpochTimes()).epoch);
    const held = () => gateway.heldValue(id, 0);
    const large = (BigInt(PEER_LIMITS.serveRequestBytes) + 20n) * PRICE;
    const refuseNext = () => { backend.next = async () => { backend.next = next; throw new UpstreamError('too long', 400); }; };
    refuseNext();
    expect(bodyOf(await call(chat(textOf(900_000))))).toMatchObject({ sellerCode: 'BadRequest' });
    expect(held()).toBe(large);
    // The next one, a small one, holds nothing more; a small one refused, and a large one after it, hold the large one's.
    expect((await call(chat('a question'))).status).toBe(200);
    expect(held()).toBe(large);
    refuseNext();
    expect(bodyOf(await call(chat('a question')))).toMatchObject({ sellerCode: 'BadRequest' });
    onLarge = async () => { throw new Error('the stream broke'); };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    try {
      let answer: GatewayAnswer | undefined;
      const before = sent.length;
      const done = call(chat(textOf(900_000))).then((a) => { answer = a; });
      // Time moves on only once the call is on its way, and leaves the disk its turns.
      while (sent.length === before) await new Promise((resolve) => setImmediate(resolve));
      while (!answer) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await done;
      expect(answer!.status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
    expect(held()).toBe(2n * large);
    expect([...new Set(sent.map((s) => s.request.nonce))]).toEqual(['0', '1']);
    expect(sent.at(-1)!.request.nonce).toBe('1');
  });

  it('is answered 413 when it has more tokens than its model takes, in both protocols, and the next call takes its place', async () => {
    await setUp();
    const { next } = backend;
    const id = subscriptionIdOf(NODE.address, (await chain.getEpochTimes()).epoch);
    const refuseNext = () => { backend.next = async () => { backend.next = next; throw new UpstreamError('too long', 400, true); }; };
    const tooLong = {
      error: { code: 'request_too_large', type: 'marketplace',
        message: `the call has more tokens than the model takes: this model's maximum context length is ${CONTEXT} tokens; send a shorter conversation or a lower max_tokens` },
      context_length: CONTEXT, sellerCode: 'BadRequest', retry: false,
    };
    // Text for more tokens than the context, a token a byte: the second fits `serve`.
    for (const content of [textOf(900_000), textOf(300_000)]) {
      refuseNext();
      expect(await call(chat(content))).toMatchObject({ kind: 'refusal', status: 413, body: tooLong });
    }
    expect(sent.map((s) => s.kind)).toEqual(['serve-large', 'serve']);
    // Shorter, it is served under the same nonce, and nothing more is held.
    const held = gateway.heldValue(id, 0);
    expect((await call(chat('a shorter question'))).status).toBe(200);
    expect(sent.map((s) => s.request.nonce)).toEqual(['0', '0', '0']);
    expect(gateway.heldValue(id, 0)).toBe(held);
    expect((await gateway.activity()).calls.flatMap((c) => c.problem ?? [])).toEqual(['TooLong', 'TooLong']);
  });

  it('is not taken for too long when it can only fit the context its seller states, and counts against that seller', async () => {
    await setUp();
    backend.next = async () => { throw new UpstreamError('too long', 400, true); };
    for (let i = 0; i < MAX_UNSETTLED_PER_SELLER; i++) {
      expect(await call(chat('a question'))).toMatchObject({ status: 502, body: { error: { code: 'seller_refused' }, sellerCode: 'BadRequest' } });
    }
    expect((await gateway.activity()).calls.every((c) => c.problem === 'BadRequest')).toBe(true);
    expect(await call(chat('a question'))).toMatchObject({ status: 503, body: { error: { code: 'no_seller' } } });
  });

  it('is answered 413 without a context its seller does not state, and stays 502 for a seller that does not say why', async () => {
    await setUp({ contextTokens: undefined });
    const { next } = backend;
    backend.next = async () => { throw new UpstreamError('too long', 400, true); };
    const refused = await call(chat('a question'));
    expect(refused).toMatchObject({ status: 413, body: { error: { code: 'request_too_large', message: expect.stringContaining("this model's maximum context length is exceeded; send a shorter conversation") } } });
    expect(refused.body).not.toHaveProperty('context_length');
    // As a seller before this one answers: the same code, without the field.
    backend.next = async () => { throw new UpstreamError('too long', 400); };
    expect(await call(chat('a question'))).toMatchObject({ status: 502, body: { error: { code: 'seller_refused' }, sellerCode: 'BadRequest', retry: false } });
    backend.next = next;
    expect((await call(chat('a question'))).status).toBe(200);
  });

  it('that finds only the mark of an answer sent before asks for the stored one', async () => {
    await setUp();
    let tries = 0;
    onLarge = async (_id, answer) => {
      const bytes = await answer();
      return ++tries === 1 ? new TextEncoder().encode('RESPONSE_GONE') : bytes;
    };
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
    expect(sent.map((s) => s.id.split(':').at(-1))).toEqual(['0', '1']);
    expect(backend.calls).toHaveLength(1);
  });

  it('is given its stored answer by a seller that restarted, though its budget holds no second call', async () => {
    // Room for one call at its most, 5,242,880 wei and its answer, and not for two.
    await setUp({ value: 8_000_000n });
    onLarge = async (_id, answer) => {
      const bytes = await answer();
      if (sent.length > 1) return bytes;
      await restartSeller();
      throw new Error('the stream broke');
    };
    backend.next = async () => ({ content: 'a long answer', promptTokens: 400_000, completionTokens: 8 });
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
    expect(backend.calls).toHaveLength(1);
    expect(asked.map((a) => a.call)).toEqual([undefined, expect.stringMatching(/^0x[0-9a-f]{64}$/)]);
  });

  it('whose backend adds much to a small text is not charged, and the service goes on taking large calls', async () => {
    await setUp();
    backend.next = async () => ({ content: 'x', promptTokens: 30_000, completionTokens: 8 });
    expect((await call({ model: MODEL, messages: messagesOf(300), max_tokens: 20 })).status).toBe(502);
    expect(seller.ledger.inState('served')).toEqual([]);
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
  });

  it('whose backend counts more than the cap is not charged, and the service takes no more until a restart', async () => {
    await setUp();
    backend.next = async () => ({ content: 'x', promptTokens: 600_000, completionTokens: 8 });
    expect((await call(chat(textOf(900_000)))).status).toBe(502);
    expect(seller.ledger.inState('served')).toEqual([]);
    expect(seller.large.termsOf(serviceIdOf(MODEL))).toBeUndefined();
    backend.next = async () => ({ content: 'ok', promptTokens: 7, completionTokens: 5 });
    const again = await call(chat(textOf(900_000)));
    expect([413, 503]).toContain(again.status);
    expect(sent).toHaveLength(1);
  });

  it('is never answered with a receipt over its signed cap', async () => {
    await setUp();
    onLarge = async (_id, answer) => {
      const a = decodeMessage(await answer()) as ServeResponse & { ok: true };
      return encodeMessage({ ...a, receipt: { ...a.receipt, units: '900000', valueWei: '9000000' } });
    };
    expect(await call(chat(textOf(900_000)))).toMatchObject({ status: 502, body: { error: { code: 'bad_receipt' } } });
  });
});

describe('a buyer that restarts while its large call runs', () => {
  it.each([['the same call', 900_000], ['another call', 800_000]])('and is sent %s: nothing is signed while the first runs', async (_name, bytes) => {
    await setUp();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const answer = backend.next;
    backend.next = async (c) => {
      if (backend.calls.length === 1) await gate;
      return answer(c);
    };
    const first = call(chat(textOf(900_000)));
    await until(() => backend.calls.length === 1);
    const before = gateway;
    gateway = new Gateway({ ...deps, store: new BuyerStore(join(dir, 'buyer')), keys: new AccessKeys(join(dir, 'buyer')) });
    await gateway.load();
    expect(await call(chat(textOf(bytes)))).toMatchObject({ status: 503, body: { error: { code: 'large_calls_busy' } } });
    expect(sent).toHaveLength(1);
    expect(await ledger('nonce')).toHaveLength(1);
    expect(asked.map((a) => a.call)).toEqual([undefined, undefined]);
    open();
    expect((await first).status).toBe(200);
    expect(gateway).not.toBe(before);
    // Once it is served, the same call is a call of its own.
    await until(() => sellerRoom.free === 4);
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
    expect(backend.calls).toHaveLength(2);
    expect(sent.map((s) => s.request.nonce)).toEqual(['0', '1']);
  });
});

describe('a large call beside others of its subscription', () => {
  it('has its seller to itself: another call waits before it is signed, and so does a large one behind it', async () => {
    await setUp({ models: [MODEL, OTHER] });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    backend.next = async () => {
      if (backend.calls.length === 1) await gate;
      return { content: 'ok', promptTokens: 7, completionTokens: 5 };
    };
    const large = call(chat(textOf(900_000)));
    await until(() => backend.calls.length === 1);
    const small = call({ ...chat('short'), model: OTHER });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toHaveLength(1);
    expect(await ledger('nonce')).toHaveLength(1);
    open();
    expect([(await large).status, (await small).status]).toEqual([200, 200]);
    expect(sent.map((s) => s.kind)).toEqual(['serve-large', 'serve']);
  });

  it('is signed only once the calls already there are done', async () => {
    await setUp({ models: [MODEL, OTHER] });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    backend.next = async () => {
      if (backend.calls.length === 1) await gate;
      return { content: 'ok', promptTokens: 7, completionTokens: 5 };
    };
    const small = call({ ...chat('short'), model: OTHER });
    await until(() => backend.calls.length === 1);
    const client = new AbortController();
    const left = call(chat(textOf(900_000)), client.signal);
    const large = call(chat(textOf(900_000)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(asked).toEqual([]);
    // One whose client leaves while it waits is never sent.
    client.abort();
    expect((await left).status).toBe(499);
    open();
    expect([(await small).status, (await large).status]).toEqual([200, 200]);
    expect(sent.map((s) => s.kind)).toEqual(['serve', 'serve-large']);
  });
});

describe('the seller on `serve-large`', () => {
  it('gives a subscription no new place for five minutes after a call in its place that it had not signed', async () => {
    await setUp();
    expect((await call(chat(textOf(900_000)))).status).toBe(200);
    const question = { services: [serviceIdOf(MODEL)], large: asked[0]! };
    const ready = async () => (await seller.quote(question, BUYER_PEER)).offers[0]!.large!.ready;
    expect(await ready()).toBe(true);
    const forged = { request: { ...sent[0]!.request, nonce: '7' }, signature: `0x${'11'.repeat(64)}`, body: { messages: messagesOf(1), max_tokens: 20 } };
    expect(decodeMessage(await serveLarge(encodeMessage(forged)))).toMatchObject({ ok: false, code: 'BadSignature' });
    expect(sellerRoom.free).toBe(4);
    expect(await ready()).toBe(false);
  });

  it('reads next to nothing from a peer without a place, and serves it nothing', async () => {
    await setUp();
    expect(seller.large.grants('stranger', () => undefined).maxBytes).toBe(STRANGER_BYTES);
    await expect(serveLarge(encodeMessage(chat(textOf(900_000))), 'stranger')).rejects.toThrow('too many bytes');
    expect(sellerRoom.free).toBe(4);
  });

  it('keeps no place for a question copied to another peer', async () => {
    await setUp();
    await call(chat(textOf(900_000)));
    const copied = await seller.quote({ services: [serviceIdOf(MODEL)], large: asked[0] }, 'stranger');
    expect(copied.offers[0]!.large).toMatchObject({ ready: false, why: 'busy' });
    expect(sellerRoom.free).toBe(4);
  });
});
