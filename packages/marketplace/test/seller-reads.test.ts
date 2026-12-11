// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's reads (seller-reads.ts) against MockChainAdapter's marketplace,
 * on a clock the tests set: what selling needs, with selling on and off, and
 * what an offer costs, from an offer like the one the node would publish or
 * from its published asset; each service with its backend, prices, demand,
 * offer and the other sellers' prices, call services beside the models with
 * their definitions and their backends' times; landing, with receipts by state, the
 * reverted batches the ledger now keeps, and the settings the seller runs
 * with; the node's wallets by role; and the estimate of the batches the gas
 * covers.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  SERVICE_CLASS_INFERENCE,
  SERVICE_CLASS_QUERY,
  marketplaceChainOf,
  signServiceRequest,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import {
  CALL_OFFERS,
  DEFAULT_BATCH_GAS,
  DEFAULT_LANDING,
  Seller,
  SellerLedger,
  TERM_EPOCHS,
  UpstreamError,
  batchesCovered,
  callOfferBytes,
  callServiceIdOf,
  connectorOf,
  landingPageView,
  offerBytes,
  readinessView,
  requestToWire,
  sellerServicesView,
  serviceIdOf,
  walletsView,
  type BatchRecord,
  type CallOffer,
  type CallServiceOffer,
  type CatalogQueryDefinition,
  type Completion,
  type Connector,
  type Gateway,
  type Offer,
  type OfferAssets,
  type SellerCallSetting,
  type ServiceOffer,
} from '../src/index.js';
import { FakeCallBackend, INPUTS, SOLD_GRAPH, definitionOf, operationOf } from './fixtures/call-services.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const OTHER_BUYER = ethers.getAddress(`0x${'b2'.repeat(20)}`);
const MODEL = 'urn:test:model:seller-reads';
const A = serviceIdOf(MODEL);
const PRICE = 10n;
const HOUR = 3_600;
const BODY = { messages: [{ role: 'user' as const, content: 'synthetic question' }], max_tokens: 50 };
const ETH_100 = 100n * 10n ** 18n;
const SAVED = definitionOf() as CatalogQueryDefinition;
const CALL = callServiceIdOf(SAVED);
const CALL_PRICE = 50n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let clock: number;
let next: Completion | Error;
let host: string | undefined;
let callBackend: FakeCallBackend;
/** The sellers a test started, stopped before its folder goes. */
const running: Seller[] = [];

const backend: Connector = {
  kind: 'openai',
  get host() { return host; },
  async complete() {
    if (next instanceof Error) throw next;
    return next;
  },
};

/** Offers' assets in memory, each registered on the mock chain as a new asset of 2 KiB. */
function memoryAssets(): OfferAssets {
  let kaId = 0n;
  return {
    contextGraphId: 'test-marketplace',
    async publish() {
      kaId += 1n;
      const { epoch } = await chain.getEpochTimes();
      mock.__registerKC({ kaId, contextGraphId: 1n, merkleRootHex: ethers.ZeroHash, chunks: [], byteSize: 2_048n, startEpoch: BigInt(epoch), endEpoch: BigInt(epoch + TERM_EPOCHS), tokenAmount: 1n });
      return { kaId };
    },
    async recover() {},
  };
}

/** A call service's settings at `CALL_PRICE`: `SAVED`'s, its backend `callBackend`, unless given. */
const callService = (over: Partial<SellerCallSetting> = {}): SellerCallSetting =>
  ({ serviceId: CALL, pricePerUnit: CALL_PRICE, capacity: 2, timeoutMs: 30_000, maxRows: 100, maxResultBytes: 65_536, backend: callBackend, ...over });

async function started(options: {
  offers?: OfferAssets; capacity?: number | null; backendTimeoutMs?: number; model?: string | null; calls?: SellerCallSetting[];
} = {}): Promise<Seller> {
  const model = options.model === undefined ? MODEL : options.model;
  const seller = new Seller({
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', wallets: [SELLER.address], stopServingSeconds: 240, tickSeconds: 300,
    landing: { ...DEFAULT_LANDING, landingIntervalMinutes: 60, nearLimitShare: 0.25 },
    services: model === null ? [] : [{
      model, serviceId: serviceIdOf(model), pricePerUnit: PRICE, capacity: options.capacity === undefined ? 4 : options.capacity, provenance: 'upstream-claimed', connector: backend,
      tools: true, ...(options.backendTimeoutMs ? { backendTimeoutMs: options.backendTimeoutMs } : {}),
    }],
    ...(options.calls ? { calls: options.calls } : {}),
    ...(options.offers ? { offers: options.offers } : {}),
  });
  running.push(seller);
  await seller.load();
  await seller.tick();
  return seller;
}

