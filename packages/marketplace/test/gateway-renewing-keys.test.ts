// SPDX-License-Identifier: Apache-2.0
/**
 * A key whose budget renews with the plan, through the gateway against
 * MockChainAdapter with the real seller in the same process: the gateway
 * reserves a call against its key with the call's epoch, so a renewing key's
 * budget holds against what that epoch's calls cost, and a call past it is
 * refused as any key's is.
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
let chain: MarketplaceChainAdapter;
let gateway: Gateway;
let keys: AccessKeys;
let epoch: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-renewing-keys-'));
  const mock = new MockChainAdapter('mock:31337', NODE.address);
  mock.setMockACKSigner(NODE);
  chain = marketplaceChainOf(mock)!;
  await mock.ensureProfile();
  const buyer = new Buyer({ chain, store: new BuyerStore(join(dir, 'buyer')), config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  ({ epoch } = await chain.getEpochTimes());
  await buyer.fund({ epoch, source: { kind: 'wallet' }, services: [{ serviceId: serviceIdOf(MODEL), serviceClass: 1, value: 10n ** 6n, maxPricePerUnit: 100n }] });
  const seller = new Seller({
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
    router: new Router({ chain, offers: async () => [offer], quote: async (_peer, services) => seller.quote({ services }) }),
    send: async (_peer, payload) => encodeMessage(await seller.serve(decodeMessage(payload))),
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
    const reserve = vi.spyOn(keys, 'reserve');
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
});
