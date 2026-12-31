// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's call services against MockChainAdapter, with the real seller
 * in the same process: what the subscription funds of them, a call paid for
 * from a query-class budget, its inputs checked before anything is signed, its
 * receipt checked against the definition, inputs and output, and budgets of
 * the two classes kept apart, and a call's receipt landed and matched.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  QUERY_INFERENCE_RECEIPT_TYPES,
  SERVICE_CLASS_INFERENCE,
  SERVICE_CLASS_QUERY,
  marketplaceChainOf,
  type MarketplaceChainAdapter,
} from '@origintrail-official/dkg-chain';
import {
  AccessKeys,
  Buyer,
  BuyerStore,
  DEFAULT_STOP_SERVING_SECONDS,
  Gateway,
  Router,
  Seller,
  callCommitmentOf,
  callInputsOf,
  callServiceIdOf,
  callServicesView,
  decodeMessage,
  definitionDigestOf,
  encodeMessage,
  receiptFromWire,
  receiptToWire,
  runCall,
  serviceIdOf,
  signCallServiceOffer,
  signServiceOffer,
  type AccessKey,
  type CallServiceOffer,
  type Connector,
  type GatewayAnswer,
  type QuoteResponse,
  type SellerResponse,
} from '../src/index.js';
import { FakeCallBackend, INPUTS, OUTPUT, definitionOf, refused } from './fixtures/call-services.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const STRANGER = new ethers.Wallet(`0x${'44'.repeat(32)}`);
const MODEL = 'urn:test:model:call-services';
const MODEL_SERVICE = serviceIdOf(MODEL);
const DEFINITION = definitionOf();
const CALL = callServiceIdOf(DEFINITION);
const UNOFFERED = callServiceIdOf(definitionOf({ name: 'Not offered' }));
const PRICE = 50n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let backend: FakeCallBackend;
let seller: Seller;
let gateway: Gateway;
let caller: { key: AccessKey };
let callOffers: CallServiceOffer[];
let sends: number;
let tamper: ((answer: SellerResponse) => unknown | Promise<unknown>) | undefined;

const model: Connector = { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 7, completionTokens: 5 }) };
const body = (a: GatewayAnswer) => a.body as any;

/** The seller of the model and the call service, over its folder: as it starts, and as it starts again. */
const sellerOf = () => new Seller({
  chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: DEFAULT_STOP_SERVING_SECONDS, tickSeconds: 300,
  services: [{ model: MODEL, serviceId: MODEL_SERVICE, pricePerUnit: 10n, capacity: null, provenance: 'upstream-claimed', connector: model }],
  calls: [{ serviceId: CALL, pricePerUnit: PRICE, capacity: 2, timeoutMs: 30_000, maxRows: 100, maxResultBytes: 65_536, backend }],
});

/** A buyer node funding the call service (of `callClass`), a model, and a call service nobody offers; a seller of the first two. */
async function setUp(options: { callClass?: number; services?: string[] | null; turns?: { calls: number; waitingPerKey: number } } = {}): Promise<void> {
  await mock.ensureProfile();
  const buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const { epoch } = await chain.getEpochTimes();
  await buyer.fund({
    epoch, source: { kind: 'wallet' },
    services: [
      { serviceId: CALL, serviceClass: options.callClass ?? SERVICE_CLASS_QUERY, value: 10n ** 6n, maxPricePerUnit: 100n },
      { serviceId: MODEL_SERVICE, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n ** 6n, maxPricePerUnit: 100n },
      { serviceId: UNOFFERED, serviceClass: SERVICE_CLASS_QUERY, value: 10n ** 6n, maxPricePerUnit: 100n },
    ],
  });
  seller = sellerOf();
  await seller.load();
  await seller.tick();
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  const terms = { seller: seller.gate.identityId, capacity: 2, peerId: 'seller-peer', priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1 };
  const modelOffer = await signServiceOffer(chain, NODE.address, domain, {
    ...terms, serviceId: MODEL_SERVICE, serviceClass: 1, unit: 'token', model: MODEL, provenance: 'upstream-claimed', pricePerUnit: 10n,
  });
  const callOffer = {
    ...terms, serviceId: CALL, serviceClass: SERVICE_CLASS_QUERY, unit: 'call' as const, kind: 'catalog-query' as const, contextGraphId: DEFINITION.contextGraphId,
    target: DEFINITION.queryIri, definitionDigest: definitionDigestOf(DEFINITION), definition: DEFINITION, maxRows: 100, maxResultBytes: 65_536, timeoutMs: 30_000,
    pricePerUnit: PRICE,
  };
  callOffers = [
    await signCallServiceOffer(chain, NODE.address, domain, callOffer),
    // An offer a wallet of no seller signed, newer than the seller's own: the router keeps the seller's.
    { ...await signCallServiceOffer({ signTypedDataAs: async (_s, d, t, v) => STRANGER.signTypedData(d, t, v) }, STRANGER.address, domain, { ...callOffer, signedAt: 9, pricePerUnit: 1n }) },
  ];
  // And a newer one with a field that cannot be hashed, a lone surrogate: it has no signer, so it is not kept either.
  callOffers.push({ ...callOffers[0]!, peerId: '\ud800', signedAt: 10 });
  const router = new Router({
    chain, offers: async () => [modelOffer], callOffers: async () => callOffers,
    quote: async (_peer, services) => seller.quote({ services }) as Promise<QuoteResponse>,
  });
  const keys = new AccessKeys(join(dir, 'buyer'));
  gateway = new Gateway({
    chain, buyerWallet: NODE.address, store: buyer.store, router, keys,
    send: async (_peer, payload) => {
      sends++;
      const answer = await seller.serve(decodeMessage(payload), 'buyer-peer');
      return encodeMessage(tamper ? await tamper(answer) : answer);
    },
    modelOf: async () => MODEL,
    ...(options.turns ? { turns: options.turns } : {}),
  });
  await gateway.load();
  caller = { key: (await keys.make({ label: 'test-agent', budget: 10n ** 30n, services: options.services ?? null, rps: 1_000, expiresAt: null }, 0)).key };
}

