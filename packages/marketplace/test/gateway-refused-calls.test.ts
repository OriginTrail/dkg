// SPDX-License-Identifier: Apache-2.0
/**
 * What a call its seller refused still holds of the buyer's budget and of its
 * key (nonce-costs.ts), through the gateway against MockChainAdapter with the
 * real seller in the same process. Settlement counts a nonce once, so the next
 * call is signed under the refused one's nonce, and the two hold no more than
 * the larger cap: in every order of refusals, answers, lost answers, restarts,
 * keys, budgets, epochs and settlements, and with a seller that lands a
 * receipt for the call it refused.
 */
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter, SERVICE_CLASS_INFERENCE, SERVICE_CLASS_QUERY, hashServiceRequest, marketplaceChainOf, receiptItemOf, subscriptionIdOf,
  type MarketplaceChainAdapter, type QueryInferenceReceipt,
} from '@origintrail-official/dkg-chain';
import {
  AccessKeys, BUYER_LEDGER_FILE, Buyer, BuyerStore, Gateway, MAX_UNSETTLED_PER_SELLER, Router, SERVE_ERRORS, Seller, UpstreamError,
  decodeMessage, encodeMessage, requestFromWire, serviceIdOf, signServiceOffer,
  type AccessKey, type CallView, type Completion, type GatewayAnswer, type GatewayDeps, type OpenReceipt, type ServeErrorCode, type ServeResponse, type ServiceOffer,
  type ServiceRequestWire,
} from '../src/index.js';
import { nonceToTake } from '../src/nonce-costs.js';

const NODE = new ethers.Wallet(`0x${'44'.repeat(32)}`);
const MODEL = 'urn:test:model:refused-calls';
const OTHER = 'urn:test:model:refused-calls-other';
const PRICE = 10n;
/** What a call may cost: its input's 42 units (18 bytes and 24 of allowance) and its output limit, at PRICE. */
const mostOf = (maxTokens: number) => BigInt(42 + maxTokens) * PRICE;
/** What a served call costs: the backend's 7 and 5 tokens. */
const COST = 120n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let seller: Seller;
let restartSeller: () => Promise<void>;
let offers: ServiceOffer[];
let signOffers: () => Promise<void>;
let deps: GatewayDeps;
let gateway: Gateway;
let caller: { key: AccessKey };
let epoch: number;
/** What the backend answers each call. */
let backend: { next: () => Promise<Completion>; calls: number };
/** The requests that reached the wire, in order, and what the line makes of the seller's answer. */
let sent: Array<{ request: ServiceRequestWire; signature: string }>;
let line: (answer: () => Promise<ServeResponse>) => Promise<ServeResponse>;
/** How far the routers' clocks run ahead, in ms: past the time a seller is left out for. */
let skew: number;

const served = async (): Promise<Completion> => ({ content: 'synthetic answer', promptTokens: 7, completionTokens: 5 });
const refusedWith = (status?: number) => async (): Promise<Completion> => { throw new UpstreamError('the backend refused', status); };
const chat = (maxTokens: number, model = MODEL) => ({ model, messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: maxTokens });
const call = (maxTokens: number, over: { g?: Gateway; by?: { key: AccessKey }; model?: string } = {}) =>
  (over.g ?? gateway).chatCompletion(over.by ?? caller, chat(maxTokens, over.model));
const codeOf = (a: GatewayAnswer) => { const b = a.body as any; return b.sellerCode ?? b.error?.code ?? a.status; };
const nonces = () => sent.map((s) => s.request.nonce);
const held = (g: Gateway = gateway, e = epoch, index = 0) => g.heldValue(subscriptionIdOf(NODE.address, e), index);
const reserved = () => deps.keys.reservedOf(caller.key.keyId);
const spentOf = async (key = caller.key) => BigInt((await deps.keys.list()).find((k) => k.keyId === key.keyId)!.spent);

