// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's call services against MockChainAdapter's marketplace, with a
 * backend the test steers: their quotes and offers as their definitions can
 * be sold or not, a call's checks, its run in its turn, its one-unit receipt
 * committing to the definition, inputs and output, the refusals, and a
 * repeat, from memory or, once that is gone, run once more.
 */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  SERVICE_CLASS_INFERENCE,
  SERVICE_CLASS_QUERY,
  hashServiceRequest,
  marketplaceChainOf,
  signServiceRequest,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import {
  CallServices,
  Lander,
  ANSWERS_KEPT_BYTES,
  MARKETPLACE_NS,
  MAX_CALL_TIMEOUT_MS,
  Seller,
  SellerLedger,
  callCommitmentOf,
  callServiceIdOf,
  callServiceOfferSignerOf,
  callServiceOffersFromBindings,
  inputsDigestOf,
  receiptFromWire,
  receiptSignerOf,
  requestToWire,
  sellerStatusView,
  sellerActivityView,
  setNextPriceView,
  type OfferAssets,
  type OfferQuad,
  type SellerCallService,
  type SellerResponse,
} from '../src/index.js';
import { FakeCallBackend, INPUTS, OUTPUT, definitionOf, refused } from './fixtures/call-services.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const SESSION_TWO = new ethers.Wallet(`0x${'34'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const BUYER_TWO = ethers.getAddress(`0x${'b2'.repeat(20)}`);
const DEFINITION = definitionOf();
const CALL = callServiceIdOf(DEFINITION);
const PRICE = 50n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let backend: FakeCallBackend;
let published: Array<{ name: string; quads: OfferQuad[] }>;
let kaIds: Map<string, bigint>;
let logs: string[];

const offers: OfferAssets = {
  contextGraphId: 'test-marketplace',
  publish: async (name, quads) => {
    published.push({ name, quads });
    let kaId = kaIds.get(name);
    if (kaId === undefined) {
      kaIds.set(name, kaId = BigInt(kaIds.size + 1));
      const { epoch } = await chain.getEpochTimes();
      mock.__registerKC({ kaId, contextGraphId: 1n, merkleRootHex: ethers.ZeroHash, chunks: [], startEpoch: BigInt(epoch), endEpoch: BigInt(epoch + 12) });
    }
    return { kaId };
  },
  recover: async () => undefined,
};

const callService = (over: Partial<SellerCallService> = {}): SellerCallService =>
  ({ serviceId: CALL, pricePerUnit: PRICE, capacity: 2, timeoutMs: 30_000, maxRows: 100, maxResultBytes: 65_536, backend, ...over });

function sellerWith(over: { call?: Partial<SellerCallService>; offers?: boolean; tickSeconds?: number } = {}): Seller {
  return new Seller({
    chain, dir, services: [], calls: [callService(over.call)], signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180,
    tickSeconds: over.tickSeconds ?? 300,
    ...(over.offers ? { offers } : {}), log: (m) => logs.push(m),
  });
}

/** The sellers a test started, stopped before its folder goes: a tick leaves an offer job's publish writing there. */
const started: Seller[] = [];

async function ready(over: Parameters<typeof sellerWith>[0] = {}): Promise<Seller> {
  const seller = sellerWith(over);
  started.push(seller);
  await seller.load();
  await seller.tick();
  return seller;
}

async function fund(buyer = BUYER, session = SESSION, cap = 100n, serviceClass = SERVICE_CLASS_QUERY): Promise<string> {
  const { epoch } = await chain.getEpochTimes();
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: buyer });
  const budgets = [{ serviceId: CALL, serviceClass, value: 10n ** 6n, maxPricePerUnit: cap }];
  return (await chain.fundFromWallet({ epoch, sessionKey: session.address, planDigest: ethers.ZeroHash, budgets }, { from: buyer })).subscriptionId;
}

async function requestFor(subscriptionId: string, over: Partial<ServiceRequest> = {}): Promise<ServiceRequest> {
  const { now } = await chain.getEpochTimes();
  const s = (await chain.getSubscription(subscriptionId))!;
  return {
    subscriptionId, serviceId: CALL, seller: await chain.getIdentityId(), nonce: 0n, pricePerUnit: PRICE, maxUnits: 1n, maxValueWei: PRICE,
    issuedAt: Math.max(now, s.startsAt), expiry: now + 600, ...over,
  };
}

function wire(request: ServiceRequest, key: ethers.Wallet = SESSION, body: unknown = { inputs: INPUTS }) {
  return { request: requestToWire(request), signature: signServiceRequest(key.privateKey, domain, request), body };
}

const codeOf = (r: SellerResponse) => (r.ok ? 'ok' : r.code);

/** The call services over `services`, made as seller.ts makes them, as often as asked, over one ledger in the test's folder. */
async function callServicesOver(...services: SellerCallService[]) {
  const ledger = new SellerLedger(dir);
  await ledger.load();
  const failed: string[] = [];
  const make = async () => {
    const calls = new CallServices({
      chain, ledger, signer: SELLER.address, services, log: (m) => logs.push(m),
      failedOnce: (digest, refusal) => {
        failed.push(digest);
        return refusal;
      },
    });
    await calls.refresh();
    return calls;
  };
  return { ledger, failed, make };
}

