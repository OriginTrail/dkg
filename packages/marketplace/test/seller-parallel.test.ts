// SPDX-License-Identifier: Apache-2.0
/**
 * Several calls of one subscription at once at the seller, against
 * MockChainAdapter's marketplace: as many run as its quotes say and the rest
 * wait their turn; together they never take more than their budget covers,
 * with slow reads, and balances that lack receipts landed just before; what a
 * call held is given back when it ends; and a nonce is claimed by one call
 * alone.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  ChainRpcTransportError,
  MockChainAdapter,
  SERVICE_CLASS_INFERENCE,
  SettlementChanged,
  SettlementForked,
  marketplaceChainOf,
  signServiceRequest,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
  type SettlementView,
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
import { Journal, KeyedLock } from '../src/journal.js';
import { ServingCalls } from '../src/seller-serving.js';
import { WAYS, blocksOf, readOnly } from './block.js';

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
  it.each([['three, where that is set', 3, { parallelCalls: 3 }], ['four, where nothing is', 4, {}]])('run as many together as the quote says, and the rest in the order they came: %s', async (_what, atOnce, set) => {
    await sellWith(set);
    const id = await fund(10n ** 6n);
    expect((await seller.quote({ services: [A] })).offers[0]!.parallelCalls).toBe(atOnce);
    const ended: bigint[] = [];
    const calls = [0n, 1n, 2n, 3n, 4n].map((nonce) => serve(requestFor(id, { nonce })).then((r) => { ended.push(nonce); return r; }));
    await until(() => running.length === atOnce && waiting() === 5 - atOnce);
    await settle();
    expect(running).toHaveLength(atOnce);
    // One ends, and one that waited takes its place: never more than that.
    for (const left of [4, 3, 2, 1, 0]) {
      running[0]!.end();
      await until(() => running.length === Math.min(atOnce, left));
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

  it('gets back what a call held when its receipt cannot be written: its place is free then, and it is not answered', async () => {
    await sellWith({ parallelCalls: 1 });
    // One call at its most.
    const id = await fund(MOST);
    const unwritten = serve(requestFor(id));
    await until(() => running.length === 1);
    const write = vi.spyOn(Journal.prototype, 'append').mockRejectedValueOnce(new Error('no space left on device'));
    running[0]!.end();
    expect(codeOf(await unwritten)).toBe('Unavailable');
    expect(write.mock.calls).toEqual([[expect.objectContaining({ type: 'served' })]]);
    expect(seller.ledger.owed(id, 0)).toBe(0n);
    const next = serve(requestFor(id, { nonce: 1n }));
    await until(() => running.length === 1);
    running[0]!.end();
    expect([codeOf(await next), ran, seller.ledger.owed(id, 0)]).toEqual(['ok', 2, COST]);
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

  describe('whose receipts landed lately, which a balance may lack', () => {
    const FUNDED = 10n ** 6n;
    let id: string;
    let nonce: bigint;
    beforeEach(async () => {
      await sellWith();
      id = await fund(FUNDED);
      nonce = 0n;
    });
    const call = (value: bigint) => requestFor(id, { nonce: nonce++, maxUnits: value / PRICE, maxValueWei: value });
    const later = (seconds: number) => { clock += seconds * 1_000; now += seconds; };
    /** A call served at all it may cost. */
    async function spend(value: bigint, over: Partial<ServiceRequest> = {}) {
      const units = Number(value / PRICE);
      const request = { ...call(value), ...over };
      const { connector: backend } = seller.services.get(request.serviceId)!;
      vi.spyOn(backend, 'complete').mockResolvedValueOnce({ content: 'x', promptTokens: units - 8, completionTokens: 8 });
      expect(codeOf(await serve(request))).toBe('ok');
    }
    /** A batch sent with the receipts that wait for one. What the seller has recorded once that ended. */
    function sendBatch() {
      later(31);
      seller.lander.landNow();
      return seller.lander.tick();
    }
    async function send(value: bigint, over: Partial<ServiceRequest> = {}) {
      await spend(value, over);
      return sendBatch();
    }
    /** A call served at all it may cost, whose receipt lands on the chain, and is recorded as landed. */
    async function land(value: bigint, over: Partial<ServiceRequest> = {}) {
      expect(await send(value, over)).toMatchObject({ sent: [expect.anything()] });
    }
    /** The same, whose receipt is in a batch that is sent, and is not mined. */
    async function sendUnmined(value: bigint) {
      vi.spyOn(chain, 'submitReceiptBatch').mockImplementationOnce(async (_groups, opts) => {
        await opts!.onBroadcast!({ txHash: ethers.id('receipts'), wallet: SELLER.address, nonce: 0, signedTx: '0x' });
        throw new Error('not mined in time');
      });
      expect(await send(value)).toMatchObject({ sent: [], waiting: true });
    }
    /** The batch of the receipts that wait for one lands on the chain, and is recorded as landed only by the function this returns. */
    async function mineUnrecorded(): Promise<() => Promise<void>> {
      let record: (() => void) | undefined;
      const recorded = seller.ledger.recordLanded.bind(seller.ledger);
      vi.spyOn(seller.ledger, 'recordLanded').mockImplementation(async (batchId, ...rest) => {
        if (batchId) await new Promise<void>((resolve) => { record = resolve; });
        await recorded(batchId, ...rest);
      });
      const landing = sendBatch();
      await until(() => record !== undefined);
      return async () => {
        record!();
        expect(await landing).toMatchObject({ sent: [expect.anything()] });
      };
    }
    /** The same with a call served at all it may cost. */
    async function landUnrecorded(value: bigint, over: Partial<ServiceRequest> = {}) {
      await spend(value, over);
      return mineUnrecorded();
    }
    const blockNow = () => blocksOf(chain)(id, seller.gate.identityId);
    /** The balance by itself comes from this block from now on, an old one: its endpoint is behind. */
    const behind = (block: SettlementView) => vi.spyOn(chain, 'budgetLeft').mockImplementation(block.budgetLeft);
    /** Endpoints that read at one block by its number alone, at the newest one as it is then. */
    const byNumber = (view: () => Promise<SettlementView> = chain.settlementSnapshot.bind(chain)) => readOnly(chain, 'by number', view);
    const noAnswer = async (): Promise<never> => { throw new ChainRpcTransportError('RPC_TIMEOUT', 'no answer'); };
    /** These calls at once: what each was answered, once those served have ended. */
    async function all(...values: bigint[]): Promise<string[]> {
      let answered = 0;
      const calls = values.map((value) => serve(call(value)).finally(() => { answered++; }));
      // None ends before each was let in or refused, as it gives back what it held then.
      await until(() => running.length + answered === values.length);
      const timer = setInterval(() => running[0]?.end(), 1);
      try {
        return (await Promise.all(calls)).map(codeOf).sort();
      } finally {
        clearInterval(timer);
      }
    }

    describe.each<[string, () => unknown]>([
      ['', () => {}],
      [', also by a seller that started again since,', () => sellWith()],
    ])('is not spent twice by calls at once%s', (_when, restart) => {
      it.each<[string, (before: SettlementView) => unknown, string?]>([
        ['has the landing', () => {}],
        ['is as far behind', (before) => vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => before)],
        ['is by its number', () => byNumber()],
        ['is by its number, and as far behind', (before) => byNumber(async () => before)],
        ['cannot be had', () => vi.spyOn(chain, 'settlementSnapshot').mockImplementation(noAnswer), 'Unavailable'],
      ])('when a read at one block %s', async (_what, endpoints, code = 'BudgetExhausted') => {
        const before = await blockNow();
        await land(600_000n);
        await restart();
        expect(seller.ledger.owed(id, 0)).toBe(0n);
        behind(before);
        endpoints(before);
        // 400,000 is left, though the balance says it is all there.
        expect(await all(300_000n, 300_000n)).toEqual([code, 'ok']);
      });
    });

    it.each(WAYS)('covers a call for all that is left, once the balance has every receipt, read %s', async (way) => {
      if (way === 'by number') byNumber();
      await land(600_000n);
      // What another service's call owes is of a budget of its own.
      const elsewhere = serve({ ...call(MOST), serviceId: B });
      await until(() => running.length === 1);
      running[0]!.end();
      expect(codeOf(await elsewhere)).toBe('ok');
      expect(await all(400_000n)).toEqual(['ok']);
      expect(await all(400_000n)).toEqual(['BudgetExhausted']);
    });

    it('counts one that is recorded as landed while the balance is read, whether that is from before it or after', async () => {
      const read = chain.budgetLeft.bind(chain);
      const reads = vi.spyOn(chain, 'budgetLeft');
      const landsDuring = (balance: 'before' | 'after') => reads.mockImplementationOnce(async (...args) => {
        const before = await read(...args);
        await land(200_000n);
        return balance === 'before' ? before : read(...args);
      });
      landsDuring('before');
      expect(await all(800_001n)).toEqual(['BudgetExhausted']);
      landsDuring('after');
      // Two landed by now, and 600,000 is left.
      expect(await all(600_000n)).toEqual(['ok']);
    });

    it.each([
      ['once when the balance that has it is read by its block\'s hash', 'by hash', 'ok'],
      ['as owed still when that is read by its block\'s number', 'by number', 'BudgetExhausted'],
    ] as const)('counts one that is on the chain but not recorded yet %s', async (_what, way, code) => {
      await land(300_000n);
      const before = await blockNow();
      const record = await landUnrecorded(300_000n);
      expect([await chain.budgetLeft(id, 0), seller.ledger.owed(id, 0)]).toEqual([400_000n, 300_000n]);
      behind(before);
      if (way === 'by number') byNumber();
      expect(await all(400_000n)).toEqual([code]);
      await record();
    });

    it('counts what a call cost that ends while the balance is read at one block', async () => {
      const before = await blockNow();
      await land(300_000n);
      // 1,000,000 left at that block, without the 300,000 that landed.
      behind(before);
      const backend = vi.spyOn(seller.services.get(A)!.connector, 'complete');
      let end!: () => void;
      backend.mockImplementationOnce(() => new Promise((resolve) => {
        end = () => resolve({ content: 'x', promptTokens: 19_992, completionTokens: 8 });
      }));
      const other = serve(call(300_000n));
      await until(() => end !== undefined);
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      const nonceWord = vi.fn(async (...of: Parameters<SettlementView['nonceWord']>) => {
        await answered;
        return before.nonceWord(...of);
      });
      vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => ({ ...before, nonceWord }));
      const ran = backend.mock.calls.length;
      const next = serve(call(600_000n));
      await until(() => nonceWord.mock.calls.length > 0);
      // The other call's receipt of 200,000 takes the place of the 300,000 it held.
      end();
      expect(codeOf(await other)).toBe('ok');
      expect(seller.ledger.owed(id, 0)).toBe(200_000n);
      answer();
      // 500,000 is left.
      expect(codeOf(await next)).toBe('BudgetExhausted');
      expect(backend).toHaveBeenCalledTimes(ran);
      expect(await all(500_000n)).toEqual(['ok']);
    });

    /** How often a balance was read by itself since, and how often one block was. */
    function counted(): () => number[] {
      const reads = [vi.spyOn(chain, 'budgetLeft'), vi.spyOn(chain, 'settlementSnapshot')];
      for (const read of reads) read.mockClear();
      return () => reads.map((read) => read.mock.calls.length);
    }

    it('is read once for a call that fits whether the balance has them or not, and at one block for one that may not', async () => {
      await land(200_000n);
      const reads = counted();
      // 800,000 is left, and may be 600,000 for all that a balance by itself says.
      expect(await all(300_000n, 300_000n)).toEqual(['ok', 'ok']);
      expect(reads()).toEqual([2, 0]);
      expect(seller.ledger.owed(id, 0)).toBe(2n * COST);
      expect(await all(600_000n - 2n * COST + PRICE)).toEqual(['ok']);
      expect(reads()).toEqual([3, 1]);
    });

    it('is read once when they are of other budgets: of another service, and of another buyer', async () => {
      const other = await fund(FUNDED, OTHER_BUYER);
      await land(200_000n, { serviceId: B });
      await land(200_000n, { subscriptionId: other });
      const reads = counted();
      expect(await all(FUNDED)).toEqual(['ok']);
      expect(reads()).toEqual([1, 0]);
    });

    it.each([['', false], [', also by a seller that started again since', true]])('is read once again ten minutes after they landed%s', async (_when, restarts) => {
      await land(200_000n);
      later(10 * 60 - 1);
      if (restarts) await sellWith();
      const reads = counted();
      expect(await all(800_000n)).toEqual(['ok']);
      expect(reads()).toEqual([1, 1]);
      later(1);
      expect(await all(800_000n - COST)).toEqual(['ok']);
      expect(reads()).toEqual([2, 1]);
    });

    /** The last moment at which a receipt that landed before is one that landed lately. */
    const almostLongAgo = () => later(10 * 60 - 1);

    it.each<[string, (before: SettlementView) => unknown]>([
      ['has the landing', () => {}],
      ['is as far behind', (before) => vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => before)],
    ])('is not spent twice where the landing is no longer a late one by the time the balance is there, and a read at one block %s', async (_what, endpoints) => {
      const before = await blockNow();
      await land(600_000n);
      almostLongAgo();
      endpoints(before);
      let asked = 0;
      vi.spyOn(chain, 'budgetLeft').mockImplementation(async (...of) => {
        if (++asked === 2) later(2);
        await until(() => asked === 2);
        return before.budgetLeft(...of);
      });
      expect(await all(300_000n, 300_000n)).toEqual(['BudgetExhausted', 'ok']);
    });

    it('covers a call for all that is left where the landing is no longer a late one by the time the balance is there', async () => {
      await land(600_000n);
      almostLongAgo();
      const read = chain.budgetLeft.bind(chain);
      vi.spyOn(chain, 'budgetLeft').mockImplementation(async (...of) => {
        later(2);
        return read(...of);
      });
      // That balance has it, or so the nonce shows at the block that is read next.
      expect(await all(400_000n)).toEqual(['ok']);
    });

    it('is not spent twice where the landing is no longer a late one by the time the read at one block is there', async () => {
      const before = await blockNow();
      await land(600_000n);
      almostLongAgo();
      behind(before);
      vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => {
        later(2);
        return before;
      });
      // 400,000 is left, though both balances say it is all there.
      expect(await all(500_000n)).toEqual(['BudgetExhausted']);
    });

    it('is asked for at one block together with the nonces there', async () => {
      await land(600_000n);
      const block = await blockNow();
      const asked = new Set<string>();
      const once = <A extends unknown[]>(what: string, read: (...of: A) => Promise<bigint>) => async (...of: A) => {
        asked.add(what);
        // The one is answered only when the other was asked for too.
        await until(() => asked.size === 2);
        return read(...of);
      };
      vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () =>
        ({ ...block, budgetLeft: once('balance', block.budgetLeft), nonceWord: once('nonces', block.nonceWord) }));
      expect(await all(400_000n)).toEqual(['ok']);
      expect(asked.size).toBe(2);
    });

    it('is not asked for again where a nonce shows a fork, though the balance failed before that nonce was asked for', async () => {
      const before = await blockNow();
      // In one more word than are read at once.
      for (let word = 0n; word < 5n; word++) await land(100_000n, { nonce: word << 8n });
      behind(before);
      let failed = false;
      let last: unknown;
      const looks = vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => ({
        ...before,
        budgetLeft: async () => {
          failed = true;
          return noAnswer();
        },
        nonceWord: async (_id, _seller, word) => {
          last = { word, failed };
          if (word === 4n) throw new SettlementForked('two blocks');
          // Of the first four, the last one's answer is the last to come.
          for (let i = 0n; i < word; i++) await settle();
          return 0n;
        },
      }));
      expect(await all(900_000n)).toEqual(['Unavailable']);
      expect(looks).toHaveBeenCalledOnce();
      expect(last).toEqual({ word: 4n, failed: true });
    });

    it('is not asked for again where a contract refuses the nonces, though the balance got no answer', async () => {
      await land(600_000n);
      const refused = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });
      const block = { ...await blockNow(), budgetLeft: noAnswer, nonceWord: async () => { throw refused; } };
      const looks = vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => block);
      expect(await all(400_000n)).toEqual(['Unavailable']);
      expect(looks).toHaveBeenCalledOnce();
    });

    it('is asked for at another block where it fails at the newest', async () => {
      await land(600_000n);
      const block = await blockNow();
      const looks = vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async (look) =>
        (look === 'older' ? block : { ...block, budgetLeft: noAnswer }));
      expect(await all(400_000n)).toEqual(['ok']);
      expect(looks.mock.calls).toEqual([['newest'], ['older']]);
    });

    it('is not known when the read at one block fails: the call is not served, and holds nothing', async () => {
      await land(600_000n);
      const broken = vi.spyOn(chain, 'settlementSnapshot').mockRejectedValue(new SettlementChanged('another block'));
      expect(await all(400_000n)).toEqual(['Unavailable']);
      expect(seller.ledger.owed(id, 0)).toBe(0n);
      broken.mockRestore();
      expect(await all(400_000n)).toEqual(['ok']);
    });

    describe('or are in a batch under way, which it may have already,', () => {
      it.each<[string, (before: SettlementView) => unknown, string]>([
        ['has the landing', () => {}, 'ok'],
        // That does not tell whether the balance by itself has the receipt, or another seller's: it is owed still.
        ['is of a block before it', (before) => vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => before), 'BudgetExhausted'],
        // Its nonce is no proof then: it is not recorded as landed.
        ['is by its number', () => byNumber(), 'BudgetExhausted'],
        // As by the balance itself. `Unavailable` would leave this seller out at the buyer for a while.
        ['cannot be had', () => vi.spyOn(chain, 'settlementSnapshot').mockImplementation(noAnswer), 'BudgetExhausted'],
      ])('covers one of two calls at once for all that is left, or neither, when a read at one block %s', async (_what, endpoints, code) => {
        const before = await blockNow();
        const record = await landUnrecorded(600_000n);
        expect([await chain.budgetLeft(id, 0), seller.ledger.owed(id, 0)]).toEqual([400_000n, 600_000n]);
        endpoints(before);
        expect(await all(400_000n, 400_000n)).toEqual(['BudgetExhausted', code]);
        await record();
      });

      it('covers a call where the landing is recorded while that is read, too', async () => {
        const record = await landUnrecorded(600_000n);
        const block = await blockNow();
        vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => {
          await record();
          return block;
        });
        expect(await all(400_000n)).toEqual(['ok']);
        expect(seller.ledger.owed(id, 0)).toBe(COST);
      });

      it('is asked for at one block only where that may tell', async () => {
        const record = await landUnrecorded(600_000n);
        const reads = counted();
        // More than is left, whether the balance has the receipt or not.
        expect(await all(400_000n + PRICE)).toEqual(['BudgetExhausted']);
        expect(reads()).toEqual([1, 0]);
        expect(await all(400_000n)).toEqual(['ok']);
        expect(reads()).toEqual([2, 1]);
        await record();
      });

      it('covers no more than before while the batch is not mined', async () => {
        await sendUnmined(600_000n);
        const reads = counted();
        expect(await all(400_000n + PRICE)).toEqual(['BudgetExhausted']);
        expect(reads()).toEqual([1, 1]);
        expect(await all(400_000n)).toEqual(['ok']);
        expect(reads()).toEqual([2, 1]);
      });
    });

    describe('beside those of another seller, which only the balance by itself has,', () => {
      let before: SettlementView;
      beforeEach(async () => {
        before = await blockNow();
        await land(200_000n);
      });
      /** The other's are 500,000, so 300,000 is there. A read at one block has all of it still. `meanwhile` ends before that does. */
      function readsAt(before: SettlementView, meanwhile: () => Promise<unknown> = async () => {}) {
        const read = chain.budgetLeft.bind(chain);
        vi.spyOn(chain, 'budgetLeft').mockImplementation(async (...of) => await read(...of) - 500_000n);
        let ended: Promise<unknown> | undefined;
        vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async () => {
          await (ended ??= meanwhile());
          return before;
        });
      }

      it('cover no more calls at once than that one does', async () => {
        readsAt(before);
        expect(await all(250_000n, 250_000n)).toEqual(['BudgetExhausted', 'ok']);
      });

      it('leave those of a batch under way owed, as long as that block does not have them', async () => {
        await sendUnmined(100_000n);
        readsAt(before);
        // 200,000 of the 300,000 is left, though for all that the seller knows its 100,000 may be in there already.
        expect(await all(250_000n)).toEqual(['BudgetExhausted']);
        expect(await all(200_000n)).toEqual(['ok']);
      });

      it.each<[string, () => Promise<() => Promise<unknown>>]>([
        ['waits for its batch', async () => {
          await spend(100_000n);
          return async () => {};
        }],
        ['lands meanwhile', async () => {
          await spend(100_000n);
          return async () => expect(await sendBatch()).toMatchObject({ sent: [expect.anything()] });
        }],
        ['is in a batch that another transaction turns out to have taken the place of', async () => {
          await sendUnmined(100_000n);
          return async () => {
            vi.spyOn(chain, 'getMinedNonce').mockResolvedValueOnce(1);
            await seller.lander.resolve();
            expect(seller.ledger.inState('served')).toHaveLength(1);
          };
        }],
        ['is of a call that ends meanwhile', async () => {
          let end!: () => void;
          vi.spyOn(seller.services.get(A)!.connector, 'complete').mockImplementationOnce(() => new Promise((resolve) => {
            end = () => resolve({ content: 'x', promptTokens: 9_992, completionTokens: 8 });
          }));
          const other = serve(call(100_000n));
          await until(() => end !== undefined);
          return async () => {
            end();
            expect(codeOf(await other)).toBe('ok');
          };
        }],
      ])('count beside one that not even that balance can have, as it %s', async (_what, begin) => {
        readsAt(before, await begin());
        // 200,000 of the 300,000 is left.
        expect(await all(150_000n, 150_000n)).toEqual(['BudgetExhausted', 'ok']);
        expect(seller.ledger.owed(id, 0)).toBeGreaterThanOrEqual(COST);
      });
    });

    describe('beside those of another seller, which only a look that then fails is told of,', () => {
      let before: SettlementView;
      beforeEach(async () => {
        before = await blockNow();
        await land(200_000n);
      });
      /** The other's are 100,000, and landed once the balance by itself was read. The look after this one is at a block without them. */
      function failing(how: Partial<SettlementView>, next = before) {
        const newest = blocksOf(chain);
        return vi.spyOn(chain, 'settlementSnapshot').mockImplementation(async (look) => {
          if (look === 'older') return next;
          const block = await newest(id, seller.gate.identityId);
          return { ...block, budgetLeft: async (...of) => await block.budgetLeft(...of) - 100_000n, ...how };
        });
      }
      const noNonces = { nonceWord: noAnswer };
      const notConfirmed = { verifyCanonical: noAnswer };

      it.each<[string, Partial<SettlementView>]>([
        ['its nonces get no answer', noNonces],
        ['its block is not confirmed', notConfirmed],
        ['its block is replaced', { verifyCanonical: async () => { throw new SettlementChanged('another block'); } }],
      ])('cover no more than that look was told, where %s', async (_why, how) => {
        const looks = failing(how);
        expect(await all(700_000n + PRICE)).toEqual(['BudgetExhausted']);
        expect(looks.mock.calls).toEqual([['newest'], ['older']]);
        expect(await all(700_000n)).toEqual(['ok']);
      });

      it.each<[string, () => Promise<unknown>, Partial<SettlementView>, 'has it'?]>([
        ['waits for its batch, as no block has it', () => spend(100_000n), noNonces],
        ['is in a batch that was not mined, as that look was told', () => sendUnmined(100_000n), notConfirmed],
        ['is in a batch that was mined, for all that the seller knows', () => landUnrecorded(100_000n), noNonces],
        ['was sent, though the ledger does not have it as that, as the next look is told', async () => {
          const submit = chain.submitReceiptBatch.bind(chain);
          vi.spyOn(chain, 'submitReceiptBatch').mockImplementationOnce(async (groups) => {
            await submit(groups);
            throw new Error('no answer');
          });
          expect(await send(100_000n)).toMatchObject({ sent: [] });
          expect(seller.ledger.inState('served')).toHaveLength(1);
        }, noNonces, 'has it'],
      ])('count beside one that %s', async (_what, begin, how, next) => {
        const end = await begin();
        failing(how, next && await blockNow());
        // With it, or once it has landed, that look's balance leaves 600,000.
        expect(await all(600_000n + PRICE)).toEqual(['BudgetExhausted']);
        expect(await all(600_000n)).toEqual(['ok']);
        if (typeof end === 'function') await end();
      });

      it('cover a call beside one whose batch was sent and mined just before that look, for all that the seller knows', async () => {
        await spend(100_000n);
        const looks = failing(noNonces);
        const look = looks.getMockImplementation()!;
        let end!: () => Promise<void>;
        looks.mockImplementationOnce(async (...at) => {
          end = await mineUnrecorded();
          return look(...at);
        });
        expect(await all(600_000n)).toEqual(['ok']);
        expect(looks.mock.calls).toEqual([['newest'], ['older']]);
        await end();
      });
    });
  });
});