/** A subscription of this epoch for `buyer`, funding the model's service, or else the one given. */
async function subscribe(buyer: string, serviceId = A, serviceClass = SERVICE_CLASS_INFERENCE): Promise<string> {
  const { epoch } = await chain.getEpochTimes();
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: buyer });
  return (await chain.fundFromWallet({
    epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash,
    budgets: [{ serviceId, serviceClass, value: 10n ** 6n, maxPricePerUnit: 100n }],
  }, { from: buyer })).subscriptionId;
}

/** One call to the call service, its nonce `nonce`: `ok`, or the refusal's code. */
async function serveCall(seller: Seller, subscriptionId: string, nonce = 0): Promise<string> {
  const { now } = await chain.getEpochTimes();
  const request: ServiceRequest = {
    subscriptionId, serviceId: CALL, seller: seller.gate.identityId, nonce: BigInt(nonce), pricePerUnit: CALL_PRICE,
    maxUnits: 1n, maxValueWei: CALL_PRICE, issuedAt: now, expiry: now + 600,
  };
  const answer = await seller.serve({ request: requestToWire(request), signature: signServiceRequest(SESSION.privateKey, domain, request), body: { inputs: INPUTS } }, 'buyer-peer');
  return answer.ok ? 'ok' : answer.code;
}

async function serve(seller: Seller, subscriptionId: string, n: number, from = 0): Promise<string[]> {
  const { now } = await chain.getEpochTimes();
  const codes = [];
  for (let i = 0; i < n; i++) {
    const request: ServiceRequest = {
      subscriptionId, serviceId: A, seller: seller.gate.identityId, nonce: BigInt(from + i), pricePerUnit: PRICE,
      maxUnits: 1_000n, maxValueWei: 10_000n, issuedAt: now, expiry: now + 600,
    };
    const answer = await seller.serve({ request: requestToWire(request), signature: signServiceRequest(SESSION.privateKey, domain, request), body: BODY }, 'buyer-peer');
    codes.push(answer.ok ? 'ok' : answer.code);
  }
  return codes;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-reads-'));
  mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  const real = chain.getEpochTimes.bind(chain);
  vi.spyOn(chain, 'getEpochTimes').mockImplementation(async (): Promise<EpochTimes> => {
    const t = await real();
    return { ...t, now: t.startsAt + clock };
  });
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  next = { content: 'synthetic answer', promptTokens: 12, completionTokens: 8 };
  host = 'gpu-1.local:8080';
  callBackend = new FakeCallBackend();
  clock = HOUR;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(running.splice(0).map((seller) => seller.stop()));
  await rm(dir, { recursive: true, force: true });
});