/** Hold this thread for `ms`, as an embedded store's query holds it: no timer runs meanwhile. */
function holdThread(ms: number): number {
  const until = performance.now() + ms;
  let spins = 0;
  while (performance.now() < until) spins++;
  return spins;
}

/** What a call that passed the seller's checks brings to its run, taken `ago` ms before now. */
const at = (requestDigest: string, { inTime = true, ago = 0 } = {}) =>
  ({ requestDigest, signature: '0x01', buyer: BUYER, budgetIndex: 0, epoch: 1, from: 'p', startedAt: Date.now() - ago, inTime: () => inTime });
const offerOf = (quads: OfferQuad[]) => {
  const row: Record<string, string> = { offer: quads[0]!.subject };
  for (const q of quads) if (q.predicate.startsWith(MARKETPLACE_NS)) row[q.predicate.slice(MARKETPLACE_NS.length)] = q.object;
  return callServiceOffersFromBindings([row])[0]!;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-call-'));
  mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  backend = new FakeCallBackend();
  published = [];
  kaIds = new Map();
  logs = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(started.splice(0).map((seller) => seller.stop()));
  await rm(dir, { recursive: true, force: true });
});

describe('a call service\'s quotes and offers', () => {
  it('quotes and offers a call service whose definition can be sold, signed, in its own records', async () => {
    const seller = await ready({ offers: true });
    await seller.callOffers!.run();
    const { epoch } = await chain.getEpochTimes();
    expect(await seller.quote({ services: [CALL] })).toEqual({
      seller: String(seller.gate.identityId), epoch, offers: [{ serviceId: CALL, pricePerUnit: '50', available: true, capacity: 2, parallelCalls: 1 }],
    });
    expect(published.map((p) => p.name)).toEqual([`offer-${CALL}`]);
    const offer = offerOf(published[0]!.quads);
    expect(offer).toMatchObject({
      serviceId: CALL, unit: 'call', kind: 'catalog-query', target: DEFINITION.queryIri, definition: DEFINITION, maxRows: 100, maxResultBytes: 65_536,
      timeoutMs: 30_000, capacity: 2, pricePerUnit: PRICE, priceEpoch: epoch, peerId: 'seller-peer', withdrawn: false,
    });
    expect(callServiceOfferSignerOf(domain, offer)).toBe(SELLER.address);
    expect(JSON.parse(await readFile(join(dir, 'seller-call-offers-by-graph.json'), 'utf8'))['test-marketplace'][CALL].kaId).toBe('1');
    await expect(readFile(join(dir, 'seller-offers-by-graph.json'), 'utf8')).rejects.toThrow(/ENOENT/);
    expect(seller.listingOf(CALL, epoch)).toMatchObject({ listed: true, kaId: '1' });
    expect(seller.listingOf(`0x${'99'.repeat(32)}`, epoch)).toMatchObject({ listed: false });
    expect(seller.sells(CALL)).toBe(true);
    expect(seller.sells(`0x${'99'.repeat(32)}`)).toBe(false);
    // Nothing changed: nothing is published again; asked now, it runs at once.
    seller.pokeOffers();
    await seller.callOffers!.run();
    expect(published).toHaveLength(1);
    await seller.stop();
  });

  it('withdraws the offer of one that can no longer be sold, serves it no more, and offers it again once it can', async () => {
    const seller = await ready({ offers: true });
    await seller.callOffers!.run();
    backend.definition = null;
    await seller.tick();
    await seller.callOffers!.run();
    expect(offerOf(published.at(-1)!.quads).withdrawn).toBe(true);
    expect((await seller.quote({ services: [CALL] })).offers).toEqual([]);
    expect(codeOf(await seller.serve(wire(await requestFor(await fund())), 'buyer-peer'))).toBe('UnknownService');
    expect(logs.some((l) => l.includes('can no longer be sold'))).toBe(true);
    backend.definition = DEFINITION;
    await seller.tick();
    expect(logs.some((l) => l.includes('can be sold again'))).toBe(true);
    expect((await seller.quote({ services: [CALL] })).offers).toHaveLength(1);
  });

  it('keeps the last definition when a read fails, and sells none that is another service\'s', async () => {
    const seller = await ready();
    backend.definition = new Error('the store is busy');
    await seller.tick();
    expect((await seller.quote({ services: [CALL] })).offers).toHaveLength(1);
    expect(logs.some((l) => l.includes('was not read; the last stays: the store is busy'))).toBe(true);
    backend.definition = definitionOf({ name: 'Another query' });
    await seller.tick();
    expect((await seller.quote({ services: [CALL] })).offers).toEqual([]);
    expect(logs.some((l) => l.includes("another service's"))).toBe(true);
  });

  it('lands without waiting for a slow definition read, and keeps the last past the time a call may run', async () => {
    const seller = await ready({ call: { timeoutMs: 200 } });
    const order: string[] = [];
    vi.spyOn(Lander.prototype, 'tick').mockImplementation(async () => {
      order.push('landed');
      return undefined as never;
    });
    const describe = backend.describe.bind(backend);
    backend.describe = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push('read');
      return describe();
    };
    await seller.tick();
    expect(order).toEqual(['landed', 'read']);
    // A read that never answers is given up on once a call would be: the definition pinned stays, and is sold.
    backend.describe = () => new Promise(() => undefined);
    await seller.tick();
    expect(logs.some((l) => l.includes('was not read; the last stays: not read in 200 ms'))).toBe(true);
    expect((await seller.quote({ services: [CALL] })).offers).toHaveLength(1);
  });

  it('reads a slow definition once however often its reads time out, stops it past its time, and keeps selling the last', async () => {
    const seller = await ready({ call: { timeoutMs: 100 } });
    const signals: AbortSignal[] = [];
    backend.describe = (signal?: AbortSignal) => {
      signals.push(signal!);
      // A read that never settles, whatever stops it.
      return new Promise(() => undefined);
    };
    await seller.tick();
    await seller.tick();
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(logs.filter((l) => l.includes('was not read; the last stays: not read in 100 ms'))).toHaveLength(2);
    expect((await seller.quote({ services: [CALL] })).offers).toHaveLength(1);
  });

  it('keeps its offer when the seller stops a read that then answers that nothing can be sold', async () => {
    const seller = await ready({ offers: true, call: { timeoutMs: 20_000 }, tickSeconds: 1 });
    await seller.callOffers!.run();
    let read: AbortSignal | undefined;
    backend.describe = (signal?: AbortSignal) => {
      read = signal;
      // As the daemon's backend may: its stopped chain reads come back unknown, so nothing can be sold.
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(null)));
    };
    seller.start();
    await vi.waitFor(() => expect(read).toBeDefined(), { timeout: 5_000 });
    await seller.stop();
    expect(read!.aborted).toBe(true);
    expect(logs.some((l) => l.includes('can no longer be sold'))).toBe(false);
    expect(offerOf(published.at(-1)!.quads).withdrawn).toBe(false);
  });

  it('stops a definition read still in its time as the seller stops, without waiting that time out', async () => {
    const seller = await ready({ call: { timeoutMs: 20_000 }, tickSeconds: 1 });
    let read: AbortSignal | undefined;
    backend.describe = (signal?: AbortSignal) => {
      read = signal;
      return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped'))));
    };
    seller.start();
    await vi.waitFor(() => expect(read).toBeDefined(), { timeout: 5_000 });
    const before = Date.now();
    await seller.stop();
    expect(read!.aborted).toBe(true);
    expect(Date.now() - before).toBeLessThan(5_000);
  });

  it('lands at every tick of its job while a slow definition read goes on, starts no other, and stops once it ends', async () => {
    const seller = await ready({ offers: true, tickSeconds: 1, call: { timeoutMs: 20_000 } });
    const landed = vi.spyOn(Lander.prototype, 'tick');
    const poked = vi.spyOn(seller.callOffers!, 'poke');
    let reads = 0;
    let answer!: () => void;
    backend.describe = () => {
      reads++;
      return reads > 1 ? Promise.resolve(DEFINITION) : new Promise((resolve) => { answer = () => resolve(DEFINITION); });
    };
    seller.start();
    // The first tick's read does not answer: the ticks after it land all the same, and start no read of their own.
    await vi.waitFor(() => expect(landed.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
    expect(reads).toBe(1);
    expect(poked).not.toHaveBeenCalled();
    // Stopping waits for it, and for the call offers' publish once it answers.
    let stopped = false;
    const stopping = seller.stop().then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    answer();
    await stopping;
    expect(poked).toHaveBeenCalledTimes(1);
  });
});

