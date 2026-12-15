// SPDX-License-Identifier: Apache-2.0
/**
 * What the node's agents read, against MockChainAdapter's marketplace with offers a stub reads in place of the
 * Marketplace Context Graph: what they may do (buy within the cap, call through the node with the key the operator
 * named, a renewing key's spending that of the running epoch) and the subscriptions' budgets; and the services on
 * offer with what the plan and the subscriptions hold.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, SERVICE_CLASS_INFERENCE, marketplaceChainOf, type MarketplaceChainAdapter, type MarketplaceDomain } from '@origintrail-official/dkg-chain';
import {
  AccessKeys,
  Buyer,
  BuyerStore,
  Gateway,
  Router,
  agentPurchasesOf,
  agentServicesView,
  agentStatusView,
  hashServiceOffer,
  parsePlan,
  serviceIdOf,
  type AgentSettings,
  type KeptReceipt,
  type ServiceOffer,
} from '../src/index.js';

const TRAC = 10n ** 18n;
const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL_A = 'urn:test:model:view-a';
const MODEL_B = 'urn:test:model:view-b';
const A = serviceIdOf(MODEL_A);
const B = serviceIdOf(MODEL_B);
const SELLER = 9n;
const ON: AgentSettings = { buying: true, maxSpendPerEpoch: 50n * TRAC, source: { kind: 'wallet' }, callKey: null };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let store: BuyerStore;
let buyer: Buyer;
let gateway: Gateway;
let epoch: number;
let domain: MarketplaceDomain;
let seller: ethers.HDNodeWallet;

const offer = (serviceId: string, pricePerUnit: bigint): ServiceOffer => {
  const unsigned = {
    seller: SELLER, serviceId, serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token' as const, model: serviceId === A ? MODEL_A : MODEL_B,
    provenance: 'upstream-claimed' as const, capacity: null, peerId: 'peer-9', pricePerUnit, priceEpoch: epoch,
    validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  };
  return { ...unsigned, signature: seller.signingKey.sign(hashServiceOffer(domain, unsigned)).serialized };
};

/** A call of `epoch` charged to `keyId`, accepted with a receipt worth `value`, as the gateway records it. */
const accepted = (keyId: string, value: bigint, epoch: number, nonce: number): KeptReceipt => {
  const subscriptionId = `0x${'0a'.repeat(32)}`;
  return {
    callId: `0x${String(nonce).padStart(64, '0')}`, epoch, subscriptionId, budgetIndex: 0, seller: String(SELLER), keyId,
    request: { subscriptionId, serviceId: A, seller: String(SELLER), nonce: String(nonce), pricePerUnit: '1', maxUnits: '100', maxValueWei: '100', issuedAt: 1, expiry: 2 },
    signature: '0x', receipt: { requestDigest: subscriptionId, resultCommitment: subscriptionId, units: String(value), valueWei: String(value), completedAt: 2 },
    receiptSignature: '0x', state: 'held',
  };
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-agent-views-'));
  mock = new MockChainAdapter('mock:31337', NODE.address);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  ({ epoch } = await chain.getEpochTimes());
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  seller = ethers.Wallet.createRandom();
  mock.seedIdentity(seller.address, SELLER);
  vi.spyOn(chain, 'isShardingTableMember').mockResolvedValue(true);
  const offers = [offer(A, 10n), offer(B, 5n)];
  store = new BuyerStore(dir);
  buyer = new Buyer({ chain, store, config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const router = new Router({ chain, offers: async () => offers, quote: async () => { throw new Error('not called'); } });
  gateway = new Gateway({ chain, buyerWallet: NODE.address, store, router, keys: new AccessKeys(dir), send: async () => { throw new Error('not called'); } });
  // The operator's subscription funds A this epoch.
  await buyer.fund({ epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: SERVICE_CLASS_INFERENCE, value: 5n * TRAC, maxPricePerUnit: 10n }] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('what agents may do', () => {
  it("shows the cap and what agents spent, the calls' key, and each budget's use, with its model", async () => {
    const { key } = await gateway.keys.make({ label: 'agent calls', budget: 3n * TRAC, services: null, rps: 5, expiresAt: null }, 1);
    const settings = { ...ON, callKey: key.keyId };
    const purchases = agentPurchasesOf(buyer);
    const ask = { serviceId: B, value: 2n * TRAC, epoch: 'next' as const, userAskedForRunningEpoch: false };
    await purchases.buy(gateway, settings, { ...ask, quoteId: (await purchases.quote(gateway, settings, ask)).quoteId });

    const status = await agentStatusView(buyer, gateway, settings);
    expect(status).toMatchObject({
      epoch,
      buying: {
        enabled: true, maxSpendPerEpoch: String(50n * TRAC), source: { kind: 'wallet' },
        spending: [{ epoch, spent: '0', left: String(50n * TRAC) }, { epoch: epoch + 1, spent: String(2n * TRAC), left: String(48n * TRAC) }],
      },
      calls: { enabled: true, keyId: key.keyId, label: 'agent calls', budget: String(3n * TRAC), spent: '0', reserved: '0', left: String(3n * TRAC), revoked: false },
    });
    expect(status.buying).not.toHaveProperty('refusal');
    expect(status.calls).not.toHaveProperty('refusal');
    expect(status.subscriptions.map((s) => s.epoch)).toEqual([epoch, epoch + 1]);
    expect(status.subscriptions[0]!.budgets).toEqual([expect.objectContaining({ serviceId: A, model: MODEL_A, value: String(5n * TRAC), used: '0', left: String(5n * TRAC) })]);
    expect(status.subscriptions[1]!.budgets).toEqual([expect.objectContaining({ serviceId: B, model: MODEL_B, value: String(2n * TRAC) })]);
  });

  it("shows a call key whose budget renews with the plan as the gateway counts it: what the running epoch's calls cost and what it has left", async () => {
    const { key } = await gateway.keys.make({ label: 'agent calls', budget: 100n, services: null, rps: 5, expiresAt: null, renewsWithPlan: true }, 1);
    // 70 spent in the epoch before, 10 in this one.
    await gateway.keys.ledger.recordAccepted(accepted(key.keyId, 70n, epoch - 1, 0), 2);
    await gateway.keys.ledger.recordAccepted(accepted(key.keyId, 10n, epoch, 1), 3);
    expect((await agentStatusView(buyer, gateway, { ...ON, callKey: key.keyId })).calls).toMatchObject({
      enabled: true, keyId: key.keyId, budget: '100', spent: '10', reserved: '0', left: '90',
    });
    expect(await gateway.keys.reserve(key.keyId, 90n, epoch)).toBe(true);
  });

  it('says what the operator must change while buying or calls are off', async () => {
    const off = await agentStatusView(buyer, gateway, { ...ON, buying: false });
    expect(off.buying.refusal).toMatch(/marketplace.agents.buying and marketplace.agents.maxSpendPerEpoch/);
    expect(off.calls).toEqual({ enabled: false, refusal: expect.stringMatching(/makes an access key \(dkg marketplace keys make\) and names its id in marketplace.agents.callKey/) });
    expect((await agentStatusView(buyer, gateway, { ...ON, callKey: 'dkgmk_00000000000000aa' })).calls)
      .toEqual({ enabled: false, keyId: 'dkgmk_00000000000000aa', refusal: expect.stringMatching(/no access key dkgmk_00000000000000aa on this node/) });
    const { key } = await gateway.keys.make({ label: 'gone', budget: TRAC, services: null, rps: 5, expiresAt: null }, 1);
    await gateway.keys.revoke(key.keyId, 2);
    expect((await agentStatusView(buyer, gateway, { ...ON, callKey: key.keyId })).calls)
      .toMatchObject({ enabled: false, revoked: true, refusal: expect.stringMatching(/was revoked/) });
  });
});

describe('the services on offer', () => {
  it('list each with its prices and sellers, and what the plan and the subscriptions hold of it', async () => {
    await store.writePlan(parsePlan({
      services: [{ serviceId: B, serviceClass: 'inference', value: String(4n * TRAC), maxPricePerUnit: '5' }],
      source: { kind: 'wallet' }, renew: true, renewUntilEpoch: epoch + 3,
    }));
    await buyer.fund({ epoch: epoch + 1, source: { kind: 'wallet' }, services: [{ serviceId: B, serviceClass: SERVICE_CLASS_INFERENCE, value: 4n * TRAC, maxPricePerUnit: 5n }] });
    const view = await agentServicesView(buyer, gateway, ON);
    expect(view).toMatchObject({ epoch, buying: true });
    const a = view.services.find((s) => s.serviceId === A)!;
    const b = view.services.find((s) => s.serviceId === B)!;
    expect(a).toMatchObject({
      model: MODEL_A, serviceClass: 'inference', unit: 'token', priceMin: '10', priceMax: '10',
      sellers: [{ seller: Number(SELLER), pricePerUnit: '10' }],
      plan: null, thisEpoch: { funded: true, left: String(5n * TRAC) }, nextEpoch: { funded: false },
    });
    expect(b).toMatchObject({
      model: MODEL_B, plan: { value: String(4n * TRAC), renew: true, renewUntilEpoch: epoch + 3 },
      thisEpoch: { funded: false }, nextEpoch: { funded: true, value: String(4n * TRAC) },
    });
    expect((await agentServicesView(buyer, gateway, ON, 'VIEW-B')).services.map((s) => s.serviceId)).toEqual([B]);
    expect((await agentServicesView(buyer, gateway, ON, 'nothing like it')).services).toEqual([]);
  });
});