describe('what selling needs', () => {
  it('reads the node as it stands with selling on: its gate, score, wallets, the batches their ETH covers and what an offer costs', async () => {
    const seller = await started();
    const cost = vi.spyOn(chain, 'getRequiredPublishTokenAmount').mockResolvedValue(400n);
    const graph = { id: 'test-marketplace', admitted: true };
    const readiness = await readinessView({ chain, role: 'core', wallets: [SELLER.address], seller, models: ['ignored while selling is on'], graph, peerId: 'seller-peer' });
    const { epoch, now } = await chain.getEpochTimes();
    expect(readiness).toEqual({
      epoch,
      role: 'core',
      identityId: Number(seller.gate.identityId),
      selling: true,
      stake: String(50_000n * 10n ** 18n),
      stakeTrac: '50000.0',
      minimumStake: String(50_000n * 10n ** 18n),
      minimumStakeTrac: '50000.0',
      shardingTable: true,
      graph,
      operational: {
        wallets: [{ address: SELLER.address, eth: String(ETH_100), ethEther: '100.0', trac: String(1_000_000n * 10n ** 18n), tracTrac: '1000000.0' }],
        // 100 ETH at the mock's base fee of 10^6 wei, each batch at the default gas.
        batches: Number(ETH_100 / (DEFAULT_BATCH_GAS * 10n ** 6n)),
      },
      offerCost: '400',
      offerCostTrac: ethers.formatEther(400n),
      services: 1,
      proved: true,
      stakingUrl: null,
    });
    // Priced as an offer of the service the node would publish now, for the offer's term.
    const like: ServiceOffer = {
      seller: seller.gate.identityId, serviceId: A, serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token', model: MODEL, provenance: 'upstream-claimed',
      capacity: null, peerId: 'seller-peer', pricePerUnit: (1n << 96n) - 1n, priceEpoch: epoch, nextPricePerUnit: (1n << 96n) - 1n,
      validUntilEpoch: epoch + TERM_EPOCHS, withdrawn: false, signedAt: now, signature: `0x${'f'.repeat(130)}`,
    };
    expect(cost).toHaveBeenCalledWith(offerBytes(like), TERM_EPOCHS);
  });

  it('prices an offer by its published asset, and the batches by the gas of those that landed', async () => {
    const seller = await started({ offers: memoryAssets() });
    await seller.offers!.run();
    const cost = vi.spyOn(chain, 'getRequiredPublishTokenAmount');
    const subscriptionId = await subscribe(BUYER);
    expect(await serve(seller, subscriptionId, 2)).toEqual(['ok', 'ok']);
    clock += 31;
    const landed = await seller.landNow();
    expect('sent' in landed && landed.sent.length).toBe(1);
    const gas = BigInt(seller.ledger.landedBatches(1)[0]!.gasUsed!);
    const readiness = await readinessView({ chain, role: 'core', wallets: [SELLER.address], seller, models: [], graph: null, peerId: 'seller-peer' });
    expect(cost).toHaveBeenCalledWith(2_048n, TERM_EPOCHS);
    expect(readiness).toMatchObject({ offerCost: '1', graph: null, operational: { batches: Number(ETH_100 / (gas * 10n ** 6n)) } });
  });

  it('answers with selling off: the services the settings list, a node without an identity, and a chain without a base fee', async () => {
    const bare = new MockChainAdapter('mock:31337', SELLER.address);
    const offChain = marketplaceChainOf(bare)!;
    bare.mockBaseFee = null;
    const cost = vi.spyOn(offChain, 'getRequiredPublishTokenAmount');
    const input = {
      chain: offChain, role: 'edge' as const, wallets: [SELLER.address, BUYER], models: [`${MODEL}:longer`, MODEL], graph: { id: 'test-marketplace', admitted: false }, peerId: 'edge-peer',
    };
    const readiness = await readinessView(input);
    expect(readiness).toMatchObject({
      role: 'edge', identityId: null, selling: false, stake: '0', shardingTable: false, services: 2, proved: false,
      graph: { id: 'test-marketplace', admitted: false },
      // Each wallet's 100 ETH, at the landing's base fee ceiling on a chain that says no base fee.
      operational: { wallets: [{ address: SELLER.address }, { address: BUYER }], batches: Number((2n * ETH_100) / (DEFAULT_BATCH_GAS * DEFAULT_LANDING.baseFeeCeiling)) },
    });
    // The longest model the settings list sizes the offer.
    const { epoch, now } = await offChain.getEpochTimes();
    const like: ServiceOffer = {
      seller: 0n, serviceId: serviceIdOf(`${MODEL}:longer`), serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token', model: `${MODEL}:longer`, provenance: 'upstream-claimed',
      capacity: null, peerId: 'edge-peer', pricePerUnit: (1n << 96n) - 1n, priceEpoch: epoch, nextPricePerUnit: (1n << 96n) - 1n,
      validUntilEpoch: epoch + TERM_EPOCHS, withdrawn: false, signedAt: now, signature: `0x${'f'.repeat(130)}`,
    };
    expect(cost).toHaveBeenCalledWith(offerBytes(like), TERM_EPOCHS);
    // A base fee of 0 is no price either.
    bare.mockBaseFee = 0n;
    expect((await readinessView(input)).operational.batches).toBe(readiness.operational.batches);
  });
});