const run = (raw: unknown) => runCall(gateway, caller, raw);

/**
 * The seller's answer with another output, and a receipt that commits to it, or to `commitment` for one that cannot
 * be hashed, signed as the seller signs its own.
 */
async function withOutput(answer: SellerResponse, output: unknown, commitment?: string): Promise<unknown> {
  if (!answer.ok) return answer;
  const resultCommitment = commitment ?? callCommitmentOf(DEFINITION, callInputsOf(DEFINITION, INPUTS), output);
  const receipt = { ...receiptFromWire(answer.receipt), resultCommitment };
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  const receiptSignature = await chain.signTypedDataAs(NODE.address, domain, QUERY_INFERENCE_RECEIPT_TYPES, { ...receipt });
  return { ...answer, result: { kind: 'call', output }, receipt: receiptToWire(receipt), receiptSignature };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-call-services-'));
  mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  backend = new FakeCallBackend();
  sends = 0;
  tamper = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('the call services listed', () => {
  const offered = (funded: boolean) => ({
    id: DEFINITION.queryIri, object: 'call_service', service_id: CALL, kind: 'catalog-query', name: DEFINITION.name, description: DEFINITION.description,
    contextGraphId: DEFINITION.contextGraphId, parameters: DEFINITION.parameters, sellers: 1, priceMin: '50', priceMinTrac: expect.any(String),
    priceMax: '50', priceMaxTrac: expect.any(String), funded,
  });

  it('are those offered and those funded, as their offers say, apart from the models', async () => {
    await setUp();
    const listed = body(await callServicesView(gateway));
    expect(listed.object).toBe('list');
    expect(listed.data).toEqual([offered(true), { service_id: UNOFFERED, sellers: 0, funded: true }].sort((a, b) => a.service_id.localeCompare(b.service_id)));
    expect(body(await gateway.models()).data.map((m: { service_id: string }) => m.service_id)).toEqual([MODEL_SERVICE]);
  });

  it('are those offered, none funded, without a subscription', async () => {
    await setUp();
    vi.spyOn(chain, 'subscriptionExists').mockResolvedValue(false);
    expect(body(await callServicesView(gateway)).data).toEqual([offered(false)]);
  });

  it('gives the price range of its sellers, cheapest first, and a description only when its definition has one', async () => {
    const bare = { ...DEFINITION, description: undefined };
    const offer = (seller: bigint, pricePerUnit: bigint) => ({ seller, serviceId: CALL, pricePerUnit, definition: bare });
    const stub = {
      chain: {
        getEpochTimes: async () => ({ epoch: 5 }),
        subscriptionExists: async () => true,
        getBudgets: async () => [{ serviceId: CALL, serviceClass: SERVICE_CLASS_QUERY, value: 1n, maxPricePerUnit: 100n }],
      },
      buyerWallet: NODE.address,
      router: { callOffersOf: async () => [offer(1n, 70n), offer(2n, 40n), offer(3n, 40n), offer(4n, 90n)] },
    } as unknown as Gateway;
    const [listed] = body(await callServicesView(stub)).data;
    expect(listed).toMatchObject({ sellers: 4, priceMin: '40', priceMax: '90', funded: true });
    expect('description' in listed).toBe(false);
  });
});

describe('a call through the gateway', () => {
  it('is paid one unit at the seller\'s price and answers the output, named by its service id or the IRI it sells', async () => {
    await setUp();
    const answer = await run({ service: CALL, inputs: INPUTS });
    expect(answer.status).toBe(200);
    expect(body(answer)).toMatchObject({
      object: 'call', service: DEFINITION.queryIri, kind: 'catalog-query', output: OUTPUT,
      marketplace: { serviceId: CALL, units: 1, value: '50', seller: Number(seller.gate.identityId) },
    });
    expect(backend.runs[0]!.inputs).toEqual(INPUTS);
    const byIri = await run({ service: DEFINITION.queryIri, inputs: { ...INPUTS, limit: 2 } });
    expect(byIri.status).toBe(200);
    expect(backend.runs[1]!.inputs).toEqual({ ...INPUTS, limit: 2 });
    const { calls } = await gateway.activity();
    expect(calls.map((c) => [c.serviceId, c.units, c.state])).toEqual([[CALL, 1, 'held'], [CALL, 1, 'held']]);
  });

  it('refuses a call it cannot make before anything is signed or sent', async () => {
    await setUp();
    expect(body(await run({ inputs: INPUTS })).error.code).toBe('bad_request');
    expect(body(await run(null)).error.code).toBe('bad_request');
    const unknown = await run({ service: UNOFFERED, inputs: INPUTS });
    expect([unknown.status, body(unknown).error.code]).toEqual([404, 'unknown_service']);
    const bad = await run({ service: CALL, inputs: { line: 'not an iri' } });
    expect([bad.status, body(bad).error.code]).toEqual([400, 'bad_inputs']);
    expect(body(await run({ service: CALL, inputs: 'line' })).error.message).toMatch(/object of values/);
    expect(sends).toBe(0);
  });

  it('keeps a key to its services, reading nothing for one it may not call', async () => {
    await setUp({ services: [MODEL_SERVICE] });
    const read = vi.spyOn(chain, 'getEpochTimes');
    const answer = await run({ service: CALL, inputs: INPUTS });
    expect([answer.status, body(answer).error.code]).toEqual([401, 'service_not_allowed']);
    expect(read).not.toHaveBeenCalled();
  });

  it('takes its place in the gateway before it reads the chain or the offers, so a call past what it takes reads nothing', async () => {
    await setUp({ turns: { calls: 1, waitingPerKey: 4 } });
    const times = chain.getEpochTimes.bind(chain);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => {
      await held;
      return times();
    });
    const offersRead = vi.spyOn(gateway.router, 'callOffersOf');
    const first = run({ service: CALL, inputs: INPUTS });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const second = await run({ service: CALL, inputs: INPUTS });
    expect([second.status, body(second).error.code]).toEqual([503, 'gateway_busy']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(offersRead).not.toHaveBeenCalled();
    release();
    expect((await first).status).toBe(200);
  });

  it('keeps budgets of the two classes apart: chat spends no call service\'s, a call no model\'s', async () => {
    await setUp();
    const chat = await gateway.chatCompletion(caller, { model: CALL, messages: [{ role: 'user', content: 'q' }], max_tokens: 5 });
    expect([chat.status, body(chat).error.code]).toEqual([400, 'wrong_service_class']);
    expect(body(chat).error.message).toMatch(/calls\/run/);
    expect(sends).toBe(0);
  });

  it("refuses a call to a call service funded as a model's budget", async () => {
    await setUp({ callClass: SERVICE_CLASS_INFERENCE });
    const answer = await run({ service: CALL, inputs: INPUTS });
    expect([answer.status, body(answer).error.code]).toEqual([400, 'wrong_service_class']);
    expect(body(answer).error.message).toMatch(/chat\/completions/);
    // Offered, but funded as a model's budget: not funded as a call service.
    const listed = body(await callServicesView(gateway)).data;
    expect(listed.map((s: { service_id: string; funded: boolean }) => [s.service_id, s.funded]).sort())
      .toEqual([[CALL, false], [UNOFFERED, true]].sort());
  });

  it("passes on the seller's refusal, and refuses a receipt that commits to another output", async () => {
    await setUp();
    backend.next = refused('ResultTooLarge', 'too many rows');
    const tooLarge = await run({ service: CALL, inputs: INPUTS });
    expect([tooLarge.status, body(tooLarge).sellerCode]).toEqual([502, 'ResultTooLarge']);
    // Only a model has a context: a seller that says a call to a call service is too long for one is not taken at its word.
    tamper = () => ({ ok: false, code: 'BadRequest', retry: false, tooLong: true });
    const tooLong = await run({ service: CALL, inputs: { ...INPUTS, limit: 4 } });
    expect([tooLong.status, body(tooLong).sellerCode]).toEqual([502, 'BadRequest']);
    backend.next = OUTPUT;
    tamper = (a) => (a.ok ? { ...a, result: { kind: 'call', output: { bindings: [] } } } : a);
    const other = await run({ service: CALL, inputs: { ...INPUTS, limit: 3 } });
    expect([other.status, body(other).problem]).toEqual([502, 'result_mismatch']);
  });

  it('refuses an output that is not of its kind, though its receipt commits to it and the seller signed it', async () => {
    await setUp();
    // Another output of its kind, committed to and signed so: taken, as is any receipt that holds together.
    tamper = (a) => withOutput(a, { bindings: [] });
    const other = await run({ service: CALL, inputs: INPUTS });
    expect([other.status, body(other).output]).toEqual([200, { bindings: [] }]);
    tamper = (a) => withOutput(a, { rows: [] });
    const answer = await run({ service: CALL, inputs: INPUTS });
    expect([answer.status, body(answer).problem]).toEqual([502, 'result_mismatch']);
  });

  it.each([
    ['beside its rows, over every limit', { bindings: [], extra: 'x'.repeat(1_500_000) }, undefined],
    ['beside its rows, that cannot be hashed', { bindings: [], note: '\ud800' }, ethers.id('a commitment')],
  ])('refuses an output with a field %s, as a receipt that fails, though the seller signed it', async (_, output, commitment) => {
    await setUp();
    tamper = (a) => withOutput(a, output, commitment);
    const answer = await run({ service: CALL, inputs: INPUTS });
    expect([answer.status, body(answer).problem]).toEqual([502, 'result_mismatch']);
    expect(JSON.stringify(body(answer))).not.toContain('xxxx');
  });
});

describe("a call's payment", () => {
  it('lands once, from the ledger a restarted seller reads back, at its price, and the buyer matches it to the receipt it holds', async () => {
    await setUp();
    expect((await run({ service: CALL, inputs: INPUTS })).status).toBe(200);
    const [row] = (await gateway.reconciliation()).rows.filter((r) => r.serviceId === CALL);
    expect(row).toMatchObject({ held: { count: 1, value: '50' }, landed: { count: 0 } });
    const { subscriptionId, budgetIndex } = row!;
    const identity = Number(seller.gate.identityId);
    const before = await chain.budgetLeft(subscriptionId, budgetIndex);
    // The seller keeps the call as a call service's: the digest of its inputs and its output's size, no output or usage.
    const [kept] = (await readFile(join(dir, 'seller', 'seller-ledger.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(kept.call).toMatchObject({ kind: 'catalog-query', outputBytes: expect.any(Number) });
    expect(kept).not.toHaveProperty('result');
    expect(kept).not.toHaveProperty('usage');

    // It starts again: the call is read back from its ledger, with nothing of it in memory.
    await seller.stop();
    seller = sellerOf();
    await seller.load();
    // The chain's time 31 seconds on, past the seller's margin for receipts just completed.
    const times = chain.getEpochTimes.bind(chain);
    vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => ({ ...await times(), now: (await times()).now + 31 }));
    seller.lander.landNow();
    expect(await seller.lander.tick()).toMatchObject({ sent: [{ items: 1, value: PRICE, counted: PRICE }], refused: 0 });
    expect(await chain.budgetLeft(subscriptionId, budgetIndex)).toBe(before - PRICE);
    // Once: the next tick finds nothing to send, and the budget stays.
    seller.lander.landNow();
    expect(await seller.lander.tick()).toEqual({ stopped: 'nothing-ready' });
    expect(await chain.budgetLeft(subscriptionId, budgetIndex)).toBe(before - PRICE);

    // The buyer, at its tick, matches what landed to the receipt it holds.
    await gateway.tick();
    expect((await gateway.reconciliation()).rows.filter((r) => r.serviceId === CALL)).toEqual([expect.objectContaining({
      subscriptionId, budgetIndex, seller: identity,
      held: expect.objectContaining({ count: 0 }),
      landed: expect.objectContaining({ count: 1, matched: 1, value: '50', counted: '50' }),
    })]);
    expect((await gateway.activity()).calls.map((c) => [c.serviceId, c.units, c.value, c.state])).toEqual([[CALL, 1, '50', 'landed']]);
    await seller.stop();
  });
});