/** A call its backend refuses, then the backend answers again, and its seller is no longer left out. */
async function refused(maxTokens: number, status: number | undefined = 400, over: Parameters<typeof call>[1] = {}): Promise<void> {
  backend.next = refusedWith(status);
  expect(codeOf(await call(maxTokens, over))).toBe(status === 400 ? 'BadRequest' : 'UpstreamError');
  backend.next = served;
  skew += 11 * 60_000;
}

async function fund(e: number, value = 10n ** 6n, models = [MODEL, OTHER]): Promise<void> {
  await buyer.fund({ epoch: e, source: { kind: 'wallet' }, services: models.map((m) => ({ serviceId: serviceIdOf(m), serviceClass: 1, value, maxPricePerUnit: 100n })) });
}

const routerOf = () => new Router({ chain, offers: async () => offers, quote: async (_peer, services) => seller.quote({ services }), clock: () => Date.now() + skew });

/** A gateway over `folder`, its keys and calls read from disk. */
async function gatewayOver(folder = 'buyer'): Promise<Gateway> {
  deps = { ...deps, keys: new AccessKeys(join(dir, folder)), router: routerOf() };
  const g = new Gateway(deps);
  await g.load();
  return g;
}

async function setUp(value?: bigint, keyBudget = 10n ** 30n): Promise<void> {
  await mock.ensureProfile();
  buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  ({ epoch } = await chain.getEpochTimes());
  await fund(epoch, value);
  restartSeller = async () => {
    seller = new Seller({
      chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
      services: [MODEL, OTHER].map((m) => ({
        model: m, serviceId: serviceIdOf(m), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const,
        connector: { kind: 'openai' as const, complete: async () => { backend.calls++; return backend.next(); } },
      })),
    });
    await seller.load();
    await seller.tick();
  };
  await restartSeller();
  signOffers = async () => {
    const domain = (await chain.getMarketplaceContracts()).requestDomain;
    offers = await Promise.all([MODEL, OTHER].map((m) => signServiceOffer(chain, NODE.address, domain, {
      seller: seller.gate.identityId, serviceId: serviceIdOf(m), serviceClass: 1, unit: 'token', model: m, provenance: 'upstream-claimed',
      capacity: null, peerId: 'seller-peer', pricePerUnit: PRICE, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
    })));
  };
  await signOffers();
  deps = {
    chain, buyerWallet: NODE.address, store: buyer.store, router: routerOf(), keys: new AccessKeys(join(dir, 'buyer')),
    send: async (_peer, payload) => {
      const message = decodeMessage(payload) as { request: ServiceRequestWire; signature: string };
      sent.push({ request: message.request, signature: message.signature });
      return encodeMessage(await line(async () => await seller.serve(message, 'buyer-peer') as ServeResponse));
    },
  };
  gateway = new Gateway(deps);
  await gateway.load();
  caller = { key: (await deps.keys.make({ label: 'test', budget: keyBudget, services: null, rps: 1_000, expiresAt: null }, 0)).key };
}

/** Run `during` with the chain's time 31 seconds on, past the seller's margin for receipts just completed. */
async function later(during: () => Promise<void>): Promise<void> {
  const real = chain.getEpochTimes.bind(chain);
  const spy = vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => { const t = await real(); return { ...t, now: t.now + 31 }; });
  await during();
  spy.mockRestore();
}

/** The seller lands what it holds, and the gateway's job looks. */
async function land(): Promise<void> {
  await later(async () => {
    seller.lander.landNow();
    expect(await seller.lander.tick()).toMatchObject({ sent: [expect.anything()] });
  });
  await gateway.tick();
}