describe('the services the node sells', () => {
  it("shows each service's backend, prices, demand and offer, and the backend's last answer", async () => {
    const seller = await started({ offers: memoryAssets(), capacity: null, backendTimeoutMs: 30_000 });
    const startedAt = Math.floor(Date.now() / 1_000);
    // The tick started a run of the offer job; this one follows it.
    await seller.offers!.run();
    let answer = await sellerServicesView(seller);
    const { epoch, now } = await chain.getEpochTimes();
    expect(answer).toEqual({
      epoch,
      services: [{
        serviceId: A, kind: 'model', name: 'seller-reads', target: MODEL, unit: 'token',
        listing: { listed: true, kaId: '1', validUntilEpoch: epoch + TERM_EPOCHS, withdrawn: false }, paused: false,
        backend: { state: 'up', host: 'gpu-1.local:8080', checkedAt: expect.any(Number), lastAnsweredAt: null },
        tools: true, provenance: 'upstream-claimed', capacity: null, timeoutMs: 30_000,
        price: '10', priceTrac: ethers.formatEther(10n), nextPrice: '10', nextPriceTrac: ethers.formatEther(10n), standing: true,
        others: null, demand: { calls: 0, buyers: 0 }, offer: { kaId: '1', validUntilEpoch: epoch + TERM_EPOCHS, signedAt: now },
      }],
    });
    expect(answer.services[0]!.backend.checkedAt).toBeLessThanOrEqual(startedAt);

    // Two buyers' calls, then one failing at the backend two seconds later by this host's clock; the next price set for
    // that epoch alone.
    const first = await subscribe(BUYER);
    const second = await subscribe(OTHER_BUYER);
    const answeredAt = Date.now();
    const hostClock = vi.spyOn(Date, 'now').mockReturnValue(answeredAt);
    expect(await serve(seller, first, 2)).toEqual(['ok', 'ok']);
    expect(await serve(seller, second, 1)).toEqual(['ok']);
    hostClock.mockReturnValue(answeredAt + 2_000);
    next = new UpstreamError('the backend answered 500', 500);
    expect(await serve(seller, second, 1, 1)).toEqual(['UpstreamError']);
    hostClock.mockRestore();
    await seller.setNextPrice(A, 25n, false);
    answer = await sellerServicesView(seller);
    const service = answer.services[0]!;
    expect(service).toMatchObject({ backend: { state: 'down' }, price: '10', nextPrice: '25', standing: false, demand: { calls: 3, buyers: 2 } });
    // The failed call moved when the backend was read, and left when it last answered as it was.
    expect(service.backend).toMatchObject({ checkedAt: Math.floor((answeredAt + 2_000) / 1_000), lastAnsweredAt: Math.floor(answeredAt / 1_000) });
  });

  it('shows a backend without an address, and no listing for a seller that publishes no offers', async () => {
    host = undefined;
    const seller = await started();
    expect((await sellerServicesView(seller)).services[0]).toMatchObject({ backend: { host: '' }, listing: null, offer: null, capacity: 4, timeoutMs: 60_000 });
    // A model whose URN ends in a colon is named by the whole URN.
    expect((await sellerServicesView(await started({ model: 'urn:test:' }))).services[0]).toMatchObject({ name: 'urn:test:', target: 'urn:test:' });
  });

  it("lists the other sellers' prices from the buyer's gateway, cheapest first, of sellers in the sharding table, and none when the offers cannot be read", async () => {
    const seller = await started();
    const self = seller.gate.identityId;
    const offer = (sellerId: bigint, serviceId: string, price: bigint) => ({ seller: sellerId, serviceId, pricePerUnit: price }) as Offer;
    const offersOf = vi.fn(async (): Promise<Offer[]> => [
      offer(91n, A, 30n), offer(self, A, PRICE), offer(92n, A, 20n), offer(93n, A, 5n), offer(94n, A, 40n), offer(92n, `0x${'99'.repeat(32)}`, 1n),
    ]);
    const isMember = vi.spyOn(chain, 'isShardingTableMember').mockImplementation(async (id) => id !== 93n);
    const gateway = { chain, router: { offersOf, callOffersOf: async (): Promise<CallOffer[]> => [] } } as unknown as Gateway;
    const { epoch } = await chain.getEpochTimes();
    expect((await sellerServicesView(seller, gateway)).services[0]!.others).toEqual([
      { seller: 92, price: '20', priceTrac: ethers.formatEther(20n) },
      { seller: 91, price: '30', priceTrac: ethers.formatEther(30n) },
      { seller: 94, price: '40', priceTrac: ethers.formatEther(40n) },
    ]);
    expect(offersOf).toHaveBeenCalledWith([epoch]);
    // Each seller's place in the table is read once.
    expect(isMember.mock.calls.filter(([id]) => id === 92n)).toHaveLength(1);

    offersOf.mockResolvedValueOnce([offer(91n, A, 30n), offer(91n, A, 30n)]);
    expect((await sellerServicesView(seller, gateway)).services[0]!.others).toEqual([
      { seller: 91, price: '30', priceTrac: ethers.formatEther(30n) },
      { seller: 91, price: '30', priceTrac: ethers.formatEther(30n) },
    ]);
    offersOf.mockResolvedValueOnce([]);
    expect((await sellerServicesView(seller, gateway)).services[0]!.others).toEqual([]);
    offersOf.mockRejectedValueOnce(new Error('the graph cannot be read'));
    expect((await sellerServicesView(seller, gateway)).services[0]!.others).toBeNull();
  });
});

