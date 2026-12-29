// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's approved operations, sold per call, against MockChainAdapter's
 * marketplace, with a backend that keeps each call's answer by its request
 * digest, as the Graph Computer's execution records do: an operation offered
 * under the id its approval names and sold under its new id when what runs
 * changes, its calls keyed by their request digests, and a repeat after a
 * restart answered from the record, running nothing.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  SERVICE_CLASS_QUERY,
  marketplaceChainOf,
  signServiceRequest,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import {
  MARKETPLACE_NS,
  OPERATION_FAILED,
  Seller,
  callCommitmentOf,
  callServiceIdOf,
  callServiceOffersFromBindings,
  receiptFromWire,
  requestToWire,
  sellerStatusView,
  setNextPriceView,
  type OfferAssets,
  type OfferQuad,
  type SellerCallSetting,
  type SellerResponse,
} from '../src/index.js';
import { FakeOperationBackend, OPERATION_INPUTS, OPERATION_OUTPUT, operationOf, refused } from './fixtures/call-services.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const OPERATION = operationOf();
const OP = callServiceIdOf(OPERATION);
const CHANGED = operationOf({ grants: { maxCalls: 9 } });
const NEW = callServiceIdOf(CHANGED);
const PRICE = 70n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let backend: FakeOperationBackend;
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

/** The operation as the settings name it: by its graph and IRI, with no service id, which its approval names. */
const setting = (over: Partial<SellerCallSetting> = {}): SellerCallSetting => ({
  pricePerUnit: PRICE, capacity: 2, timeoutMs: 30_000, maxRows: 1_000, maxResultBytes: 65_536, backend,
  operation: { contextGraphId: OPERATION.contextGraphId, operationIri: OPERATION.operationIri }, ...over,
});

/** The sellers a test started: stopped before its folder goes, so no offer job they started still writes in it. */
const started: Seller[] = [];

async function ready(over: { call?: Partial<SellerCallSetting>; offers?: boolean } = {}): Promise<Seller> {
  const seller = new Seller({
    chain, dir, services: [], calls: [setting(over.call)], signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    ...(over.offers ? { offers } : {}), log: (m) => logs.push(m),
  });
  started.push(seller);
  await seller.load();
  await seller.tick();
  return seller;
}

async function fund(serviceIds: string[] = [OP]): Promise<string> {
  const { epoch } = await chain.getEpochTimes();
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: BUYER });
  const budgets = serviceIds.map((serviceId) => ({ serviceId, serviceClass: SERVICE_CLASS_QUERY, value: 10n ** 6n, maxPricePerUnit: 100n }));
  return (await chain.fundFromWallet({ epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash, budgets }, { from: BUYER })).subscriptionId;
}

async function requestFor(subscriptionId: string, over: Partial<ServiceRequest> = {}): Promise<ServiceRequest> {
  const { now } = await chain.getEpochTimes();
  const s = (await chain.getSubscription(subscriptionId))!;
  return {
    subscriptionId, serviceId: OP, seller: await chain.getIdentityId(), nonce: 0n, pricePerUnit: PRICE, maxUnits: 1n, maxValueWei: PRICE,
    issuedAt: Math.max(now, s.startsAt), expiry: now + 600, ...over,
  };
}

const wire = (request: ServiceRequest, body: unknown = { inputs: OPERATION_INPUTS }) =>
  ({ request: requestToWire(request), signature: signServiceRequest(SESSION.privateKey, domain, request), body });
const codeOf = (r: SellerResponse) => (r.ok ? 'ok' : r.code);
const offerOf = (quads: OfferQuad[]) => {
  const row: Record<string, string> = {};
  for (const q of quads) if (q.predicate.startsWith(MARKETPLACE_NS)) row[q.predicate.slice(MARKETPLACE_NS.length)] = q.object;
  return callServiceOffersFromBindings([row])[0]!;
};
const digestOf = (answer: SellerResponse) => receiptFromWire((answer as { receipt: unknown }).receipt).requestDigest;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-operations-'));
  mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  backend = new FakeOperationBackend();
  published = [];
  kaIds = new Map();
  logs = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(started.splice(0).map((seller) => seller.stop()));
  await rm(dir, { recursive: true, force: true });
});

