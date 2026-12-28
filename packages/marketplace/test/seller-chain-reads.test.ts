// SPDX-License-Identifier: Apache-2.0
/**
 * What the seller reads from chain for a call, against MockChainAdapter's
 * marketplace, on a clock the tests move: the chain's time is the last tick's
 * moved on by the host's clock, a call's signer is recovered before anything
 * is read, a subscription is read once and kept for its epoch (and an id with
 * none for a while), its budgets only once a call its session key signed names
 * it, and a peer may start only so many reads of subscriptions not kept.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { DEFAULT_LANDING } from '../src/landing.js';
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
  requestToWire,
  serviceIdOf,
  type Connector,
  type InferenceBody,
  type ServeResponse,
} from '../src/index.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const OTHER_KEY = new ethers.Wallet(`0x${'44'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const MODEL_A = 'urn:test:model:reads-a';
const MODEL_B = 'urn:test:model:reads-b';
const A = serviceIdOf(MODEL_A);
const B = serviceIdOf(MODEL_B);
const PRICE = 10n;
const BODY: InferenceBody = { messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 50 };
const BUYER_PEER = 'buyer-peer';
const STRANGER_PEER = 'stranger-peer';

let dir: string;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let seller: Seller;
let subscriptionId: string;
/** Seconds from the epoch's start: the chain's time and the host's clock both read it. */
let clock: number;
let startsAt: number;
let calls: number;

const connector: Connector = {
  kind: 'openai',
  async complete() {
    calls++;
    clock += 1;
    return { content: 'synthetic answer', promptTokens: 12, completionTokens: 8 };
  },
};

function requestFor(over: Partial<ServiceRequest> = {}): ServiceRequest {
  const now = startsAt + clock;
  return {
    subscriptionId, serviceId: A, seller: seller.gate.identityId, nonce: 0n, pricePerUnit: PRICE,
    maxUnits: 1_000n, maxValueWei: 10_000n, issuedAt: now, expiry: now + 600, ...over,
  };
}

function wire(request: ServiceRequest, key: ethers.Wallet = SESSION) {
  return { request: requestToWire(request), signature: signServiceRequest(key.privateKey, domain, request), body: BODY };
}

const codeOf = (r: ServeResponse) => (r.ok ? 'ok' : r.code);

/** Every chain read a call can make, counted from here on. */
function chainReads() {
  return {
    epochTimes: vi.spyOn(chain, 'getEpochTimes'),
    subscription: vi.spyOn(chain, 'getSubscription'),
    budgets: vi.spyOn(chain, 'getBudgets'),
    budgetLeft: vi.spyOn(chain, 'budgetLeft'),
    grantEnd: vi.spyOn(chain, 'grantEnd'),
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-reads-'));
  const mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  startsAt = (await chain.getEpochTimes()).startsAt;
  clock = 3_600;
  calls = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => (startsAt + clock) * 1_000);
  const { epoch } = await chain.getEpochTimes();
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: BUYER });
  subscriptionId = (await chain.fundFromWallet({
    epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash,
    budgets: [{ serviceId: A, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n ** 6n, maxPricePerUnit: 100n }],
  }, { from: BUYER })).subscriptionId;
  await startSeller();
});