describe('call services', () => {
  it("lists each after the models, with its definition, limits, prices, listing and offer, and its backend's times", async () => {
    const before = Math.floor(Date.now() / 1_000);
    const seller = await started({ offers: memoryAssets(), calls: [callService()] });
    // The tick started a run of each offer job; these follow them.
    await seller.offers!.run();
    await seller.callOffers!.run();
    let answer = await sellerServicesView(seller);
    const { epoch, now } = await chain.getEpochTimes();
    expect(answer.services.map((s) => s.serviceId)).toEqual([A, CALL]);
    const call = answer.services[1]!;
    expect(call).toEqual({
      serviceId: CALL, kind: 'catalog-query', name: 'Devices on a line', target: SAVED.queryIri, unit: 'call',
      description: 'Devices on one line, with their temperature',
      listing: { listed: true, kaId: expect.any(String), validUntilEpoch: epoch + TERM_EPOCHS, withdrawn: false }, paused: false,
      backend: { state: 'up', host: '', checkedAt: expect.any(Number), lastAnsweredAt: null },
      contextGraphId: SOLD_GRAPH, parameters: SAVED.parameters, capacity: 2, timeoutMs: 30_000, maxRows: 100, maxResultBytes: 65_536,
      price: '50', priceTrac: ethers.formatEther(50n), nextPrice: '50', nextPriceTrac: ethers.formatEther(50n), standing: true,
      others: null, demand: { calls: 0, buyers: 0 }, offer: { kaId: expect.any(String), validUntilEpoch: epoch + TERM_EPOCHS, signedAt: now },
    });
    // Its own asset, not the model's.
    expect(call.listing!.kaId).toBe(call.offer!.kaId);
    expect(call.offer!.kaId).not.toBe(answer.services[0]!.offer!.kaId);
    expect(call.backend.checkedAt).toBeGreaterThanOrEqual(before);

    // Its definition read again five seconds later by this host's clock; a call answered two seconds after that, and
    // one whose run fails two seconds after that.
    const at = Date.now();
    const hostClock = vi.spyOn(Date, 'now').mockReturnValue(at + 5_000);
    await seller.tick();
    const subscriptionId = await subscribe(BUYER, CALL, SERVICE_CLASS_QUERY);
    hostClock.mockReturnValue(at + 7_000);
    expect(await serveCall(seller, subscriptionId)).toBe('ok');
    hostClock.mockReturnValue(at + 9_000);
    callBackend.next = new Error('the backend failed');
    expect(await serveCall(seller, subscriptionId, 1)).toBe('UpstreamError');
    hostClock.mockRestore();
    answer = await sellerServicesView(seller);
    expect(answer.services[1]).toMatchObject({
      backend: { state: 'up', checkedAt: Math.floor((at + 5_000) / 1_000), lastAnsweredAt: Math.floor((at + 7_000) / 1_000) },
      demand: { calls: 1, buyers: 1 },
    });

    // Its definition can no longer be sold: down, and named as its offer last published it.
    callBackend.definition = null;
    await seller.tick();
    expect((await sellerServicesView(seller)).services[1]).toMatchObject({
      backend: { state: 'down' }, name: 'Devices on a line', target: SAVED.queryIri, contextGraphId: SOLD_GRAPH, parameters: SAVED.parameters,
    });
  });

  it('names one by what its settings say while its definition is unknown: never read nor published, or an operation sold no more', async () => {
    callBackend.definition = new Error('the catalog cannot be read');
    const operations = new FakeCallBackend(operationOf());
    const operation = { contextGraphId: SOLD_GRAPH, operationIri: operationOf().operationIri };
    // An operation's service id is read with its definition.
    const seller = await started({ model: null, calls: [callService(), callService({ serviceId: undefined, backend: operations, operation })] });
    const operationId = callServiceIdOf(operationOf());
    expect((await sellerServicesView(seller)).services).toEqual([
      expect.objectContaining({ serviceId: CALL, kind: 'catalog-query', name: CALL, target: '', backend: expect.objectContaining({ state: 'down' }), listing: null, offer: null }),
      expect.objectContaining({ serviceId: operationId, kind: 'graph-operation', name: 'Hottest device', target: operation.operationIri, backend: expect.objectContaining({ state: 'up' }) }),
    ]);
    const [saved] = (await sellerServicesView(seller)).services;
    expect(saved).not.toHaveProperty('description');
    expect(saved).not.toHaveProperty('contextGraphId');
    expect(saved).not.toHaveProperty('parameters');

    // The operation's approval withdrawn, with no offer published: named by its id, its target and graph its settings'.
    operations.definition = null;
    await seller.tick();
    const sold = (await sellerServicesView(seller)).services[1]!;
    expect(sold).toMatchObject({ serviceId: operationId, kind: 'graph-operation', name: operationId, target: operation.operationIri, contextGraphId: SOLD_GRAPH, backend: { state: 'down' } });
    expect(sold).not.toHaveProperty('parameters');
  });

  it('counts call services for what selling needs, and sizes an offer by the longest the node would publish', async () => {
    const seller = await started({ calls: [callService()] });
    const cost = vi.spyOn(chain, 'getRequiredPublishTokenAmount').mockResolvedValue(400n);
    const input = { chain, role: 'core' as const, wallets: [SELLER.address], models: [], graph: null, peerId: 'seller-peer' };
    expect(await readinessView({ ...input, seller })).toMatchObject({ services: 2, offerCost: '400' });
    // The call service's offer, which carries its definition, is longer than the model's.
    const { epoch, now } = await chain.getEpochTimes();
    const most = (1n << 96n) - 1n;
    const like: CallServiceOffer = {
      seller: seller.gate.identityId, serviceId: CALL, peerId: 'seller-peer', pricePerUnit: most, priceEpoch: epoch, nextPricePerUnit: most,
      validUntilEpoch: epoch + TERM_EPOCHS, withdrawn: false, signedAt: now, signature: `0x${'f'.repeat(130)}`,
      ...CALL_OFFERS.terms({ serviceId: CALL, definition: SAVED, maxRows: 100, maxResultBytes: 65_536, timeoutMs: 30_000, capacity: 2 }),
    };
    expect(cost).toHaveBeenCalledWith(callOfferBytes(like), TERM_EPOCHS);
    // With selling off, the call services the settings list are counted.
    expect(await readinessView({ ...input, models: [MODEL], calls: 2 })).toMatchObject({ services: 3, selling: false });
  });

  it('prices an offer by a published call offer when the node sells call services only', async () => {
    const seller = await started({ model: null, calls: [callService()], offers: memoryAssets() });
    await seller.callOffers!.run();
    const cost = vi.spyOn(chain, 'getRequiredPublishTokenAmount');
    const readiness = await readinessView({ chain, role: 'core', wallets: [SELLER.address], seller, models: [], graph: null, peerId: 'seller-peer' });
    expect(cost).toHaveBeenCalledWith(2_048n, TERM_EPOCHS);
    expect(readiness.services).toBe(1);
  });

  it("lists the other sellers' prices of a call service from their call offers", async () => {
    const seller = await started({ calls: [callService()] });
    const offersOf = vi.fn(async (): Promise<Offer[]> => [{ seller: 91n, serviceId: A, pricePerUnit: 30n } as Offer]);
    const callOffer = (sellerId: bigint, price: bigint) => ({ seller: sellerId, serviceId: CALL, pricePerUnit: price }) as CallOffer;
    const callOffersOf = vi.fn(async (): Promise<CallOffer[]> => [callOffer(91n, 60n), callOffer(seller.gate.identityId, CALL_PRICE), callOffer(92n, 40n)]);
    vi.spyOn(chain, 'isShardingTableMember').mockResolvedValue(true);
    const gateway = { chain, router: { offersOf, callOffersOf } } as unknown as Gateway;
    const { epoch } = await chain.getEpochTimes();
    expect((await sellerServicesView(seller, gateway)).services.map((s) => s.others)).toEqual([
      [{ seller: 91, price: '30', priceTrac: ethers.formatEther(30n) }],
      [{ seller: 92, price: '40', priceTrac: ethers.formatEther(40n) }, { seller: 91, price: '60', priceTrac: ethers.formatEther(60n) }],
    ]);
    expect(callOffersOf).toHaveBeenCalledWith([epoch]);
  });
});

