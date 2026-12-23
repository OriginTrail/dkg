// SPDX-License-Identifier: Apache-2.0
/**
 * Several calls of one subscription at once at the seller, against
 * MockChainAdapter's marketplace: as many run as its quotes say and the rest
 * wait their turn; together they never take more than their budget covers,
 * with slow reads and a landing in the middle of one; what a call held is
 * given back when it ends; and a nonce is claimed by one call alone.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  SERVICE_CLASS_INFERENCE,
  hashServiceRequest,
  marketplaceChainOf,
  signServiceRequest,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import {
  Seller,
  UpstreamError,
  requestToWire,
  serviceIdOf,
  type Connector,
  type InferenceBody,
  type SellerDeps,
  type ServeAnswer,
  type ServeResponse,
} from '../src/index.js';
import { ServingCalls } from '../src/seller-serving.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const OTHER_BUYER = ethers.getAddress(`0x${'b2'.repeat(20)}`);
const [MODEL_A, MODEL_B] = ['urn:test:model:parallel-a', 'urn:test:model:parallel-b'];
const [A, B] = [serviceIdOf(MODEL_A), serviceIdOf(MODEL_B)];
const PRICE = 10n;
const BODY: InferenceBody = { messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 50 };
const PEER = 'buyer-peer';
/** The most a call may cost here, and what each costs: 20 units. */
const MOST = 10_000n;
const COST = 200n;

let dir: string;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
/** What `Date.now` says, to the chain and the seller alike: it stands still unless a test moves it. */
let clock: number;
/** The chain's time by it, in whole seconds. */
let now: number;
let seller: Seller;
/** The calls at the backend, in the order they came: each runs until it is ended. */
let running: { model: string; end(outcome?: Error): void }[];
let ran: number;

const connector = (model: string, kind: Connector['kind'] = 'openai'): Connector => ({
  kind,
  complete: () => new Promise((resolve, reject) => {
    ran++;
    const call = {
      model,
      end(outcome?: Error) {
        running.splice(running.indexOf(call), 1);
        if (outcome) reject(outcome);
        else resolve({ content: 'synthetic answer', promptTokens: 12, completionTokens: 8 });
      },
    };
    running.push(call);
  }),
});

const service = (model: string, over: Partial<SellerDeps['services'][number]> = {}) =>
  ({ model, serviceId: serviceIdOf(model), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const, connector: connector(model), ...over });

async function sellWith(over: Partial<SellerDeps> = {}): Promise<Seller> {
  seller = new Seller({
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [service(MODEL_A), service(MODEL_B)], ...over,
  });
  await seller.load();
  await seller.tick();
  return seller;
}

async function fund(value: bigint, buyer = BUYER): Promise<string> {
  const { epoch } = await chain.getEpochTimes();
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: buyer });
  return (await chain.fundFromWallet({
    epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash,
    budgets: [A, B].map((serviceId) => ({ serviceId, serviceClass: SERVICE_CLASS_INFERENCE, value, maxPricePerUnit: 100n })),
  }, { from: buyer })).subscriptionId;
}

function requestFor(subscriptionId: string, over: Partial<ServiceRequest> = {}): ServiceRequest {
  return {
    subscriptionId, serviceId: A, seller: seller.gate.identityId, nonce: 0n, pricePerUnit: PRICE,
    maxUnits: MOST / PRICE, maxValueWei: MOST, issuedAt: now, expiry: now + 600, ...over,
  };
}

const serve = (request: ServiceRequest) =>
  seller.serve({ request: requestToWire(request), signature: signServiceRequest(SESSION.privateKey, domain, request), body: BODY }, PEER) as Promise<ServeResponse>;
const codeOf = (r: ServeResponse) => (r.ok ? 'ok' : r.code);
/** The calls that wait for a place on their budget. */
const waiting = () => (seller as unknown as { serving: { places: { waiting: number } } }).serving.places.waiting;