/** Land a receipt of the seller's own making for the `i`th request sent: `units` of it, whatever it answered. */
async function landOwn(i: number, units: bigint): Promise<unknown> {
  const { request: wire, signature } = sent[i]!;
  const request = requestFromWire(wire);
  const receipt: QueryInferenceReceipt = {
    requestDigest: ethers.ZeroHash, resultCommitment: ethers.id('any'), units, valueWei: units * request.pricePerUnit, completedAt: request.issuedAt,
  };
  return chain.submitReceiptBatch([{ subscriptionId: request.subscriptionId, budgetIndex: 0, minCounted: 0n, items: [receiptItemOf(request, receipt, signature)] }]);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-refused-calls-'));
  mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  backend = { next: served, calls: 0 };
  sent = [];
  line = (answer) => answer();
  skew = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('the call after a refused one', () => {
  it('is served under its nonce, holds nothing more, and frees the whole amount once it landed', async () => {
    await setUp();
    await refused(500);
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0']);
    // Its seller could still land a receipt for the refused one: the larger cap stays held, less what the key was charged.
    expect(gateway.budgetExposure(subscriptionIdOf(NODE.address, epoch), 0)).toEqual({ held: mostOf(500), reserved: mostOf(500) - COST });
    expect([reserved(), await spentOf()]).toEqual([mostOf(500) - COST, COST]);
    expect((await gateway.activity()).calls.map((c) => [c.outcome, c.state]).sort()).toEqual([['answered', 'held'], ['seller_refused', 'held']]);

    await land();
    expect([held(), reserved(), await spentOf()]).toEqual([0n, 0n, COST]);
    expect(await chain.budgetUsed(subscriptionIdOf(NODE.address, epoch), 0)).toBe(COST);
    expect((await gateway.activity()).calls.map((c) => [c.outcome, c.state]).sort()).toEqual([['answered', 'landed'], ['seller_refused', 'refused']]);
    expect((await gateway.reconciliation()).rows).toMatchObject([{ held: { count: 0 }, landed: { count: 1, matched: 1, value: String(COST) } }]);
    // The next call takes a new nonce.
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '1']);
  });

  it('counts only what its cap is more than the refused one, for the budget and for its key', async () => {
    // The ceiling is 95% of the budget. Room for the largest of the three, not for two of them; the key's budget too.
    await setUp(mostOf(500) * 100n / 95n + 10n, mostOf(500));
    await refused(300);
    await refused(400);
    expect([held(), reserved()]).toEqual([mostOf(400), mostOf(400)]);
    expect((await call(500)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '0']);
    // Answered, it counts at its receipt; the largest refused cap stays.
    expect([held(), reserved(), await spentOf()]).toEqual([mostOf(400), mostOf(400) - COST, COST]);
    // One past the ceiling is refused, and says what is left.
    expect(codeOf(await call(500))).toBe('soft_ceiling');
    await land();
    expect([held(), reserved()]).toEqual([0n, 0n]);
  });

  it('is a request of its own, though the same call is made again in the same second', async () => {
    await setUp();
    const times = await chain.getEpochTimes();
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue(times);
    deps.clock = () => 0;
    gateway = new Gateway(deps);
    await refused(20);
    await refused(20);
    expect((await call(20)).status).toBe(200);
    // The seller ran the backend each time instead of repeating its first refusal, and each call has its own record.
    expect(backend.calls).toBe(3);
    expect(nonces()).toEqual(['0', '0', '0']);
    expect(new Set(gateway.keys.ledger.callsOf(epoch).map((r) => r.callId)).size).toBe(3);
    expect(sent.map((s) => times.now + 600 - s.request.expiry)).toEqual([0, 1, 2]);
  });

  it('takes the nonce that holds the most', async () => {
    await setUp();
    // Two refused at once on two nonces: the first ended by a lost answer in between.
    const { ledger } = deps.keys;
    await refused(100);
    const [first] = ledger.callsOf(epoch) as OpenReceipt[];
    const domain = (await chain.getMarketplaceContracts()).requestDomain;
    const of = { ...first!, serviceClass: SERVICE_CLASS_INFERENCE, domain };
    line = async () => { throw new Error('timed out'); };
    expect(codeOf(await call(30))).toBe('seller_unreachable');
    line = (answer) => answer();
    skew += 11 * 60_000;
    await refused(200);
    await refused(50);
    expect(nonces()).toEqual(['0', '0', '1', '1']);
    const [a, , b, c] = ledger.callsOf(epoch);
    expect(nonceToTake([a!, b!, c!], of)).toMatchObject({ nonce: 1n, most: mostOf(200) });
    expect(nonceToTake([b!, c!, a!], of)).toMatchObject({ nonce: 1n, most: mostOf(200) });
    expect(nonceToTake([a!], of)).toMatchObject({ nonce: 0n, most: mostOf(100) });
    // A call service's calls take none over: its seller may refuse a repeat of a call it served.
    expect(nonceToTake([a!], { ...of, serviceClass: SERVICE_CLASS_QUERY })).toBeUndefined();
  });

  it('is served by a seller that restarted, and by a node that restarted', async () => {
    await setUp();
    await refused(500);
    await restartSeller();
    gateway = await gatewayOver();
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    await refused(300, 503);
    gateway = await gatewayOver();
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '0']);
    const before = [held(), reserved(), await spentOf()];
    expect(before).toEqual([mostOf(500), mostOf(500) - COST, COST]);
    gateway = await gatewayOver();
    expect([held(), reserved(), await spentOf()]).toEqual(before);
    await land();
    expect([held(), reserved(), await spentOf()]).toEqual([0n, 0n, COST]);
  });
});