describe('landing', () => {
  it("shows this epoch's receipts by state, the gas, the batches with reverted ones, and the settings the seller runs with", async () => {
    const seller = await started();
    let page = await landingPageView(seller, { explorer: 'https://explorer.example', stopServingSeconds: 240 });
    const times = await chain.getEpochTimes();
    expect(page).toEqual({
      epoch: times.epoch,
      endsAt: times.endsAt,
      waiting: { receipts: 0, value: '0', valueTrac: '0.0' },
      nextLandingAt: times.startsAt + 2 * HOUR,
      proved: true,
      gas: { wallets: 1, eth: String(ETH_100), ethEther: '100.0', batches: Number(ETH_100 / (DEFAULT_BATCH_GAS * 10n ** 6n)) },
      thisEpoch: {
        receipts: { served: 0, sent: 0, landed: 0, refused: 0, missed: 0 },
        landed: { value: '0', valueTrac: '0.0', batches: 0 },
        counted: { value: '0', valueTrac: '0.0' },
        refused: { value: '0', valueTrac: '0.0' },
        missed: { value: '0', valueTrac: '0.0' },
      },
      batches: [],
      explorer: 'https://explorer.example',
      settings: { landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 240 },
      // An hour in, at a landing interval of an hour: due, with nothing served yet.
      lastLanding: { stopped: 'nothing-ready' },
    });

    const subscriptionId = await subscribe(BUYER);
    expect(await serve(seller, subscriptionId, 5)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    clock += 31;
    const [one, two, three, four] = seller.ledger.inState('served').map((c) => c.requestDigest);
    // A batch sent and reverted: its receipts go back to be landed again, and the batch is kept with what it would have landed.
    await seller.ledger.recordSent({ batchId: 'reverted-batch', epoch: times.epoch, at: times.now, hash: `0x${'ab'.repeat(32)}`, wallet: SELLER.address, nonce: 7, digests: [one!] });
    await seller.ledger.recordReverted('reverted-batch');
    await seller.ledger.recordRefused(two!, 'BadSignature');
    await seller.ledger.recordMissed([three!]);
    // One on its way, whose fate the chain does not say yet.
    await seller.ledger.recordSent({ batchId: 'on-its-way', epoch: times.epoch, at: times.now, hash: `0x${'cd'.repeat(32)}`, wallet: SELLER.address, nonce: 9, digests: [four!] });
    const landed = await seller.landNow();
    if (!('sent' in landed)) throw new Error(`nothing landed: ${landed.stopped}`);
    expect(landed.sent.map((b) => b.items)).toEqual([2]);
    page = await landingPageView(seller, { explorer: null, stopServingSeconds: 240 });
    const value = (n: number) => String(n * 200);
    expect(page).toMatchObject({
      waiting: { receipts: 1, value: value(1) },
      thisEpoch: {
        receipts: { served: 0, sent: 1, landed: 2, refused: 1, missed: 1 },
        landed: { value: value(2), batches: 1 },
        counted: { value: value(2) },
        refused: { value: value(1) },
        missed: { value: value(1) },
      },
      explorer: null,
      lastLanding: { sent: [{ items: 2 }], refused: 0, waiting: false },
    });
    // Landed and reverted, newest first; the one on its way is in neither.
    expect(page.batches).toEqual([
      expect.objectContaining({ tx: landed.sent[0]!.txHash, items: 2, value: value(2), counted: value(2), reverted: false }),
      { tx: `0x${'ab'.repeat(32)}`, at: times.now, items: 1, value: value(1), valueTrac: ethers.formatEther(200n), counted: '0', countedTrac: '0.0', gasUsed: 0, reverted: true },
    ]);
    expect(page.batches[0]!.gasUsed).toBeGreaterThan(0);
  });

  it('shows a seller before its first tick, on a node without an identity: no proof and no landing yet', async () => {
    const bare = new MockChainAdapter('mock:31337', SELLER.address);
    const seller = new Seller({
      chain: marketplaceChainOf(bare)!, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
      services: [{ model: MODEL, serviceId: A, pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed', connector: backend }],
    });
    await seller.load();
    expect(await landingPageView(seller, { explorer: null, stopServingSeconds: 180 })).toMatchObject({
      proved: false, lastLanding: null, gas: { wallets: 1 }, settings: { landingIntervalMinutes: 120, nearLimitShare: 0.5, stopServingSeconds: 180 },
    });
  });
});

describe('the ledger', () => {
  it('keeps a reverted batch with what it would have landed once its epoch is pruned, and lists the batches whose fate is known, newest first', async () => {
    const ledger = new SellerLedger(dir);
    await ledger.load();
    const call = (digest: string, nonce: number) => ({
      requestDigest: digest, subscriptionId: `0x${'aa'.repeat(32)}`, budgetIndex: 0, epoch: 5,
      request: { subscriptionId: `0x${'aa'.repeat(32)}`, serviceId: A, seller: '1', nonce: String(nonce), pricePerUnit: '10', maxUnits: '100', maxValueWei: '1000', issuedAt: 1, expiry: 2 },
      signature: `0x${'11'.repeat(65)}`,
      receipt: { requestDigest: digest, resultCommitment: ethers.ZeroHash, units: '30', valueWei: '300', completedAt: 1 },
      receiptSignature: `0x${'22'.repeat(65)}`,
      result: { content: 'synthetic answer' },
    });
    await ledger.recordServed(call(`0x${'01'.repeat(32)}`, 1));
    await ledger.recordServed(call(`0x${'02'.repeat(32)}`, 2));
    await ledger.recordSent({ batchId: 'first', epoch: 5, at: 10, hash: `0x${'aa'.repeat(32)}`, wallet: SELLER.address, nonce: 1, digests: [`0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`] });
    await ledger.recordReverted('first');
    await ledger.recordSent({ batchId: 'second', epoch: 5, at: 20, hash: `0x${'bb'.repeat(32)}`, wallet: SELLER.address, nonce: 2, digests: [`0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`] });
    await ledger.recordLanded('second', { hash: `0x${'bb'.repeat(32)}`, blockNumber: 3, gasUsed: 90_000n }, [`0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`], {
      [`0x${'01'.repeat(32)}`]: '300', [`0x${'02'.repeat(32)}`]: '300',
    });
    const shape = (b: BatchRecord) => ({ batchId: b.batchId, state: b.state, value: b.value });
    expect(ledger.resolvedBatches(5).map(shape)).toEqual([
      { batchId: 'second', state: 'landed', value: '600' },
      { batchId: 'first', state: 'reverted', value: '600' },
    ]);
    expect(ledger.resolvedBatches(1).map((b) => b.batchId)).toEqual(['second']);
    expect(ledger.landedBatches(5).map((b) => b.batchId)).toEqual(['second']);

    await ledger.prune(6);
    const again = new SellerLedger(dir);
    await again.load();
    expect(again.resolvedBatches(5).map(shape)).toEqual([
      { batchId: 'second', state: 'landed', value: '600' },
      { batchId: 'first', state: 'reverted', value: '600' },
    ]);
    expect(again.resolvedBatches(5).every((b) => b.digests.length === 0)).toBe(true);
  });
});

describe('the wallets', () => {
  it('lists each wallet once with its roles and funds', async () => {
    const admin = ethers.getAddress(`0x${'ad'.repeat(20)}`);
    const publisher = `0x${'cc'.repeat(20)}`;
    const balances = vi.spyOn(chain, 'getWalletBalances');
    const answer = await walletsView({
      chain, operational: [SELLER.address, BUYER], buyer: BUYER.toLowerCase(), admin, publishers: [publisher, SELLER.address],
    });
    const funds = { trac: String(1_000_000n * 10n ** 18n), tracTrac: '1000000.0', eth: String(ETH_100), ethEther: '100.0' };
    expect(answer).toEqual({
      wallets: [
        { address: SELLER.address, roles: ['operational', 'publisher'], ...funds },
        { address: BUYER, roles: ['operational', 'buyer'], ...funds },
        { address: admin, roles: ['admin'], ...funds },
        { address: ethers.getAddress(publisher), roles: ['publisher'], ...funds },
      ],
    });
    expect(balances).toHaveBeenCalledTimes(4);
    expect(await walletsView({ chain, operational: [SELLER.address, SELLER.address], publishers: [] })).toEqual({
      wallets: [{ address: SELLER.address, roles: ['operational'], ...funds }],
    });
  });
});

describe('the estimates', () => {
  it('covers batches at the average gas of the newest landed ones, and none at no cost', () => {
    const batch = (gasUsed?: string) => ({ gasUsed }) as BatchRecord;
    expect(batchesCovered(10n ** 18n, 10n ** 9n, [])).toBe(Number(10n ** 18n / (DEFAULT_BATCH_GAS * 10n ** 9n)));
    expect(batchesCovered(10n ** 18n, 10n ** 9n, [batch('100000'), batch(), batch('300000')])).toBe(Number(10n ** 18n / (200_000n * 10n ** 9n)));
    expect(batchesCovered(10n ** 18n, 0n, [])).toBe(0);
    expect(batchesCovered(0n, 10n ** 9n, [])).toBe(0);
  });

  it("sizes an offer by its quads: a longer model's name takes as many more bytes", () => {
    const offer = (model: string): ServiceOffer => ({
      seller: 1n, serviceId: serviceIdOf(model), serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token', model, provenance: 'weights-pinned',
      capacity: 2, peerId: 'peer', pricePerUnit: 10n, priceEpoch: 1, validUntilEpoch: 13, withdrawn: false, signedAt: 1, signature: `0x${'f'.repeat(130)}`,
    });
    expect(offerBytes(offer('urn:test:model:a')) > 1_000n).toBe(true);
    expect(offerBytes(offer('urn:test:model:abcdef')) - offerBytes(offer('urn:test:model:a'))).toBe(5n);
  });

  it("names a backend by its host and port, never its path, query or credentials", () => {
    const connector = connectorOf({ kind: 'openai', baseUrl: 'https://user:pw@gpu-1.example:8443/v1?team=x', model: 'model' });
    expect(connector.host).toBe('gpu-1.example:8443');
  });
});