async function startSeller(maxFaultDrops = DEFAULT_LANDING.maxFaultDrops) {
  seller = new Seller({
    landing: { ...DEFAULT_LANDING, maxFaultDrops },
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [MODEL_A, MODEL_B].map((model) => ({
      model, serviceId: serviceIdOf(model), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const, connector,
    })),
  });
  await seller.load();
  await seller.tick();
}
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a call that is not the subscription\'s', () => {
  it('reads nothing from chain when its signature is not a low-s signature', async () => {
    const reads = chainReads();
    const valid = wire(requestFor());
    // The same r, with an s above half the curve order: no key signed this.
    const highS = `${valid.signature.slice(0, 66)}${'7f'.padEnd(64, 'f')}`;
    expect(codeOf(await seller.serve({ ...valid, signature: highS }, STRANGER_PEER))).toBe('BadSignature');
    for (const read of Object.values(reads)) expect(read).not.toHaveBeenCalled();
  });

  it('signed by another key, reads the subscription once and its budgets never', async () => {
    const reads = chainReads();
    for (let nonce = 0n; nonce < 20n; nonce++) {
      expect(codeOf(await seller.serve(wire(requestFor({ nonce }), OTHER_KEY), STRANGER_PEER))).toBe('BadSignature');
    }
    expect(reads.subscription).toHaveBeenCalledTimes(1);
    expect(reads.epochTimes).not.toHaveBeenCalled();
    expect(reads.budgets).not.toHaveBeenCalled();
    expect(reads.budgetLeft).not.toHaveBeenCalled();
    expect(calls).toBe(0);
  });

  it('naming a subscription id with no subscription, reads it once while it is kept as missing', async () => {
    const reads = chainReads();
    const missing = `0x${'ab'.repeat(32)}`;
    for (let nonce = 0n; nonce < 10n; nonce++) {
      expect(codeOf(await seller.serve(wire(requestFor({ subscriptionId: missing, nonce })), STRANGER_PEER))).toBe('SubscriptionNotFound');
    }
    expect(reads.subscription).toHaveBeenCalledTimes(1);
    clock += 31;
    expect(codeOf(await seller.serve(wire(requestFor({ subscriptionId: missing, nonce: 10n })), STRANGER_PEER))).toBe('SubscriptionNotFound');
    expect(reads.subscription).toHaveBeenCalledTimes(2);
  });

  it('naming subscription ids not kept, starts only so many reads per peer', async () => {
    const reads = chainReads();
    const missing = (i: number) => ethers.zeroPadValue(ethers.toBeHex(i + 1), 32);
    const codes: string[] = [];
    for (let i = 0; i < 40; i++) {
      codes.push(codeOf(await seller.serve(wire(requestFor({ subscriptionId: missing(i) })), STRANGER_PEER)));
    }
    expect(reads.subscription).toHaveBeenCalledTimes(32);
    expect(codes.slice(0, 32).every((code) => code === 'SubscriptionNotFound')).toBe(true);
    // Refused without a read, as the seller's: retried later.
    expect(codes.slice(32).every((code) => code === 'Unavailable')).toBe(true);
    // This peer's allowance comes back with time, one read a second, and another peer has its own.
    clock += 3;
    for (let i = 40; i < 45; i++) await seller.serve(wire(requestFor({ subscriptionId: missing(i) })), STRANGER_PEER);
    expect(reads.subscription).toHaveBeenCalledTimes(32 + 3);
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('ok');
    expect(reads.subscription).toHaveBeenCalledTimes(32 + 3 + 1);
  });

  it('issued after the seller\'s time, reads the chain\'s time again only within its peer\'s allowance', async () => {
    const reads = chainReads();
    const far = startsAt + clock + 10_000;
    for (let nonce = 0n; nonce < 50n; nonce++) {
      const request = requestFor({ nonce, issuedAt: far, expiry: far + 600 });
      expect(codeOf(await seller.serve(wire(request, OTHER_KEY), STRANGER_PEER))).toBe('NotYetValid');
    }
    expect(reads.epochTimes).toHaveBeenCalledTimes(32);
    expect(reads.subscription).not.toHaveBeenCalled();
  });
});

describe('quotes', () => {
  it('read nothing from chain', async () => {
    const { epoch } = await chain.getEpochTimes();
    const reads = chainReads();
    for (let i = 0; i < 10; i++) {
      const quote = await seller.quote({ services: [A] });
      expect(quote).toMatchObject({ epoch, offers: [{ serviceId: A, available: true }] });
    }
    expect(reads.epochTimes).not.toHaveBeenCalled();
  });
});