describe('a nonce ends', () => {
  /** The nonce the next call is signed under, now and on a node that restarted. */
  async function expectNext(nonce: string): Promise<void> {
    const before = [held(), reserved()];
    skew += 11 * 60_000;
    gateway = await gatewayOver();
    await gateway.tick();
    expect([held(), reserved()]).toEqual(before);
    expect((await call(20)).status).toBe(200);
    expect(nonces().at(-1)).toBe(nonce);
  }

  it('with the first call served under it', async () => {
    await setUp();
    await refused(500);
    expect((await call(20)).status).toBe(200);
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '1']);
    expect(held()).toBe(mostOf(500) + COST);
    await expectNext('2');
  });

  it('with a lost answer, whether or not the call was served', async () => {
    await setUp();
    await refused(500);
    line = async (answer) => { await answer(); throw new Error('the answer was lost'); };
    expect(codeOf(await call(300))).toBe('seller_unreachable');
    line = (answer) => answer();
    expect(nonces()).toEqual(['0', '0']);
    // The larger of the two, once: the refused one's.
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    skew += 11 * 60_000;
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '1']);
    expect(held()).toBe(mostOf(500) + COST);
    // The seller lands both: all is free.
    await land();
    expect([held(), reserved()]).toEqual([0n, mostOf(500)]);
    await expectNext('2');
    // In the list the unanswered call is the one that landed, though the refused one could have cost more.
    const states = (calls: CallView[]) => calls.map((c) => [c.outcome, c.state]).sort();
    expect(states((await gateway.activity()).calls)).toEqual([
      ['answered', 'held'], ['answered', 'landed'], ['seller_refused', 'refused'], ['unanswered', 'landed'],
    ]);
  });

  it('with a call still on its way when the node stopped', async () => {
    await setUp();
    await refused(500);
    let reached!: () => void;
    const onItsWay = new Promise<void>((resolve) => { reached = resolve; });
    let answered!: () => void;
    line = (answer) => new Promise((resolve) => { reached(); answered = () => resolve(answer()); });
    const first = call(100);
    await onItsWay;
    line = (answer) => answer();
    gateway = await gatewayOver();
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '1']);
    answered();
    await first;
  });

  it('with a receipt that fails a check', async () => {
    await setUp();
    await refused(500);
    line = async (answer) => { const a = await answer(); return a.ok ? { ...a, receiptSignature: '0x00' } : a; };
    expect(await call(100)).toMatchObject({ status: 502, body: { error: { code: 'bad_receipt' } } });
    line = (answer) => answer();
    // Its seller is out for the epoch: a router that does not know it, as after a restart, takes it again.
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    await expectNext('1');
  });

  it('with a call another node of the same buyer had served under it', async () => {
    await setUp();
    await refused(500);
    // A second node over a copy of the files signs under the same nonce, and is served first.
    await cp(join(dir, 'buyer'), join(dir, 'second'), { recursive: true });
    const first = deps;
    const second = await gatewayOver('second');
    expect((await call(20, { g: second })).status).toBe(200);
    deps = first;
    expect(codeOf(await call(100))).toBe('NonceUsed');
    expect(nonces()).toEqual(['0', '0', '0']);
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    // Nonce 1 is new to both.
    await expectNext('1');
  });

  /** For each refusal a seller knows, whether the next call may be signed under the refused one's nonce. */
  const TAKEN_OVER: Record<ServeErrorCode, boolean> = {
    BadRequest: true,
    UpstreamError: true,
    UnitsTooFew: true,
    BudgetExhausted: true,
    NotServing: false,
    EpochEnding: false,
    UnknownService: false,
    WrongPrice: false,
    SubscriptionNotFound: false,
    NotCurrentEpoch: false,
    ServiceNotFunded: false,
    PriceOverCap: false,
    BadSignature: false,
    NotYetValid: false,
    Expired: false,
    GrantEnded: false,
    NonceUsed: false,
    Unavailable: false,
    ResultTooLarge: false,
  };

  it('has a decision for every refusal a seller knows', () => {
    expect(Object.keys(TAKEN_OVER).sort()).toEqual(Object.keys(SERVE_ERRORS).sort());
  });

  it.each(Object.entries(TAKEN_OVER))('after %s: taken over %s', async (code, taken) => {
    await setUp();
    line = async () => ({ ok: false, code: code as ServeErrorCode, retry: false });
    expect(codeOf(await call(100))).toBe(code);
    line = (answer) => answer();
    skew += 11 * 60_000;
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', taken ? '0' : '1']);
    expect(held()).toBe(taken ? mostOf(100) : mostOf(100) + COST);
  });
});