describe('a call served', () => {
  it('runs the pinned query with the inputs, and signs one unit at the price, committing to definition, inputs and output', async () => {
    const seller = await ready();
    // The catalog says another query since it was read: until it is read again, the query pinned is the one run.
    backend.definition = definitionOf({ sparql: 'SELECT ?device WHERE { ?device <urn:example:line> {{line}} . } LIMIT {{limit}}' });
    const request = await requestFor(await fund());
    const answer = await seller.serve(wire(request), 'buyer-peer');
    if (!answer.ok || !('kind' in answer.result)) throw new Error(`not served: ${JSON.stringify(answer)}`);
    expect(answer.result).toEqual({ kind: 'call', output: OUTPUT });
    const receipt = receiptFromWire(answer.receipt);
    expect(receipt).toMatchObject({ units: 1n, valueWei: PRICE, resultCommitment: callCommitmentOf(DEFINITION, INPUTS, OUTPUT) });
    expect(receiptSignerOf(domain, receipt, answer.receiptSignature)).toBe(SELLER.address);
    expect(backend.runs).toHaveLength(1);
    expect(backend.runs[0]).toMatchObject({ inputs: INPUTS, limits: { timeoutMs: 30_000, maxRows: 100, maxResultBytes: 65_536 } });
    expect(backend.runs[0]!.definition).toEqual(DEFINITION);
    const served = seller.ledger.served(receipt.requestDigest)!;
    expect(served.call).toEqual({ kind: 'catalog-query', inputsDigest: inputsDigestOf(INPUTS), outputBytes: JSON.stringify(OUTPUT).length });
    expect(served.result).toBeUndefined();
    // A repeat is answered from memory, only to its peer, only under its own signature.
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(answer);
    expect(backend.runs).toHaveLength(1);
    expect(codeOf(await seller.serve(wire(request), 'another-peer'))).toBe('NonceUsed');
    expect(codeOf(await seller.serve(wire(request, SESSION_TWO), 'buyer-peer'))).toBe('BadSignature');
  });

  it('refuses inputs the query does not take, and a body that is not one, before it reads the chain', async () => {
    const seller = await ready();
    const request = await requestFor(await fund());
    const read = vi.spyOn(chain, 'getSubscription');
    const bad = await seller.serve(wire(request, SESSION, { inputs: { line: 'not an iri' } }), 'buyer-peer');
    expect(bad).toMatchObject({ ok: false, code: 'BadRequest', message: expect.stringMatching(/safe absolute IRI/) });
    expect(codeOf(await seller.serve(wire(request, SESSION, 'inputs'), 'buyer-peer'))).toBe('BadRequest');
    expect(read).not.toHaveBeenCalled();
    expect(backend.runs).toHaveLength(0);
  });

  it.each([
    ['WrongPrice', { pricePerUnit: 49n }, 100n],
    ['UnitsTooFew', { maxValueWei: PRICE - 1n }, 100n],
    ['UnitsTooFew', { maxUnits: 0n }, 100n],
    ['Expired', 'soon', 100n],
    ['PriceOverCap', {}, 40n],
  ] as const)('refuses %s', async (code, over, cap) => {
    const seller = await ready();
    const id = await fund(BUYER, SESSION, cap);
    const request = over === 'soon' ? await requestFor(id, { expiry: (await chain.getEpochTimes()).now + 20 }) : await requestFor(id, over);
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe(code);
    expect(backend.runs).toHaveLength(0);
  });

  it('refuses what its backend refuses as asked, an output over its limits, and a failure, and never runs a call again on a repeat', async () => {
    const seller = await ready();
    const id = await fund();
    const serve = async (nonce: bigint, next: unknown) => {
      backend.next = next;
      return seller.serve(wire(await requestFor(id, { nonce })), 'buyer-peer');
    };
    // The same request twice: one made again could be issued a second later, and be another call.
    const first = await requestFor(id, { nonce: 0n });
    backend.next = refused('BadRequest', 'no such line');
    expect(await seller.serve(wire(first), 'buyer-peer')).toMatchObject({ ok: false, code: 'BadRequest', message: 'no such line' });
    expect(await seller.serve(wire(first), 'buyer-peer')).toMatchObject({ code: 'BadRequest', message: 'no such line' });
    expect(backend.runs).toHaveLength(1);
    expect(codeOf(await serve(1n, { bindings: Array.from({ length: 101 }, () => ({ device: 'urn:example:device:001' })) }))).toBe('ResultTooLarge');
    expect(codeOf(await serve(2n, new Error('the store is down')))).toBe('UpstreamError');
    expect(logs.some((l) => l.includes('failed: the store is down'))).toBe(true);
    expect(codeOf(await serve(3n, refused('ResultTooLarge')))).toBe('ResultTooLarge');
    expect(codeOf(await serve(4n, { rows: [] }))).toBe('UpstreamError');
    // Nothing was signed for any of them: their nonces are still free.
    expect(seller.ledger.nonceUsed(id, '0')).toBe(false);
  });

  it("refuses a call paid from a model's budget, though that funds its service id, and runs nothing", async () => {
    const seller = await ready();
    const asModel = await requestFor(await fund(BUYER, SESSION, 100n, SERVICE_CLASS_INFERENCE));
    expect(await seller.serve(wire(asModel), 'buyer-peer'))
      .toMatchObject({ ok: false, code: 'ServiceNotFunded', message: expect.stringMatching(/query-class budget/) });
    expect(backend.runs).toHaveLength(0);
    // The same call from a query-class budget is served.
    expect(codeOf(await seller.serve(wire(await requestFor(await fund(BUYER_TWO, SESSION_TWO)), SESSION_TWO), 'buyer-two'))).toBe('ok');
    expect(backend.runs).toHaveLength(1);
  });

  it("keeps a call's place till its backend's own run ends, though the call past its time is refused at once", async () => {
    const service = callService({ capacity: 1, timeoutMs: 20 });
    const calls = await (await callServicesOver(service)).make();
    const request = await requestFor(await fund());
    let finish: (() => void) | undefined;
    const run = backend.run.bind(backend);
    vi.spyOn(backend, 'run').mockImplementationOnce(async (...args) => {
      // A run that does not stop when asked: it ends when the test says.
      await new Promise<void>((resolve) => { finish = resolve; });
      return run(...args);
    });
    expect(codeOf(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('held')), domain))).toBe('UpstreamError');
    // Its backend still runs, so the place is not free: a call that may wait 0.2 s for it is refused.
    const spare = MAX_CALL_TIMEOUT_MS + 10_000 - service.timeoutMs;
    expect(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('waits'), { ago: spare - 200 }), domain))
      .toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/as many calls/) });
    expect(backend.runs).toHaveLength(0);
    // Once it ends, the place is free again.
    finish!();
    expect(codeOf(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('next')), domain))).toBe('ok');
    expect(backend.runs).toHaveLength(2);
  });

  it('refuses an answer given past its time by a backend that held the thread, so the timer could not fire, and keeps no receipt', async () => {
    const service = callService({ timeoutMs: 20 });
    const { ledger, failed, make } = await callServicesOver(service);
    const calls = await make();
    vi.spyOn(backend, 'run').mockImplementation(async () => {
      holdThread(80);
      return OUTPUT;
    });
    const digest = ethers.id('held');
    expect(codeOf(await calls.serve(service, DEFINITION, await requestFor(await fund()), INPUTS, at(digest), domain))).toBe('UpstreamError');
    expect(ledger.served(digest)).toBeUndefined();
    expect(failed).toEqual([digest]);
    expect(logs.some((l) => l.includes('no answer in 20 ms'))).toBe(true);
  });

  it('stops a run past its time', async () => {
    const seller = await ready({ call: { timeoutMs: 50 } });
    backend.delayMs = 300;
    expect(codeOf(await seller.serve(wire(await requestFor(await fund())), 'buyer-peer'))).toBe('UpstreamError');
    expect(backend.runs[0]!.limits.signal.aborted).toBe(true);
    expect(logs.some((l) => l.includes('no answer in 50 ms'))).toBe(true);
  });

  it('runs as many calls at once as its capacity, and the rest in their turn', async () => {
    const seller = await ready({ call: { capacity: 1 } });
    const [one, two] = [await requestFor(await fund()), await requestFor(await fund(BUYER_TWO, SESSION_TWO))];
    const starts: number[] = [];
    const run = backend.run.bind(backend);
    backend.run = async (...args) => {
      starts.push(Date.now());
      return run(...args);
    };
    backend.delayMs = 150;
    const answers = await Promise.all([seller.serve(wire(one), 'buyer-peer'), seller.serve(wire(two, SESSION_TWO), 'buyer-two')]);
    expect(answers.map(codeOf)).toEqual(['ok', 'ok']);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(140);
  });

  it("runs as many of one subscription's calls at once as it quotes, which leaves a place for another's, and the rest in their turn", async () => {
    const seller = await ready({ call: { capacity: 4 } });
    expect((await seller.quote({ services: [CALL] })).offers).toMatchObject([{ capacity: 4, parallelCalls: 3 }]);
    const mine = await fund();
    const requests = await Promise.all([0n, 1n, 2n, 3n].map((nonce) => requestFor(mine, { nonce })));
    const another = await requestFor(await fund(BUYER_TWO, SESSION_TWO));
    const digests = [...requests, another].map((request) => hashServiceRequest(domain, request));
    /** The runs at the backend, by the request each is for, until the test ends them. */
    const running = new Map<string, () => void>();
    let held = true;
    const run = backend.run.bind(backend);
    vi.spyOn(backend, 'run').mockImplementation(async (...args) => {
      const { requestDigest } = args[3];
      if (held) await new Promise<void>((resolve) => { running.set(requestDigest, resolve); });
      running.delete(requestDigest);
      return run(...args);
    });
    const { places } = (seller as unknown as { serving: { places: { waiting: number } } }).serving;
    /** These calls run, of the four and the other one, and so many wait for a place of their subscription's. */
    const at = (calls: number[], waiting: number) => vi.waitFor(() =>
      expect([digests.flatMap((digest, i) => (running.has(digest) ? [i] : [])), places.waiting]).toEqual([calls, waiting]), { timeout: 10_000 });
    const answers = requests.map((request) => seller.serve(wire(request), 'buyer-peer'));
    try {
      await at([0, 1, 2], 1);
      // The fourth place is free all the same: another subscription's call takes it, and this one's goes on waiting.
      answers.push(seller.serve(wire(another, SESSION_TWO), 'buyer-two'));
      await at([0, 1, 2, 4], 1);
      running.get(digests[1]!)!();
      await at([0, 2, 3, 4], 0);
    } finally {
      held = false;
      for (const end of running.values()) end();
    }
    expect((await Promise.all(answers)).map(codeOf)).toEqual(Array(5).fill('ok'));
  });

  it('refuses a call whose checks left too little of its time for its run, though the service is free, and runs nothing', async () => {
    const seller = await ready({ call: { timeoutMs: 90_000 } });
    const request = await requestFor(await fund());
    // Its checks, or the calls before it on its subscription, take 40 s: 90 s more would end past the 110 s it has.
    const clock = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
    const read = chain.budgetLeft.bind(chain);
    vi.spyOn(chain, 'budgetLeft').mockImplementationOnce(async (...args) => {
      ahead += 40_000;
      return read(...args);
    });
    expect(await seller.serve(wire(request), 'buyer-peer')).toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/too little/) });
    expect(backend.runs).toHaveLength(0);
    // Nothing signed, kept or refused for good: sent again, in its time, the same call runs and is served.
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('ok');
    expect(backend.runs).toHaveLength(1);
  });
});