describe('the buyer\'s calls', () => {
  it('replays only the exact original signed request to its peer after rotation and restart', async () => {
    const envelope = wire(requestFor());
    const stale = wire(requestFor({ nonce: 1n }));
    const answer = await seller.serve(envelope, BUYER_PEER);
    expect(codeOf(answer)).toBe('ok');
    const old = await chain.getMarketplaceContracts();
    domain = { ...domain, verifyingContract: ethers.Wallet.createRandom().address };
    vi.spyOn(chain, 'getMarketplaceContracts').mockResolvedValue({
      ...old, requestDomain: domain, queryInferenceStorage: domain.verifyingContract,
    });
    await seller.tick();
    for (const restart of [false, true]) {
      if (restart) await startSeller();
      expect(await seller.serve(envelope, BUYER_PEER)).toEqual(answer);
      expect(codeOf(await seller.serve(envelope, STRANGER_PEER))).toBe('NonceUsed');
      const altered = { ...envelope, request: { ...envelope.request, expiry: envelope.request.expiry + 1 } };
      expect(codeOf(await seller.serve(altered, BUYER_PEER))).toBe('BadSignature');
      expect(codeOf(await seller.serve({ ...envelope, signature: stale.signature }, BUYER_PEER))).toBe('BadSignature');
      expect(codeOf(await seller.serve(stale, BUYER_PEER))).toBe('BadSignature');
      expect(calls).toBe(1);
    }
    expect(codeOf(await seller.serve(wire(requestFor({ nonce: 1n })), BUYER_PEER))).toBe('ok');
    expect(calls).toBe(2);
  });

  it('drops the cached session key when the request domain changes', async () => {
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('ok');
    const key = new ethers.Wallet(ethers.hexlify(ethers.randomBytes(32)));
    const sub = await chain.getSubscription(subscriptionId);
    const old = await chain.getMarketplaceContracts();
    domain = { ...domain, verifyingContract: ethers.Wallet.createRandom().address };
    vi.spyOn(chain, 'getMarketplaceContracts').mockResolvedValue({
      ...old, requestDomain: domain, queryInferenceStorage: domain.verifyingContract,
    });
    vi.spyOn(chain, 'getSubscription').mockResolvedValue({ ...sub!, sessionKey: key.address });
    await seller.tick();
    expect(codeOf(await seller.serve(wire(requestFor({ nonce: 1n })), BUYER_PEER))).toBe('BadSignature');
    expect(codeOf(await seller.serve(wire(requestFor({ nonce: 2n }), key), BUYER_PEER))).toBe('ok');
  });

  it('read its subscription and budgets once', async () => {
    const reads = chainReads();
    for (let nonce = 0n; nonce < 3n; nonce++) {
      expect(codeOf(await seller.serve(wire(requestFor({ nonce })), BUYER_PEER))).toBe('ok');
    }
    expect(reads.subscription).toHaveBeenCalledTimes(1);
    expect(reads.budgets).toHaveBeenCalledTimes(1);
    expect(calls).toBe(3);
  });

  it('are served for a service a top-up added after the budgets were read', async () => {
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('ok');
    expect(codeOf(await seller.serve(wire(requestFor({ nonce: 1n, serviceId: B })), BUYER_PEER))).toBe('ServiceNotFunded');
    await chain.topUpFromWallet(subscriptionId, [{ serviceId: B, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n ** 6n, maxPricePerUnit: 100n }], ethers.ZeroHash, { from: BUYER });
    expect(codeOf(await seller.serve(wire(requestFor({ nonce: 2n, serviceId: B })), BUYER_PEER))).toBe('ok');
  });

  it('are refused near the epoch\'s end by the tick\'s time and the host\'s clock', async () => {
    const { endsAt } = await chain.getEpochTimes();
    const reads = chainReads();
    clock = endsAt - startsAt - 180;
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('EpochEnding');
    expect(reads.epochTimes).not.toHaveBeenCalled();
    expect(calls).toBe(0);
  });
});