describe('calls too long for their model', () => {
  it('never shut their seller out, however many and through a restart, hold one amount, and leave the count of the others', async () => {
    await setUp();
    const tooLong = async () => {
      backend.next = async () => { throw new UpstreamError('too long', 400, true); };
      expect(await call(500)).toMatchObject({ status: 413, body: { error: { code: 'request_too_large' }, sellerCode: 'BadRequest' } });
      backend.next = served;
    };
    for (let i = 0; i < MAX_UNSETTLED_PER_SELLER - 1; i++) await tooLong();
    // Its other refusals count, between them and after them.
    await refused(100);
    gateway = await gatewayOver();
    for (let i = 0; i < MAX_UNSETTLED_PER_SELLER; i++) await tooLong();
    gateway = await gatewayOver();
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500)]);
    const problems = (await gateway.activity()).calls.map((c) => [c.outcome, c.problem]);
    expect(problems.filter(([, p]) => p === 'TooLong')).toHaveLength(2 * MAX_UNSETTLED_PER_SELLER - 1);
    expect(problems.every(([outcome]) => outcome === 'seller_refused')).toBe(true);
    // A shorter call is served under the same nonce, and frees it all once it landed.
    expect((await call(20)).status).toBe(200);
    expect([...new Set(nonces())]).toEqual(['0']);
    await land();
    expect([held(), reserved(), await spentOf()]).toEqual([0n, 0n, COST]);
    // One refusal of another kind so far: at the eighth the seller is out, also on a node that restarted.
    for (let i = 1; i < MAX_UNSETTLED_PER_SELLER; i++) await refused(100);
    expect(codeOf(await call(20))).toBe('no_seller');
    gateway = await gatewayOver();
    expect(codeOf(await call(20))).toBe('no_seller');
  });
});