describe('a repeat once its answer is gone', () => {
  /** A call served, then the seller restarted: its ledger read back, its memory empty. */
  async function servedThenRestarted(): Promise<{ seller: Seller; request: ServiceRequest; first: SellerResponse }> {
    const before = await ready();
    const request = await requestFor(await fund());
    const first = await before.serve(wire(request), 'buyer-peer');
    expect(first.ok).toBe(true);
    return { seller: await ready(), request, first };
  }

  it('runs the call once more and answers when it commits to what the receipt does', async () => {
    const { seller, request, first } = await servedThenRestarted();
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs).toHaveLength(2);
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs).toHaveLength(2);
  });

  it('refuses a repeat with other inputs, and one whose call answers otherwise, its receipt standing', async () => {
    const { seller, request, first } = await servedThenRestarted();
    const digest = receiptFromWire((first as { receipt: unknown }).receipt).requestDigest;
    const other = await seller.serve(wire(request, SESSION, { inputs: { line: 'urn:example:line:B' } }), 'buyer-peer');
    expect(other).toMatchObject({ ok: false, code: 'BadRequest', message: expect.stringMatching(/not those of the call served/) });
    expect(codeOf(await seller.serve(wire(request, SESSION, { inputs: { line: 'nope' } }), 'buyer-peer'))).toBe('BadRequest');
    expect(backend.runs).toHaveLength(1);
    backend.next = { bindings: [] };
    expect(await seller.serve(wire(request), 'buyer-peer')).toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/could not be given again/) });
    // Its buyer may hold the first answer: the receipt is still to be sent to the chain.
    expect(seller.ledger.stateOf(digest)).toBe('served');
    expect(logs.some((l) => l.includes('its repeats are refused'))).toBe(true);
    // Refused once: a later repeat runs nothing, even with the data back as it was.
    backend.next = OUTPUT;
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('Unavailable');
    expect(backend.runs).toHaveLength(2);
    expect(seller.ledger.stateOf(digest)).toBe('served');
  });

  it('keeps the receipt of a call refused as asked when run again', async () => {
    const { seller, request, first } = await servedThenRestarted();
    const digest = receiptFromWire((first as { receipt: unknown }).receipt).requestDigest;
    backend.next = refused('BadRequest');
    expect(await seller.serve(wire(request), 'buyer-peer')).toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/could not be given again/) });
    expect(seller.ledger.stateOf(digest)).toBe('served');
  });

  it('runs nothing again for a call whose receipt the chain refused', async () => {
    const { seller, request, first } = await servedThenRestarted();
    await seller.ledger.recordRefused(receiptFromWire((first as { receipt: unknown }).receipt).requestDigest, 'OutsideTime');
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('Unavailable');
    expect(backend.runs).toHaveLength(1);
  });

  it('lets a run that failed be tried again', async () => {
    const { seller, request, first } = await servedThenRestarted();
    backend.next = new Error('the store is busy');
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('UpstreamError');
    backend.next = OUTPUT;
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
  });

  it('refuses a repeat of a service no longer sold', async () => {
    const { seller, request } = await servedThenRestarted();
    backend.definition = null;
    await seller.tick();
    expect(await seller.serve(wire(request), 'buyer-peer')).toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/no longer kept/) });
  });

  it("refuses a repeat past its request's expiry", async () => {
    const { seller, request } = await servedThenRestarted();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 3_600_000);
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('Expired');
    expect(backend.runs).toHaveLength(1);
  });

  it("runs nothing for a repeat before the seller has read the chain's time, as after a restart whose first read of it failed", async () => {
    const request = await requestFor(await fund());
    expect((await (await ready()).serve(wire(request), 'buyer-peer')).ok).toBe(true);
    // An hour on, past the request's expiry, the seller restarts: its gate is read, the chain's time is not.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
    const times = vi.spyOn(chain, 'getEpochTimes').mockRejectedValue(new Error('the chain did not answer'));
    const seller = sellerWith();
    started.push(seller);
    await seller.load();
    await expect(seller.tick()).rejects.toThrow('the chain did not answer');
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('NotServing');
    expect(backend.runs).toHaveLength(1);
    // Read at the next tick: the repeat is known to have expired, and still nothing runs.
    times.mockRestore();
    await seller.tick();
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('Expired');
    expect(backend.runs).toHaveLength(1);
  });

  it('keeps an answer found again no longer than its request lives', async () => {
    const { seller, request, first } = await servedThenRestarted();
    const at = Date.now();
    // Ten seconds before its request expires, 600 seconds after it was issued: run once more, and answered.
    vi.spyOn(Date, 'now').mockReturnValue(at + 590_000);
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs).toHaveLength(2);
    // Ten seconds after, well within the time an answer is kept: given no more, and nothing runs.
    vi.spyOn(Date, 'now').mockReturnValue(at + 610_000);
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('Expired');
    expect(backend.runs).toHaveLength(2);
  });

  it('gives nothing for a repeat whose request expires while it waits for its turn to run again', async () => {
    const before = await ready({ call: { capacity: 1 } });
    const { now } = await chain.getEpochTimes();
    const request = await requestFor(await fund(), { expiry: now + 60 });
    expect((await before.serve(wire(request), 'buyer-peer')).ok).toBe(true);
    const seller = await ready({ call: { capacity: 1 } });
    const other = await requestFor(await fund(BUYER_TWO, SESSION_TWO), { expiry: now + 7_200 });
    // As the call ahead of its repeat ends, the clock passes the first request's expiry, 60 s on, but not the end of
    // the repeat's wait for its turn, 80 s on.
    const clock = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
    const run = backend.run.bind(backend);
    vi.spyOn(backend, 'run').mockImplementation(async (...args) => {
      const output = await run(...args);
      ahead = 70_000;
      return output;
    });
    backend.delayMs = 400;
    const busy = seller.serve(wire(other, SESSION_TWO), 'buyer-two');
    await vi.waitFor(() => expect(backend.runs).toHaveLength(2), { timeout: 10_000 });
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('Expired');
    expect(backend.runs).toHaveLength(2);
    expect(codeOf(await busy)).toBe('ok');
  });

  it('waits for a run already going, rather than running the call twice', async () => {
    const { seller, request, first } = await servedThenRestarted();
    backend.delayMs = 100;
    const both = await Promise.all([seller.serve(wire(request), 'buyer-peer'), seller.serve(wire(request), 'buyer-peer')]);
    expect(both).toEqual([first, first]);
    expect(backend.runs).toHaveLength(2);
  });
});

