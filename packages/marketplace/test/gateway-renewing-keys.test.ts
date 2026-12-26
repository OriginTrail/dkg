// SPDX-License-Identifier: Apache-2.0
/**
 * A key whose budget renews with the plan, through the gateway against
 * MockChainAdapter with the real seller in the same process: the gateway
 * reserves a call against its key with the call's epoch, so a renewing key's
 * budget holds against what that epoch's calls cost, and a call past it is
 * refused as any key's is; and a call of an ended epoch whose cost is not
 * known yet holds its own epoch's budget, not the next one's, before the
 * gateway's tick, after it and after a restart, while the next epoch's own
 * such calls hold that epoch's.
 */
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
  landNowView,
  serviceIdOf,
  signServiceOffer,
  unitsBound,
  type AccessKey,
  type Connector,
} from '../src/index.js';

const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:renewing-keys';
const PRICE = 10n;
const CHAT = { model: MODEL, messages: [{ role: 'user', content: 'synthetic question' }], max_tokens: 20 };
const backend: Connector = { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 7, completionTokens: 5 }) };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let seller: Seller;
let gateway: Gateway;
let keys: AccessKeys;
let epoch: number;
/** Whether the seller's next answers are lost on their way back, the call served. */
let lost = false;
/** How far the router's clock runs ahead, in milliseconds. */
let skew = 0;