describe('a refused call stays apart from', () => {
  it('the calls of another key', async () => {
    await setUp();
    await refused(500);
    const other = { key: (await deps.keys.make({ label: 'other', budget: 10n ** 30n, services: null, rps: 1_000, expiresAt: null }, 0)).key };
    expect((await call(20, { by: other })).status).toBe(200);
    expect(nonces()).toEqual(['0', '1']);
    expect(held()).toBe(mostOf(500) + COST);
    expect([reserved(), deps.keys.reservedOf(other.key.keyId)]).toEqual([mostOf(500), 0n]);
    // The first key's next call takes it over.
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '1', '0']);
  });

  it('the calls on another budget', async () => {
    await setUp();
    await refused(500);
    expect((await call(20, { model: OTHER })).status).toBe(200);
    expect(nonces()).toEqual(['0', '1']);
    expect([held(), held(gateway, epoch, 1)]).toEqual([mostOf(500), COST]);
  });

  it('the calls of the next epoch, and is given back once its own ended without it', async () => {
    await setUp();
    await refused(500);
    mock.__advanceEpoch();
    await fund(epoch + 1);
    await seller.tick();
    expect((await call(20)).status).toBe(200);
    expect(sent[0]!.request.subscriptionId).not.toBe(sent[1]!.request.subscriptionId);
    expect([held(), held(gateway, epoch + 1)]).toEqual([mostOf(500), COST]);
    expect(reserved()).toBe(mostOf(500));
    await gateway.tick();
    expect(reserved()).toBe(0n);
    mock.__advanceEpoch();
    await gateway.tick();
    expect([held(), await spentOf()]).toEqual([0n, COST]);
  });

  it('the calls signed for a settlement that replaced the one it was signed for', async () => {
    await setUp();
    await refused(500);
    // The mock contract derives its request domain from the chain id.
    vi.spyOn(mock, 'getEvmChainId').mockResolvedValue((await mock.getEvmChainId()) + 1n);
    await seller.tick();
    await signOffers();
    // The refused one could have landed there, the next one here: both are held.
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '1']);
    expect([held(), reserved()]).toEqual([mostOf(500) + COST, mostOf(500)]);
    // One refused under the new settlement is taken over.
    await refused(100);
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '1', '2', '2']);
    expect(held()).toBe(mostOf(500) + COST + mostOf(100));
  });

  it('the calls of another settlement, also when the first one comes back: every nonce has calls of one settlement alone', async () => {
    await setUp();
    const chainId = await mock.getEvmChainId();
    const domains: Array<Awaited<ReturnType<typeof chain.getMarketplaceContracts>>['requestDomain']> = [];
    for (const [round, id] of [chainId, chainId + 1n, chainId, chainId + 1n].entries()) {
      vi.spyOn(mock, 'getEvmChainId').mockResolvedValue(id);
      await seller.tick();
      await signOffers();
      if (round < 2) domains.push((await chain.getMarketplaceContracts()).requestDomain);
      await refused(100 + round);
      gateway = await gatewayOver();
      await refused(200 + round);
    }
    expect(nonces()).toEqual(['0', '0', '1', '1', '0', '0', '1', '1']);
    const settlements = new Map<string, Set<number>>();
    for (const r of gateway.keys.ledger.callsOf(epoch)) {
      const at = domains.findIndex((d) => hashServiceRequest(d, requestFromWire(r.request)) === r.callId);
      settlements.set(r.request.nonce, (settlements.get(r.request.nonce) ?? new Set()).add(at));
    }
    expect([...settlements].map(([nonce, at]) => [nonce, ...at])).toEqual([['0', 0], ['1', 1]]);
    expect(held()).toBe(mostOf(202) + mostOf(203));
  });

  it('nothing its nonce is read for more than once: one call of a nonce tells its settlement, however many it has', async () => {
    await setUp();
    await refused(100);
    const [first] = gateway.keys.ledger.callsOf(epoch) as [OpenReceipt];
    let hashed = 0;
    const many = Array.from({ length: 2_000 }, (_, n) => ({
      ...first, callId: n === 0 ? first.callId : `c${n}`,
      // Only a request that is hashed is read for its expiry.
      request: Object.defineProperty({ ...first.request }, 'expiry', { get: () => { hashed++; return first.request.expiry; }, enumerable: false }),
    }));
    const next = { ...first, serviceClass: SERVICE_CLASS_INFERENCE, domain: (await chain.getMarketplaceContracts()).requestDomain };
    expect(nonceToTake(many, next)).toMatchObject({ nonce: 0n, most: mostOf(100) });
    expect(hashed).toBeGreaterThan(0);
    expect(hashed).toBeLessThan(5);
  });
});