// A slow machine takes a while, and a condition that never comes fails where it is waited for.
vi.setConfig({ testTimeout: 30_000 });
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}
/** Time enough for a call that should not have started to have done so. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

beforeEach(async () => {
  clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-parallel-'));
  const mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  now = (await chain.getEpochTimes()).now;
  running = [];
  ran = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('calls of one subscription at once', () => {
  it('run as many together as the quote says, and the rest in the order they came', async () => {
    await sellWith({ parallelCalls: 3 });
    const id = await fund(10n ** 6n);
    expect((await seller.quote({ services: [A] })).offers[0]!.parallelCalls).toBe(3);
    const ended: bigint[] = [];
    const calls = [0n, 1n, 2n, 3n, 4n].map((nonce) => serve(requestFor(id, { nonce })).then((r) => { ended.push(nonce); return r; }));
    await until(() => running.length === 3 && waiting() === 2);
    await settle();
    expect(running).toHaveLength(3);
    // One ends, and one that waited takes its place: never more than three.
    for (const left of [3, 3, 2, 1, 0]) {
      running[0]!.end();
      await until(() => running.length === left);
    }
    const answers = await Promise.all(calls) as ServeAnswer[];
    expect(answers.map(codeOf)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    // A receipt of its own for each, and each nonce claimed.
    expect(new Set(answers.map((a) => a.receipt.requestDigest)).size).toBe(5);
    expect([0, 1, 2, 3, 4].every((n) => seller.ledger.nonceUsed(id, String(n)))).toBe(true);
    expect(ended.slice(-2)).toEqual([3n, 4n]);
    expect(seller.ledger.owed(id, 0)).toBe(5n * COST);
  });

  it('have places of their own for each service, and for each subscription', async () => {
    await sellWith({ parallelCalls: 1 });
    const [mine, theirs] = [await fund(10n ** 6n), await fund(10n ** 6n, OTHER_BUYER)];
    const calls = [
      serve(requestFor(mine)), serve(requestFor(mine, { nonce: 1n, serviceId: B })), serve(requestFor(theirs)),
      serve(requestFor(mine, { nonce: 2n })),
    ];
    await until(() => running.length === 3 && waiting() === 1);
    expect(running.map((r) => r.model).sort()).toEqual([MODEL_A, MODEL_A, MODEL_B]);
    while (running.length) running[0]!.end();
    await until(() => running.length === 1);
    running[0]!.end();
    expect((await Promise.all(calls)).map(codeOf)).toEqual(['ok', 'ok', 'ok', 'ok']);
  });

  it('are quoted by service: fewer where a capacity is stated, and one on llama.cpp unless the operator set more', async () => {
    const ledger = {} as never;
    const of = (set: number | undefined, capacity: number | null, kind?: string) =>
      new ServingCalls(chain, ledger, set).parallelCallsFor({ capacity, ...(kind ? { connector: { kind } } : {}) });
    expect([of(undefined, null), of(8, null, 'openai')]).toEqual([4, 8]);
    // One subscription never gets all of a stated capacity.
    expect([of(undefined, 16), of(undefined, 4), of(4, 2), of(4, 1)]).toEqual([4, 3, 1, 1]);
    // A capacity alone may be the number the node UI fills in, and a setting alone says nothing of the server's slots.
    expect([of(undefined, null, 'llamacpp'), of(undefined, 4, 'llamacpp'), of(4, null, 'llamacpp'), of(4, 4, 'llamacpp')]).toEqual([1, 1, 1, 3]);
    await sellWith({ services: [service(MODEL_A, { capacity: 2 }), service(MODEL_B, { capacity: 4, connector: connector(MODEL_B, 'llamacpp') })] });
    expect((await seller.quote({ services: [A, B] })).offers.map((o) => o.parallelCalls)).toEqual([1, 1]);
  });

  it('are refused, not served, once their buyer would have stopped waiting by the time they are answered', async () => {
    // It runs fewer than the quote these calls came under said. Of the two minutes a buyer waits, a backend may take one,
    // and the receipt five seconds more.
    await sellWith({ parallelCalls: 1 });
    const id = await fund(10n ** 6n);
    const calls = [0n, 1n, 2n].map((nonce) => serve(requestFor(id, { nonce })));
    await until(() => running.length === 1 && waiting() === 2);
    clock += 54_000;
    running[0]!.end();
    // The second still fits. The third gets its place two seconds later: its backend would end in time, but its buyer would
    // have left before the receipt was stored, and pay for no answer. Its request itself has nine minutes left.
    await until(() => running.length === 1 && waiting() === 1);
    clock += 2_000;
    running[0]!.end();
    expect((await Promise.all(calls)).map(codeOf)).toEqual(['ok', 'ok', 'Expired']);
    expect(ran).toBe(2);
    expect(seller.ledger.owed(id, 0)).toBe(2n * COST);
  });
});

describe('a budget that calls at once share', () => {
  it('covers every call served at the most it may cost, however slow its reads', async () => {
    await sellWith({ parallelCalls: 8 });
    // Three calls at their most, and half of a fourth.
    const id = await fund(3n * MOST + MOST / 2n);
    const read = chain.budgetLeft.bind(chain);
    let reads = 0;
    vi.spyOn(chain, 'budgetLeft').mockImplementation(async (subscription, index) => {
      // The first read ends last, so the calls are checked in another order than they came.
      const wait = 40 - 6 * reads++;
      const left = await read(subscription, index);
      await new Promise((resolve) => setTimeout(resolve, wait));
      return left;
    });
    const refused: string[] = [];
    const calls = [0n, 1n, 2n, 3n, 4n, 5n].map((nonce) => serve(requestFor(id, { nonce })).then((r) => { if (!r.ok) refused.push(r.code); return r; }));
    // Every call has had its read by then: three run, and the others are refused.
    await until(() => running.length === 3 && refused.length === 3);
    expect(seller.ledger.owed(id, 0)).toBe(3n * MOST);
    while (running.length) running[0]!.end();
    expect((await Promise.all(calls)).map(codeOf).sort()).toEqual(['BudgetExhausted', 'BudgetExhausted', 'BudgetExhausted', 'ok', 'ok', 'ok']);
    // What they did not use is there for the next: each cost far less than its most.
    expect(seller.ledger.owed(id, 0)).toBe(3n * COST);
    const next = serve(requestFor(id, { nonce: 6n }));
    await until(() => running.length === 1);
    running[0]!.end();
    expect(codeOf(await next)).toBe('ok');
  });

  it('gets back what a call held when its backend fails, and what it did not use when it is served', async () => {
    await sellWith();
    const id = await fund(MOST + COST);
    const failing = serve(requestFor(id));
    await until(() => running.length === 1);
    // Room for one call at a time: the money of the one running is taken.
    expect(codeOf(await serve(requestFor(id, { nonce: 1n })))).toBe('BudgetExhausted');
    running[0]!.end(new UpstreamError('the backend answered 500'));
    expect(codeOf(await failing)).toBe('UpstreamError');
    expect(seller.ledger.owed(id, 0)).toBe(0n);
    const served = serve(requestFor(id, { nonce: 2n }));
    await until(() => running.length === 1);
    running[0]!.end();
    expect(codeOf(await served)).toBe('ok');
    // The receipt's value alone is owed, which leaves exactly the most of one more call.
    const last = serve(requestFor(id, { nonce: 3n }));
    await until(() => running.length === 1);
    running[0]!.end();
    expect(codeOf(await last)).toBe('ok');
  });

  it('counts a call once as its receipt takes the place of what it held', async () => {
    await sellWith();
    const id = await fund(10n ** 6n);
    const owed: bigint[] = [];
    const record = seller.ledger.recordServed.bind(seller.ledger);
    vi.spyOn(seller.ledger, 'recordServed').mockImplementation(async (call) => {
      owed.push(seller.ledger.owed(id, 0));
      const recorded = record(call);
      // Read as often as it can be until the record is made, and once more right after.
      let done = false;
      void recorded.then(() => { done = true; });
      while (!done) {
        owed.push(seller.ledger.owed(id, 0));
        await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
      }
      owed.push(seller.ledger.owed(id, 0));
    });
    const call = serve(requestFor(id));
    await until(() => running.length === 1);
    running[0]!.end();
    expect(codeOf(await call)).toBe('ok');
    expect([...new Set(owed)]).toEqual([MOST, COST]);
  });

  it.each([
    ['before it, so nothing past the budget is served', 10n ** 6n, 700_000n, 'BudgetExhausted'],
    ['after it, so a call the budget covers is served', 600_000n, 600_000n, 'ok'],
  ])('is read again when a receipt lands during the read, whether the balance is from %s', async (_what, first, most, code) => {
    await sellWith();
    const id = await fund(10n ** 6n);
    // One receipt of 400,000 wei, which lands while the next call's balance is read.
    const landing = requestFor(id, { maxUnits: 40_000n, maxValueWei: 400_000n });
    const complete = vi.spyOn(seller.services.get(A)!.connector, 'complete')
      .mockResolvedValueOnce({ content: 'x', promptTokens: 30_000, completionTokens: 10_000 });
    expect(codeOf(await serve(landing))).toBe('ok');
    complete.mockResolvedValue({ content: 'x', promptTokens: 12, completionTokens: 8 });
    const reads = vi.spyOn(chain, 'budgetLeft')
      .mockImplementationOnce(async () => {
        await seller.ledger.recordLanded(null, null, [hashServiceRequest(domain, landing)]);
        return first;
      })
      .mockResolvedValue(600_000n);
    expect(codeOf(await serve(requestFor(id, { nonce: 1n, maxUnits: most / PRICE, maxValueWei: most })))).toBe(code);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('is read once when only receipts of other budgets land during the read: of another service, and of another buyer', async () => {
    await sellWith();
    const [id, other] = [await fund(10n ** 6n), await fund(10n ** 6n, OTHER_BUYER)];
    const landings = [requestFor(id, { serviceId: B }), requestFor(other)];
    const complete = vi.spyOn(seller.services.get(A)!.connector, 'complete').mockResolvedValue({ content: 'x', promptTokens: 12, completionTokens: 8 });
    vi.spyOn(seller.services.get(B)!.connector, 'complete').mockImplementation(complete);
    expect((await Promise.all(landings.map(serve))).map(codeOf)).toEqual(['ok', 'ok']);
    const reads = vi.spyOn(chain, 'budgetLeft').mockImplementationOnce(async () => {
      await seller.ledger.recordLanded(null, null, landings.map((request) => hashServiceRequest(domain, request)));
      return MOST;
    }).mockResolvedValue(0n);
    expect(codeOf(await serve(requestFor(id, { nonce: 1n })))).toBe('ok');
    expect(reads).toHaveBeenCalledOnce();
    expect([seller.ledger.owed(id, 1), seller.ledger.owed(other, 0)]).toEqual([0n, 0n]);
  });
});

describe('a nonce two calls ask for at once', () => {
  it('goes to the first alone, and to the second only if the first gave nothing to sign', async () => {
    await sellWith();
    const id = await fund(10n ** 6n);
    const pair = (nonce: bigint) => [serve(requestFor(id, { nonce })), serve(requestFor(id, { nonce, maxUnits: 999n }))] as const;
    const [first, second] = pair(0n);
    await until(() => running.length === 1);
    await settle();
    // The second waits for the first, whatever places are free.
    expect([running.length, ran]).toEqual([1, 1]);
    running[0]!.end();
    expect([codeOf(await first), codeOf(await second), ran]).toEqual(['ok', 'NonceUsed', 1]);

    const [failing, after] = pair(1n);
    await until(() => running.length === 1);
    running[0]!.end(new UpstreamError('the backend answered 500'));
    expect(codeOf(await failing)).toBe('UpstreamError');
    await until(() => running.length === 1);
    running[0]!.end();
    expect([codeOf(await after), ran]).toEqual(['ok', 3]);
  });
});