describe('a nonce two calls ask for at once', () => {
  it.each([
    ['one', { maxUnits: 999n }],
    ['two', { serviceId: B }],
  ])('goes to the first alone, and to the second only if the first gave nothing to sign, on %s of its services', async (_services, other) => {
    await sellWith();
    const id = await fund(10n ** 6n);
    const claims = vi.spyOn(KeyedLock.prototype, 'run');
    /** Two calls with one nonce, once one runs and the other asked for it too. */
    const pair = async (nonce: bigint) => {
      const calls = [serve(requestFor(id, { nonce })), serve(requestFor(id, { nonce, ...other }))];
      await until(() => running.length === 1 && claims.mock.calls.filter(([key]) => key === `${id}:${nonce}`).length === 2);
      return calls;
    };
    const codes = async (calls: Promise<ServeResponse>[]) => (await Promise.all(calls)).map(codeOf).sort();
    const calls = await pair(0n);
    await settle();
    // The other waits for the one that runs, whatever places are free.
    expect([running.length, ran]).toEqual([1, 1]);
    running[0]!.end();
    expect([await codes(calls), ran]).toEqual([['NonceUsed', 'ok'], 1]);

    const again = await pair(1n);
    running[0]!.end(new UpstreamError('the backend answered 500'));
    expect(codeOf(await Promise.race(again))).toBe('UpstreamError');
    await until(() => running.length === 1);
    running[0]!.end();
    expect([await codes(again), ran]).toEqual([['UpstreamError', 'ok'], 3]);
  });
});