describe('seller read ownership', () => {
  it.each([
    { maxFaultDrops: 1, refused: 1, state: 'refused' },
    { maxFaultDrops: 0, refused: 0, state: 'served' },
  ])('refreshes the key and budgets after a stale signature with maxFaultDrops=$maxFaultDrops',
    async ({ maxFaultDrops, refused, state }) => {
      await startSeller(maxFaultDrops);
      // A latest-block read saw the old funding. The mock chain settles under the replacement key.
      const current = (await chain.getSubscription(subscriptionId))!;
      const reads = chainReads();
      reads.subscription.mockResolvedValueOnce({ ...current, sessionKey: OTHER_KEY.address });
      const first = requestFor();
      const digest = hashServiceRequest(domain, first);
      expect(codeOf(await seller.serve(wire(first, OTHER_KEY), BUYER_PEER))).toBe('ok');
      expect(seller.ledger.stateOf(digest)).toBe('served');
      clock += seller.landing.completedMarginSeconds + 1;
      expect(await seller.landNow()).toMatchObject({ refused, sent: [] });
      expect(seller.ledger.stateOf(digest)).toBe(state);
      expect(codeOf(await seller.serve(wire(requestFor({ nonce: 1n }), OTHER_KEY), BUYER_PEER))).toBe('BadSignature');
      expect(codeOf(await seller.serve(wire(requestFor({ nonce: 2n })), BUYER_PEER))).toBe('ok');
      expect(reads.subscription).toHaveBeenCalledTimes(2);
      expect(reads.budgets).toHaveBeenCalledTimes(2);
      expect(calls).toBe(2);
      expect(seller.ledger.stateOf(digest)).toBe(state);
    });

  it('stops a call blocked on its balance when settlement invalidates the session', async () => {
    const current = (await chain.getSubscription(subscriptionId))!;
    const reads = chainReads();
    reads.subscription.mockResolvedValueOnce({ ...current, sessionKey: OTHER_KEY.address });
    expect(codeOf(await seller.serve(wire(requestFor(), OTHER_KEY), BUYER_PEER))).toBe('ok');
    clock += seller.landing.completedMarginSeconds + 1;
    const paused = Promise.withResolvers<void>();
    const balance = Promise.withResolvers<bigint>();
    reads.budgetLeft.mockImplementationOnce(async () => { paused.resolve(); return balance.promise; });
    const waiting = seller.serve(wire(requestFor({ nonce: 1n }), OTHER_KEY), BUYER_PEER);
    await paused.promise;
    try {
      expect(await seller.landNow()).toMatchObject({ refused: 1 });
    } finally { balance.resolve(1_000_000n); }
    expect(codeOf(await waiting)).toBe('Unavailable');
    expect(calls).toBe(1);
  });

  it('bounds eight overlapping reads across peers, shares a slot by id and recovers after refusal', async () => {
    const gate = Promise.withResolvers<void>();
    const reads = chainReads();
    reads.subscription.mockImplementation(async () => { await gate.promise; return null; });
    const ask = (id: number, peer: string) => seller.serve(wire(requestFor({
      subscriptionId: ethers.zeroPadValue(ethers.toBeHex(id), 32),
    })), peer).then(codeOf);
    const pending = Array.from({ length: 8 }, (_, i) => ask(i + 1, 'peer-' + i));
    const shared = ask(1, 'another');
    try {
      expect(await ask(9, 'ninth')).toBe('Unavailable');
      expect(reads.subscription).toHaveBeenCalledTimes(8);
    } finally { gate.resolve(); }
    expect(await Promise.all([...pending, shared])).toEqual(Array(9).fill('SubscriptionNotFound'));
    expect(await ask(9, 'ninth')).toBe('SubscriptionNotFound');
    expect(reads.subscription).toHaveBeenCalledTimes(9);
  });

  it('releases a failed read for a later request even when the adapter throws synchronously', async () => {
    const reads = chainReads();
    reads.subscription.mockImplementationOnce(() => { throw new Error('read failed'); });
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('Unavailable');
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('ok');
    expect(reads.subscription).toHaveBeenCalledTimes(2);
  });
});