describe("a call's answer kept, and its turn", () => {
  it('keeps an answer only a while, then runs the call once more, and lets go of the answers that are older', async () => {
    const seller = await ready();
    const id = await fund();
    const { now } = await chain.getEpochTimes();
    const [one, two] = [await requestFor(id, { nonce: 0n, expiry: now + 3_600 }), await requestFor(id, { nonce: 1n, expiry: now + 3_600 })];
    const first = await seller.serve(wire(one), 'buyer-peer');
    await seller.serve(wire(two), 'buyer-peer');
    expect(backend.runs).toHaveLength(2);
    const at = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(at + 700_000);
    expect(await seller.serve(wire(one), 'buyer-peer')).toEqual(first);
    expect(backend.runs).toHaveLength(3);
    // The second's answer is gone too, dropped as the first's was kept again: its repeat runs it once more.
    expect((await seller.serve(wire(two), 'buyer-peer')).ok).toBe(true);
    expect(backend.runs).toHaveLength(4);
  });

  it('waits for its turn only while its whole run still fits its time, then is refused, and runs nothing', async () => {
    const service = callService({ capacity: 1, timeoutMs: MAX_CALL_TIMEOUT_MS });
    const calls = await (await callServicesOver(service)).make();
    const request = await requestFor(await fund());
    backend.delayMs = 1_000;
    const first = calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('first')), domain);
    await vi.waitFor(() => expect(backend.runs).toHaveLength(1), { timeout: 10_000 });
    // 9.7 s of the 10 s it may wait are gone: it waits about 0.3 s for the call ahead, which takes a second.
    const waited = Date.now();
    expect(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('waits'), { ago: 9_700 }), domain))
      .toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/as many calls/) });
    expect(Date.now() - waited).toBeGreaterThanOrEqual(200);
    // All of them gone: refused at once.
    expect(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('too late'), { ago: 10_500 }), domain))
      .toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/too little/) });
    expect(codeOf(await first)).toBe('ok');
    expect(backend.runs).toHaveLength(1);
  });

  it('refuses a call that is no longer in time, or completes after its expiry, and one whose receipt cannot be signed', async () => {
    const service = callService();
    const { failed, make } = await callServicesOver(service);
    const calls = await make();
    const request = await requestFor(await fund());
    expect(codeOf(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('late'), { inTime: false }), domain))).toBe('Expired');
    expect(backend.runs).toHaveLength(0);
    const { now } = await chain.getEpochTimes();
    expect(codeOf(await calls.serve(service, DEFINITION, { ...request, issuedAt: now - 60, expiry: now - 10 }, INPUTS, at(ethers.id('after')), domain))).toBe('Expired');
    vi.spyOn(chain, 'signTypedDataAs').mockRejectedValueOnce(new Error('the key is locked'));
    expect(codeOf(await calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('unsigned')), domain))).toBe('Unavailable');
    expect(failed).toEqual([ethers.id('after'), ethers.id('unsigned')]);
    expect(logs.some((l) => l.includes('could not be served: the key is locked'))).toBe(true);
  });

  it("hands a place freed after a waiting call's time ran out by the clock on to the next, and runs nothing for the late one", async () => {
    const service = callService({ capacity: 1, timeoutMs: MAX_CALL_TIMEOUT_MS });
    const calls = await (await callServicesOver(service)).make();
    const request = await requestFor(await fund());
    let finish: (() => void) | undefined;
    const run = backend.run.bind(backend);
    vi.spyOn(backend, 'run').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return run(...args);
    });
    const first = calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('first')), domain);
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 });
    // It may wait 10 s for its place.
    const late = calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('late')), domain);
    // The thread is held past those 10 s, so its timer has not run when the call ahead frees its place.
    const clock = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => clock() + 20_000);
    const next = calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('next')), domain);
    finish!();
    expect(codeOf(await first)).toBe('ok');
    expect(await late).toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/as many calls/) });
    expect(codeOf(await next)).toBe('ok');
    expect(backend.runs).toHaveLength(2);
  });

  it('keeps answers within their bytes, letting the oldest go first, and runs a repeat of one let go once more to its receipt', async () => {
    expect(ANSWERS_KEPT_BYTES).toBe(64 * 1024 * 1024);
    // The bytes kept set small, so a few answers of 1 KiB cross them as 1 MiB answers cross the 64 MiB a seller keeps.
    const keptBytes = 16 * 1024;
    const service = callService({ capacity: 4 });
    const ledger = new SellerLedger(dir);
    await ledger.load();
    const calls = new CallServices({ chain, ledger, signer: SELLER.address, services: [service], failedOnce: (_digest, refused) => refused, answersKeptBytes: keptBytes });
    await calls.refresh();
    const request = await requestFor(await fund());
    // Answers all kept well within their time: one more than the bytes hold.
    backend.next = { bindings: [{ d: 'x'.repeat(1_000) }] };
    const bytes = JSON.stringify(backend.next).length;
    const count = Math.floor(keptBytes / bytes) + 1;
    const digests = Array.from({ length: count }, (_, i) => ethers.id(`call ${i}`));
    for (const digest of digests) expect(codeOf(await calls.serve(service, DEFINITION, request, INPUTS, at(digest), domain))).toBe('ok');
    expect(backend.runs).toHaveLength(count);
    const { now } = await chain.getEpochTimes();
    const repeat = (digest: string) => calls.repeat(ledger.served(digest)!, { inputs: INPUTS }, now, Date.now());
    // The newest is answered from memory; the oldest, let go, runs once more and is answered with its own receipt.
    const newest = ledger.served(digests.at(-1)!)!;
    expect(await repeat(digests.at(-1)!)).toMatchObject({ ok: true, receipt: newest.receipt, receiptSignature: newest.receiptSignature });
    expect(backend.runs).toHaveLength(count);
    const oldest = ledger.served(digests[0]!)!;
    expect(await repeat(digests[0]!)).toMatchObject({ ok: true, receipt: oldest.receipt, receiptSignature: oldest.receiptSignature });
    expect(backend.runs).toHaveLength(count + 1);
  });

  it('refuses a repeat whose call has no turn to run again in its time, counted from when the repeat came', async () => {
    const service = callService({ capacity: 1, timeoutMs: MAX_CALL_TIMEOUT_MS });
    const { ledger, make } = await callServicesOver(service);
    const request = await requestFor(await fund());
    expect(codeOf(await (await make()).serve(service, DEFINITION, request, INPUTS, at(ethers.id('served')), domain))).toBe('ok');
    const served = ledger.served(ethers.id('served'))!;
    // Restarted, so no answer is kept, and busy for a second.
    const calls = await make();
    backend.delayMs = 1_000;
    const busy = calls.serve(service, DEFINITION, request, INPUTS, at(ethers.id('busy')), domain);
    await vi.waitFor(() => expect(backend.runs).toHaveLength(2), { timeout: 10_000 });
    const { now } = await chain.getEpochTimes();
    expect(await calls.repeat(served, { inputs: INPUTS }, now, Date.now() - 9_700))
      .toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/as many calls/) });
    expect(await calls.repeat(served, { inputs: INPUTS }, now, Date.now() - 10_500))
      .toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/too little/) });
    expect(codeOf(await busy)).toBe('ok');
    expect(backend.runs).toHaveLength(2);
    // With the service free and its time ahead, it runs again and is answered.
    expect(codeOf(await calls.repeat(served, { inputs: INPUTS }, now, Date.now()))).toBe('ok');
    expect(backend.runs).toHaveLength(3);
  });
});