describe('an operation offered', () => {
  it('is sold under the service id its approval names, read when the seller loads', async () => {
    const before = new Seller({ chain, dir, services: [], calls: [setting()], signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300 });
    expect(before.calls.listed()).toEqual([]);
    expect(before.sells(OP)).toBe(false);
    const seller = await ready({ offers: true });
    await seller.callOffers!.run();
    expect(seller.calls.listed()).toEqual([OP]);
    expect((await seller.quote({ services: [OP] })).offers).toEqual([{ serviceId: OP, pricePerUnit: '70', available: true, capacity: 2, parallelCalls: 1 }]);
    expect(offerOf(published[0]!.quads)).toMatchObject({
      serviceId: OP, kind: 'graph-operation', target: OPERATION.operationIri, definition: OPERATION, maxRows: 1_000, maxResultBytes: 65_536, timeoutMs: 30_000,
    });
    const status = await sellerStatusView(seller);
    expect(status.offerings.map((o: { serviceId: string }) => o.serviceId)).toEqual([OP]);
    expect((await setNextPriceView(seller, OP, 80n)).nextPrice).toBe('80');
    await seller.stop();
  });

  it('keeps an operation price when its approval read fails during startup', async () => {
    const seller = await ready();
    await seller.setNextPrice(OP, 80n);
    await seller.stop();
    const describe = vi.spyOn(backend, 'describe').mockRejectedValue(new Error('backend temporarily unavailable'));
    const restarted = await ready();
    expect(restarted.calls.listed()).toEqual([]);
    describe.mockRestore();
    mock.__advanceEpoch();
    await restarted.tick();
    await restarted.calls.refresh();
    expect((await restarted.quote({ services: [OP] })).offers).toMatchObject([{ serviceId: OP, pricePerUnit: '80' }]);
    expect(await restarted.pricesOf(OP)).toMatchObject({ price: 80n, nextPrice: 80n, nextPriceSource: 'set' });
  });

  it('is sold under its new id once what its approval runs changes, its old offer withdrawn and its old calls still answered', async () => {
    const seller = await ready({ offers: true });
    await seller.callOffers!.run();
    const request = await requestFor(await fund([OP, NEW]));
    const first = await seller.serve(wire(request), 'buyer-peer');
    expect(first.ok).toBe(true);
    backend.definition = CHANGED;
    await seller.tick();
    await seller.callOffers!.run();
    expect(logs.some((l) => l.includes(`what ${OP} sold changed: it is sold as ${NEW}`))).toBe(true);
    const latest = new Map(published.map((p) => [p.name, offerOf(p.quads)]));
    expect(latest.get(`offer-${OP}`)!.withdrawn).toBe(true);
    expect(latest.get(`offer-${NEW}`)).toMatchObject({ withdrawn: false, definition: CHANGED });
    expect((await seller.quote({ services: [OP, NEW] })).offers.map((o) => o.serviceId)).toEqual([NEW]);
    expect(seller.calls.listed()).toEqual([NEW]);
    // A repeat of a call served under the old id is answered while its answer is kept; a new call to it is refused.
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(codeOf(await seller.serve(wire({ ...request, nonce: 1n }), 'buyer-peer'))).toBe('UnknownService');
    const next = await seller.serve(wire({ ...request, serviceId: NEW, nonce: 2n }), 'buyer-peer');
    expect(next.ok).toBe(true);
    // Read back to what it ran before, it is sold under that id again.
    backend.definition = OPERATION;
    await seller.tick();
    expect(seller.calls.listed()).toEqual([OP]);
    expect(seller.calls.definitionOf(NEW)).toBeNull();
    expect(seller.calls.definitionOf(OP)).toEqual(OPERATION);
  });

  it('recalls the answer of a call served before its approval was withdrawn, after a restart too, and sells it no more', async () => {
    const before = await ready();
    const request = await requestFor(await fund([OP]));
    const first = await before.serve(wire(request), 'buyer-peer');
    expect(first.ok).toBe(true);
    // Its approval is withdrawn, and the seller restarts: it sells nothing now, and keeps no answer in memory.
    backend.definition = null;
    const after = await ready();
    expect(after.calls.listed()).toEqual([]);
    // Its inputs are still checked against the call served, before anything is recalled.
    expect(codeOf(await after.serve(wire(request, { inputs: ['another'] }), 'buyer-peer'))).toBe('BadRequest');
    expect(await after.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect([backend.recalls, backend.executions]).toEqual([[digestOf(first)], 1]);
    // A new call to it is refused.
    expect(codeOf(await after.serve(wire({ ...request, nonce: 1n }), 'buyer-peer'))).toBe('UnknownService');
  });

  it('answers a repeat of a call served under its old id from its record once its answer is gone, after a restart too', async () => {
    const before = await ready();
    const request = await requestFor(await fund([OP, NEW]));
    const first = await before.serve(wire(request), 'buyer-peer');
    expect(first.ok).toBe(true);
    // What its approval runs changes, and the seller restarts: the answer is no longer kept, and it is sold under NEW.
    backend.definition = CHANGED;
    const after = await ready();
    expect(after.calls.listed()).toEqual([NEW]);
    expect(await after.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs.map((r) => r.call.repeat)).toEqual([false, true]);
    expect(backend.executions).toBe(1);
    // A new call to the old id is refused.
    expect(codeOf(await after.serve(wire({ ...request, nonce: 1n }), 'buyer-peer'))).toBe('UnknownService');
  });

  it('is not sold while it cannot be, and is again once it can', async () => {
    const seller = await ready();
    backend.definition = null;
    await seller.tick();
    expect((await seller.quote({ services: [OP] })).offers).toEqual([]);
    expect(seller.calls.listed()).toEqual([OP]);
    expect(logs.some((l) => l.includes(`${OP} can no longer be sold`))).toBe(true);
    backend.definition = new Error('the Graph Computer is busy');
    await seller.tick();
    expect(logs.some((l) => l.includes(`the definition of ${OP} was not read`))).toBe(true);
    backend.definition = OPERATION;
    await seller.tick();
    expect((await seller.quote({ services: [OP] })).offers).toHaveLength(1);
  });

  it('logs a read that fails before any succeeded', async () => {
    backend.definition = new Error('the Graph Computer is starting');
    const seller = await ready();
    expect(logs.some((l) => l.includes('the definition of a call service was not read'))).toBe(true);
    expect(seller.calls.listed()).toEqual([]);
  });
});

describe('an operation called', () => {
  it('runs once for the call, keyed by its request digest, and signs one unit committing to its inputs and outputs', async () => {
    const seller = await ready();
    const request = await requestFor(await fund());
    const answer = await seller.serve(wire(request), 'buyer-peer');
    expect(answer).toMatchObject({ ok: true, result: { kind: 'call', output: OPERATION_OUTPUT } });
    const receipt = receiptFromWire((answer as { receipt: unknown }).receipt);
    expect(receipt).toMatchObject({ units: 1n, valueWei: PRICE, resultCommitment: callCommitmentOf(OPERATION, OPERATION_INPUTS, OPERATION_OUTPUT) });
    expect(backend.runs).toEqual([{
      definition: OPERATION, inputs: OPERATION_INPUTS, limits: expect.objectContaining({ maxRows: 1_000 }), call: { requestDigest: receipt.requestDigest, repeat: false },
    }]);
    expect(backend.executions).toBe(1);
  });

  it('refuses inputs that are not a bounded JSON array, before it runs anything', async () => {
    const seller = await ready();
    const subscription = await fund();
    expect(codeOf(await seller.serve(wire(await requestFor(subscription), { inputs: { line: 'A' } }), 'buyer-peer'))).toBe('BadRequest');
    expect(codeOf(await seller.serve(wire(await requestFor(subscription), { inputs: ['x'.repeat(70_000)] }), 'buyer-peer'))).toBe('BadRequest');
    expect(backend.runs).toHaveLength(0);
  });

  it('refuses what its backend refuses as asked, and an output over its limits, and signs nothing', async () => {
    const seller = await ready({ call: { maxResultBytes: 40 } });
    const subscription = await fund();
    backend.next = refused('BadRequest', 'the inputs are not a bounded JSON array');
    expect(await seller.serve(wire(await requestFor(subscription)), 'buyer-peer')).toMatchObject({ ok: false, code: 'BadRequest', message: 'the inputs are not a bounded JSON array' });
    backend.next = ['x'.repeat(100)];
    expect(codeOf(await seller.serve(wire(await requestFor(subscription, { nonce: 1n })), 'buyer-peer'))).toBe('ResultTooLarge');
    backend.next = [{ not: 'text' }];
    expect(codeOf(await seller.serve(wire(await requestFor(subscription, { nonce: 2n })), 'buyer-peer'))).toBe('UpstreamError');
  });
});

describe('an operation whose program failed on the call', () => {
  it('is a paid answer of one unit, given again to a repeat, after a restart too, and run once', async () => {
    backend.next = OPERATION_FAILED;
    const before = await ready();
    const request = await requestFor(await fund());
    const first = await before.serve(wire(request), 'buyer-peer');
    expect(first).toMatchObject({ ok: true, result: { kind: 'call', output: OPERATION_FAILED } });
    expect(receiptFromWire((first as { receipt: unknown }).receipt)).toMatchObject({
      units: 1n, valueWei: PRICE, resultCommitment: callCommitmentOf(OPERATION, OPERATION_INPUTS, OPERATION_FAILED),
    });
    expect(await before.serve(wire(request), 'buyer-peer')).toEqual(first);
    const after = await ready();
    expect(await after.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs.map((r) => r.call.repeat)).toEqual([false, true]);
    expect(backend.executions).toBe(1);
  });

  it('is refused with no receipt when the fixed answer is over the bytes its service states, and paid where they hold it', async () => {
    // The fixed answer's RFC 8785 JSON is 33 bytes.
    backend.next = OPERATION_FAILED;
    const tight = await ready({ call: { maxResultBytes: 32 } });
    const subscription = await fund();
    const request = await requestFor(subscription);
    expect(codeOf(await tight.serve(wire(request), 'buyer-peer'))).toBe('ResultTooLarge');
    expect(tight.ledger.nonceUsed(request.subscriptionId, '0')).toBe(false);
    const holding = await ready({ call: { maxResultBytes: 33 } });
    const paid = await holding.serve(wire(await requestFor(subscription, { nonce: 1n })), 'buyer-peer');
    expect(paid).toMatchObject({ ok: true, result: { kind: 'call', output: OPERATION_FAILED } });
  });

  it('is refused with no receipt when the seller could not run it, and its request is never answered as a paid failure', async () => {
    const seller = await ready();
    const request = await requestFor(await fund());
    backend.next = new Error('the sandbox is full');
    const refusal = await seller.serve(wire(request), 'buyer-peer');
    expect(refusal).toMatchObject({ ok: false, code: 'UpstreamError', retry: true });
    // Asked again, it is refused as it was: nothing runs again, and nothing is signed.
    backend.next = OPERATION_FAILED;
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(refusal);
    expect(backend.runs.map((r) => r.call.repeat)).toEqual([false]);
    expect(seller.ledger.nonceUsed(request.subscriptionId, '0')).toBe(false);
  });
});

describe("an operation's repeat once its answer is gone", () => {
  async function servedThenRestarted() {
    const before = await ready();
    const request = await requestFor(await fund());
    const first = await before.serve(wire(request), 'buyer-peer');
    expect(first.ok).toBe(true);
    return { seller: await ready(), request, first };
  }

  it('is answered from its execution record, and nothing runs again', async () => {
    const { seller, request, first } = await servedThenRestarted();
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs.map((r) => r.call)).toEqual([{ requestDigest: digestOf(first), repeat: false }, { requestDigest: digestOf(first), repeat: true }]);
    expect(backend.executions).toBe(1);
    // Kept again in memory: a further repeat asks the backend nothing.
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(backend.runs).toHaveLength(2);
  });

  it('is refused when the record is gone, and every later one at once, its receipt standing and nothing run', async () => {
    const { seller, request, first } = await servedThenRestarted();
    backend.records.clear();
    const gone = await seller.serve(wire(request), 'buyer-peer');
    expect(gone).toMatchObject({ ok: false, code: 'Unavailable', message: expect.stringMatching(/could not be given again/) });
    expect(seller.ledger.stateOf(digestOf(first))).toBe('served');
    expect(backend.runs.map((r) => r.call.repeat)).toEqual([false, true]);
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(gone);
    expect(backend.runs).toHaveLength(2);
    expect(backend.executions).toBe(1);
  });

  it('is refused for a while when the record cannot be read now, and answered once it can', async () => {
    const { seller, request, first } = await servedThenRestarted();
    const read = vi.spyOn(backend, 'run').mockRejectedValueOnce(new Error('the Graph Computer is off'));
    expect(codeOf(await seller.serve(wire(request), 'buyer-peer'))).toBe('UpstreamError');
    read.mockRestore();
    expect(await seller.serve(wire(request), 'buyer-peer')).toEqual(first);
    expect(seller.ledger.stateOf(digestOf(first))).toBe('served');
  });
});