describe('a seller that lands a receipt for the call it refused', () => {
  it('is paid at most the larger cap, once, whichever receipt it lands first', async () => {
    await setUp();
    await refused(500);
    expect((await call(20)).status).toBe(200);
    const id = subscriptionIdOf(NODE.address, epoch);
    // The refused call's receipt, at all its cap: no more than was held.
    await landOwn(0, 542n);
    expect(await chain.budgetUsed(id, 0)).toBe(mostOf(500));
    // The served call's receipt no longer lands.
    await expect(landOwn(1, 12n)).rejects.toThrow();
    expect(await chain.budgetUsed(id, 0)).toBe(mostOf(500));
    await gateway.tick();
    expect([held(), reserved()]).toEqual([0n, 0n]);
    // The reconciliation shows a landed group that is none of the node's receipts.
    expect((await gateway.reconciliation()).rows).toMatchObject([{ landed: { count: 1, matched: 0, value: String(mostOf(500)) } }]);
  });

  it('is paid for the served one alone when that landed first', async () => {
    await setUp();
    await refused(500);
    expect((await call(20)).status).toBe(200);
    await land();
    await expect(landOwn(0, 542n)).rejects.toThrow();
    expect(await chain.budgetUsed(subscriptionIdOf(NODE.address, epoch), 0)).toBe(COST);
  });
});

describe('what stays held', () => {
  it('while the chain cannot say whether the nonce is used', async () => {
    await setUp();
    await refused(500);
    expect((await call(20)).status).toBe(200);
    const unreadable = vi.spyOn(chain, 'nonceWord').mockRejectedValue(new Error('no answer'));
    await later(async () => {
      seller.lander.landNow();
      await seller.lander.tick().catch(() => undefined);
    });
    await expect(gateway.tick()).rejects.toThrow('no answer');
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500) - COST]);
    mock.__advanceEpoch();
    await expect(gateway.tick()).rejects.toThrow('no answer');
    expect([held(), reserved()]).toEqual([mostOf(500), mostOf(500) - COST]);
    unreadable.mockRestore();
  });

  it("charges a key once for a nonce that landed without a receipt, and nothing beyond its served call's", async () => {
    await setUp();
    // Nonce 0: refused, then no answer, both up to more than they cost. Nonce 1: refused, then served.
    await refused(500);
    line = async (answer) => { await answer(); throw new Error('the answer was lost'); };
    await call(300);
    line = (answer) => answer();
    skew += 11 * 60_000;
    await refused(400);
    expect((await call(20)).status).toBe(200);
    expect(nonces()).toEqual(['0', '0', '1', '1']);
    await land();
    expect([held(), reserved(), await spentOf()]).toEqual([0n, mostOf(500), COST]);
    mock.__advanceEpoch();
    await gateway.tick();
    mock.__advanceEpoch();
    await gateway.tick();
    expect([held(), reserved(), await spentOf()]).toEqual([0n, 0n, COST + mostOf(500)]);
    const records = (await readFile(join(dir, 'buyer', BUYER_LEDGER_FILE), 'utf8')).trim().split('\n').map((l) => JSON.parse(l).type);
    expect(records.sort()).toEqual(['final', 'key']);
    gateway = await gatewayOver();
    expect([reserved(), await spentOf()]).toEqual([0n, COST + mostOf(500)]);
  });

  it("gives a key back what a refused call held beyond the served one's receipt once their epoch ended", async () => {
    await setUp();
    await refused(500);
    expect((await call(20)).status).toBe(200);
    await later(async () => {
      seller.lander.landNow();
      await seller.lander.tick();
    });
    // Landed, and seen only in the next epoch.
    mock.__advanceEpoch();
    expect(reserved()).toBe(mostOf(500) - COST);
    await gateway.tick();
    expect([reserved(), await spentOf()]).toEqual([0n, COST]);
  });
});