describe("a call service's ledger and Operate", () => {
  it('reads a call service\'s call back, and leaves out one that is not shaped as one', async () => {
    const seller = await ready();
    const answer = await seller.serve(wire(await requestFor(await fund())), 'buyer-peer');
    const digest = receiptFromWire((answer as { receipt: unknown }).receipt).requestDigest;
    const { epoch } = await chain.getEpochTimes();
    const activity = sellerActivityView(seller.ledger, epoch);
    expect(activity.calls).toMatchObject([{ callId: digest, buyer: BUYER, serviceId: CALL, units: 1, state: 'served' }]);
    const file = join(dir, 'seller-ledger.jsonl');
    const [line] = (await readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const broken = [
      { ...line, requestDigest: 'a', result: { content: 'text' } },
      { ...line, requestDigest: 'b', call: { ...line.call, inputsDigest: '0x12' } },
      { ...line, requestDigest: 'c', call: { ...line.call, kind: '' } },
      { ...line, requestDigest: 'd', usage: { promptTokens: 1, completionTokens: 1 } },
    ];
    await appendFile(file, `${broken.map((b) => JSON.stringify(b)).join('\n')}\n`);
    const ledger = new SellerLedger(dir, (m) => logs.push(m));
    await ledger.load();
    expect(ledger.served(digest)?.call).toEqual(line.call);
    expect(sellerActivityView(ledger, epoch)).toEqual(activity);
    for (const d of ['a', 'b', 'c', 'd']) expect(ledger.served(d)).toBeUndefined();
    expect(logs.some((l) => l.includes('4 entries'))).toBe(true);
  });

  it('lists a call service among the offerings, and sets its next price', async () => {
    const seller = await ready({ offers: true });
    await seller.callOffers!.run();
    const status = await sellerStatusView(seller);
    expect(status.offerings).toEqual([expect.objectContaining({ serviceId: CALL, connector: 'up', price: '50', listing: expect.objectContaining({ listed: true }) })]);
    const now = vi.spyOn(seller.callOffers!, 'publishNow');
    expect(await setNextPriceView(seller, CALL, 70n)).toMatchObject({ serviceId: CALL, price: '50', nextPrice: '70' });
    // Published now, whatever its offer's last run waits for.
    expect(now.mock.calls).toEqual([[CALL]]);
    await seller.callOffers!.run();
    expect(offerOf(published.at(-1)!.quads).nextPricePerUnit).toBe(70n);
    await expect(setNextPriceView(seller, `0x${'99'.repeat(32)}`, 70n)).rejects.toThrow(/ServiceNotFound/);
  });
});