const fundEpoch = (e: number) => buyer.fund({ epoch: e, source: { kind: 'wallet' }, services: [{ serviceId: serviceIdOf(MODEL), serviceClass: 1, value: 10n ** 6n, maxPricePerUnit: 100n }] });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-renewing-keys-'));
  lost = false;
  skew = 0;
  mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  await mock.ensureProfile();
  buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  ({ epoch } = await chain.getEpochTimes());
  await fundEpoch(epoch);
  seller = new Seller({
    chain, dir: join(dir, 'seller'), signer: NODE.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{ model: MODEL, serviceId: serviceIdOf(MODEL), pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed' as const, connector: backend }],
  });
  await seller.load();
  await seller.tick();
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  const offer = await signServiceOffer(chain, NODE.address, domain, {
    seller: seller.gate.identityId, serviceId: serviceIdOf(MODEL), serviceClass: 1, unit: 'token', model: MODEL, provenance: 'upstream-claimed',
    capacity: null, peerId: 'seller-peer', pricePerUnit: PRICE, priceEpoch: epoch, validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  });
  keys = new AccessKeys(join(dir, 'buyer'));
  gateway = new Gateway({
    chain, buyerWallet: NODE.address, store: buyer.store, keys,
    router: new Router({ chain, offers: async () => [offer], quote: async (_peer, services) => seller.quote({ services }), clock: () => Date.now() + skew }),
    send: async (_peer, payload) => {
      const answer = await seller.serve(decodeMessage(payload));
      if (lost) throw new Error('the answer was lost');
      return encodeMessage(answer);
    },
    modelOf: async () => MODEL,
  });
  await gateway.load();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a key that renews with the plan, through the gateway', () => {
  it("is reserved against with the call's epoch, and holds its budget against that epoch's calls", async () => {
    const most = unitsBound(CHAT) * PRICE;
    // Room for one call at its most, not for a second after the first cost what it did.
    const key: AccessKey = (await keys.make({ label: 'agent', budget: most + 50n, services: null, rps: 1_000, expiresAt: null, renewsWithPlan: true }, 0)).key;
    const reserve = vi.spyOn(keys, 'reserveOrLack');
    expect((await gateway.chatCompletion({ key }, CHAT)).status).toBe(200);
    expect(reserve).toHaveBeenCalledWith(key.keyId, most, epoch);
    const [listed] = await keys.list(epoch);
    expect(BigInt(listed!.spent)).toBeGreaterThan(50n);
    const refused = await gateway.chatCompletion({ key }, CHAT);
    expect(refused.status).toBe(402);
    expect((refused.body as { error: { code: string } }).error.code).toBe('key_budget');
    // The next epoch's calls start from nothing.
    expect(await keys.reserve(key.keyId, most, epoch + 1)).toBe(true);
  });

  it("leaves a call of an ended epoch whose cost is not known yet out of the next epoch's budget, before the tick, after it and after a restart", async () => {
    const most = unitsBound(CHAT) * PRICE;
    const key: AccessKey = (await keys.make({ label: 'agent', budget: most, services: null, rps: 1_000, expiresAt: null, renewsWithPlan: true }, 0)).key;
    // The seller serves the call and its answer is lost: the call stays open, its key reserving its most, which fills this epoch.
    lost = true;
    expect((await gateway.chatCompletion({ key }, CHAT)).status).toBe(503);
    lost = false;
    expect(keys.reservedOf(key.keyId)).toBe(most);
    expect(await keys.reserve(key.keyId, 1n, epoch)).toBe(false);
    // Its receipt lands: the chain's time 31 seconds on, past the seller's margin for receipts just completed.
    const times = chain.getEpochTimes.bind(chain);
    const later = vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => ({ ...await times(), now: (await times()).now + 31 }));
    await landNowView(seller);
    later.mockRestore();
    // The next epoch starts, funded, and the router, which left the seller out for ten minutes, is eleven on.
    skew = 11 * 60_000;
    mock.__advanceEpoch();
    const next = epoch + 1;
    await fundEpoch(next);
    await seller.tick();
    const fits = async (k: AccessKeys) => {
      const fit = await k.reserve(key.keyId, most, next);
      if (fit) k.release(key.keyId, most);
      return fit;
    };
    // Before the gateway's tick, the new epoch's budget is whole.
    expect(await fits(keys)).toBe(true);
    // The tick finds the call landed: it holds its most until its epoch is made final, and the new epoch's budget stays whole.
    await gateway.tick();
    expect(keys.reservedOf(key.keyId)).toBe(most);
    expect(await fits(keys)).toBe(true);
    // So after a restart, which holds the call's most again.
    const restarted = new AccessKeys(join(dir, 'buyer'));
    expect(await fits(restarted)).toBe(true);
    expect(restarted.reservedOf(key.keyId)).toBe(most);
    // A call of the new epoch goes through, and the epoch's own calls still hold its budget.
    expect((await gateway.chatCompletion({ key }, CHAT)).status).toBe(200);
    const refused = await gateway.chatCompletion({ key }, CHAT);
    expect(refused.status).toBe(402);
    expect((refused.body as { error: { code: string } }).error.code).toBe('key_budget');
  });

  it("gives back at the tick what a call of an ended epoch that did not land held, and the new epoch's calls whose cost is not known still hold its budget", async () => {
    const most = unitsBound(CHAT) * PRICE;
    // Room for one call at its most in an epoch, not for two.
    const key: AccessKey = (await keys.make({ label: 'agent', budget: 2n * most - 1n, services: null, rps: 1_000, expiresAt: null, renewsWithPlan: true }, 0)).key;
    // The seller serves a call and its answer is lost: the call stays open, and it never lands.
    lost = true;
    expect((await gateway.chatCompletion({ key }, CHAT)).status).toBe(503);
    // The next epoch starts, funded, and the router is eleven minutes on; the gateway's tick finds the call did not land.
    skew = 11 * 60_000;
    mock.__advanceEpoch();
    const next = epoch + 1;
    await fundEpoch(next);
    await seller.tick();
    await gateway.tick();
    expect(keys.reservedOf(key.keyId)).toBe(0n);
    // A call of the new epoch whose answer is lost too holds its most of the new epoch's budget, which has no room for another.
    expect((await gateway.chatCompletion({ key }, CHAT)).status).toBe(503);
    lost = false;
    expect(keys.reservedOf(key.keyId)).toBe(most);
    expect(await keys.reserve(key.keyId, most, next)).toBe(false);
    expect((await keys.list(next))[0]).toMatchObject({ spent: '0', reserved: String(most) });
    // So after a restart.
    expect(await new AccessKeys(join(dir, 'buyer')).reserve(key.keyId, most, next)).toBe(false);
  });
});