describe('seller reads across reverted batches', () => {
  async function broadcast(immediate: boolean) {
    clock += seller.landing.completedMarginSeconds + 1;
    const submit = vi.spyOn(chain, 'submitReceiptBatch').mockImplementationOnce(async (_groups, opts) => {
      await opts!.onBroadcast!({ txHash: ethers.id('submitted'), wallet: SELLER.address, signedTx: ethers.id('signed') });
      if (immediate) throw Object.assign(new Error('reverted'), { receipt: { status: 0 } });
      throw new Error('still pending');
    });
    expect(await seller.landNow()).toMatchObject({ waiting: !immediate });
    return submit.mock.calls[0]![0];
  }

  it.each([true, false])('refreshes keys and caps for every subscription in a reverted batch, immediate=%s', async immediate => {
    const second = ethers.getAddress('0x' + 'b2'.repeat(20));
    await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: second });
    const other = await chain.fundFromWallet({
      epoch: (await chain.getEpochTimes()).epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash,
      budgets: [{ serviceId: A, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n ** 6n, maxPricePerUnit: 100n }],
    }, { from: second });
    const ids = [subscriptionId, other.subscriptionId];
    const get = chain.getSubscription.bind(chain);
    const budgets = chain.getBudgets.bind(chain);
    const reads = chainReads();
    for (const id of ids) {
      expect(codeOf(await seller.serve(wire(requestFor({ subscriptionId: id })), BUYER_PEER))).toBe('ok');
    }
    expect(await broadcast(immediate)).toHaveLength(2);
    if (!immediate) {
      // An unknown outcome is not a refusal.
      expect(codeOf(await seller.serve(wire(requestFor({ nonce: 1n }), OTHER_KEY), BUYER_PEER))).toBe('BadSignature');
      expect(reads.subscription).toHaveBeenCalledTimes(2);
      vi.spyOn(chain, 'getReceiptBatchOutcome').mockResolvedValueOnce({ reverted: true });
      await seller.lander.resolve();
    }
    reads.subscription.mockImplementation(async id => ({ ...(await get(id))!, sessionKey: OTHER_KEY.address }));
    reads.budgets.mockImplementation(async id => (await budgets(id)).map(b => ({ ...b, maxPricePerUnit: 1n })));
    for (const id of ids) {
      const request = requestFor({ subscriptionId: id, nonce: 2n });
      expect(codeOf(await seller.serve(wire(request), BUYER_PEER))).toBe('BadSignature');
      expect(codeOf(await seller.serve(wire(request, OTHER_KEY), BUYER_PEER))).toBe('PriceOverCap');
    }
    expect(reads.subscription).toHaveBeenCalledTimes(4);
    expect(reads.budgets).toHaveBeenCalledTimes(4);
    expect(calls).toBe(2);
  });

  // A restart preserves the pending batch but begins with empty read caches.
  async function pendingOnRestart() {
    expect(codeOf(await seller.serve(wire(requestFor()), BUYER_PEER))).toBe('ok');
    await broadcast(false);
    const outcome = vi.spyOn(chain, 'getReceiptBatchOutcome').mockResolvedValue(null);
    await startSeller();
    expect(seller.ledger.pendingBatches()).toHaveLength(1);
    return async () => {
      outcome.mockResolvedValueOnce({ reverted: true });
      await seller.lander.resolve();
      expect(seller.ledger.pendingBatches()).toHaveLength(0);
    };
  }

  it('an obsolete subscription read cannot replace the cache or detach the shared replacement read', async () => {
    const revert = await pendingOnRestart();
    const current = (await chain.getSubscription(subscriptionId))!;
    const reads = chainReads();
    const old = Promise.withResolvers<typeof current>();
    const fresh = Promise.withResolvers<typeof current>();
    reads.subscription.mockImplementationOnce(() => old.promise).mockImplementationOnce(() => fresh.promise);
    const ask = (nonce: bigint, key = SESSION) => seller.serve(wire(requestFor({ nonce }), key), BUYER_PEER).then(codeOf);
    const before = ask(1n, OTHER_KEY);
    await vi.waitFor(() => expect(reads.subscription).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await revert();
    const replacement = ask(2n);
    await vi.waitFor(() => expect(reads.subscription).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    old.resolve({ ...current, sessionKey: OTHER_KEY.address });
    expect(await before).toBe('Unavailable');
    const shared = ask(3n, OTHER_KEY);
    fresh.resolve(current);
    expect(await replacement).toBe('ok');
    expect(await shared).toBe('BadSignature');
    expect(await ask(4n, OTHER_KEY)).toBe('BadSignature');
    expect(reads.subscription).toHaveBeenCalledTimes(2);
  });

  it('late budgets cannot overwrite a replacement price cap even if the adapter reuses the subscription object', async () => {
    const revert = await pendingOnRestart();
    const current = (await chain.getSubscription(subscriptionId))!;
    const oldBudgets = await chain.getBudgets(subscriptionId);
    const reads = chainReads();
    reads.subscription.mockResolvedValue(current);
    const delayed = Promise.withResolvers<typeof oldBudgets>();
    reads.budgets.mockImplementationOnce(() => delayed.promise)
      .mockResolvedValue(oldBudgets.map(b => ({ ...b, maxPricePerUnit: 1n })));
    const ask = (nonce: bigint) => seller.serve(wire(requestFor({ nonce })), BUYER_PEER).then(codeOf);
    const before = ask(1n);
    await vi.waitFor(() => expect(reads.budgets).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await revert();
    expect(await ask(2n)).toBe('PriceOverCap');
    delayed.resolve(oldBudgets);
    expect(await before).toBe('Unavailable');
    expect(await ask(3n)).toBe('PriceOverCap');
    expect(reads.budgets).toHaveBeenCalledTimes(2);
    expect(calls).toBe(1);
  });
});
