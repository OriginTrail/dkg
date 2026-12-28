// SPDX-License-Identifier: Apache-2.0
/**
 * Purchases by the node's agents against MockChainAdapter's marketplace, with offers a stub reads in place of the
 * Marketplace Context Graph: the operator's settings, a purchase read from the wire, a quote that sends nothing, and
 * a purchase that funds or adds to the one epoch it names, never the plan, within the operator's cap, the running
 * epoch only when the user asked for it, once per idempotency key.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter, SERVICE_CLASS_INFERENCE, marketplaceChainOf, subscriptionIdOf, type EpochTimes, type MarketplaceChainAdapter, type MarketplaceDomain,
} from '@origintrail-official/dkg-chain';
import {
  AGENT_PURCHASES_FILE,
  AccessKeys,
  AgentPurchases,
  AgentRefusal,
  BASE_CAPPED,
  Buyer,
  BuyerStore,
  Gateway,
  MarketplaceRefusal,
  PlanError,
  Router,
  agentPurchasesOf,
  agentRefusalOf,
  hashServiceOffer,
  parseAgentOrder,
  parseAgentPurchase,
  resolveAgentSettings,
  serviceIdOf,
  type AgentPurchaseRequest,
  type AgentSettings,
  type ServiceOffer,
} from '../src/index.js';

const TRAC = 10n ** 18n;
const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL_A = 'urn:test:model:agent-a';
const MODEL_B = 'urn:test:model:agent-b';
const A = serviceIdOf(MODEL_A);
const B = serviceIdOf(MODEL_B);
const SELLER = 9n;
const CHEAP = 11n;
const ON: AgentSettings = { buying: true, maxSpendPerEpoch: 50n * TRAC, source: { kind: 'wallet' }, callKey: null };
const OFF: AgentSettings = { ...ON, buying: false, maxSpendPerEpoch: 0n };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let store: BuyerStore;
let buyer: Buyer;
let gateway: Gateway;
let epoch: number;
let domain: MarketplaceDomain;
let wallets: Map<bigint, ethers.HDNodeWallet>;

const offer = (seller: bigint, serviceId: string, pricePerUnit: bigint): ServiceOffer => {
  const unsigned = {
    seller, serviceId, serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token' as const, model: serviceId === A ? MODEL_A : MODEL_B,
    provenance: 'upstream-claimed' as const, capacity: null, peerId: `peer-${seller}`, pricePerUnit, priceEpoch: epoch,
    validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  };
  return { ...unsigned, signature: wallets.get(seller)!.signingKey.sign(hashServiceOffer(domain, unsigned)).serialized };
};

const ask = (extra: Partial<AgentPurchaseRequest> = {}): AgentPurchaseRequest =>
  ({ serviceId: A, value: 10n * TRAC, epoch: 'next', userAskedForRunningEpoch: false, ...extra });

async function refused(promise: Promise<unknown>): Promise<AgentRefusal> {
  const err = await promise.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(AgentRefusal);
  return err as AgentRefusal;
}

/** What the operator funds outside the agents: a subscription for `at`, from the wallet. */
const operatorFunds = (at: number, serviceId: string, maxPricePerUnit = 100n) =>
  buyer.fund({ epoch: at, source: { kind: 'wallet' }, services: [{ serviceId, serviceClass: SERVICE_CLASS_INFERENCE, value: 5n * TRAC, maxPricePerUnit }] });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-agent-purchases-'));
  mock = new MockChainAdapter('mock:31337', NODE.address);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  ({ epoch } = await chain.getEpochTimes());
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  wallets = new Map([SELLER, CHEAP].map((id) => [id, ethers.Wallet.createRandom()]));
  for (const [id, wallet] of wallets) mock.seedIdentity(wallet.address, id);
  vi.spyOn(chain, 'isShardingTableMember').mockResolvedValue(true);
  const offers = [offer(SELLER, A, 10n), offer(CHEAP, A, 8n), offer(SELLER, B, 5n)];
  store = new BuyerStore(dir);
  buyer = new Buyer({ chain, store, config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  const router = new Router({ chain, offers: async () => offers, quote: async () => { throw new Error('not called'); } });
  gateway = new Gateway({ chain, buyerWallet: NODE.address, store, router, keys: new AccessKeys(dir), send: async () => { throw new Error('not called'); } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the operator's settings", () => {
  it('leave buying and calls off by default, and read what the operator set', () => {
    expect(resolveAgentSettings(undefined)).toEqual({ buying: false, maxSpendPerEpoch: 0n, source: { kind: 'wallet' }, callKey: null });
    expect(resolveAgentSettings({ agents: { buying: true, maxSpendPerEpoch: '5', source: { kind: 'account', accountId: '7' }, callKey: 'dkgmk_0123456789abcdef' } }))
      .toEqual({ buying: true, maxSpendPerEpoch: 5n, source: { kind: 'account', accountId: 7n }, callKey: 'dkgmk_0123456789abcdef' });
  });

  it('refuse a setting the node cannot use, naming it and saying how to fix it', () => {
    const invalid = (agents: unknown) => {
      try {
        resolveAgentSettings({ agents } as never);
      } catch (err) {
        expect(err).toBeInstanceOf(AgentRefusal);
        expect((err as AgentRefusal).code).toBe('AgentSettingsInvalid');
        return (err as AgentRefusal).detail;
      }
      throw new Error('accepted');
    };
    expect(invalid({ buying: true })).toMatch(/maxSpendPerEpoch, in TRAC wei, is required while buying is on; fix it in the node's config, then restart/);
    expect(invalid({ buying: 'yes' })).toMatch(/buying must be true or false/);
    expect(invalid({ maxSpendPerEpoch: '1.5' })).toMatch(/maxSpendPerEpoch must be a decimal string of wei/);
    expect(invalid({ callKey: 'a secret' })).toMatch(/callKey must be the id of an access key/);
    expect(invalid({ source: { kind: 'card' } })).toMatch(/source must be/);
  });
});

describe('a purchase read from the wire', () => {
  it('takes a service by id or model, the amount once, and the next epoch by default', () => {
    expect(parseAgentPurchase({ service: MODEL_A, valueTrac: '2.5' })).toEqual({ serviceId: A, value: 25n * TRAC / 10n, epoch: 'next', userAskedForRunningEpoch: false });
    expect(parseAgentPurchase({ service: B.toUpperCase().replace('0X', '0x'), value: '7', epoch: 'current', userAskedForRunningEpoch: true }))
      .toEqual({ serviceId: B, value: 7n, epoch: 'current', userAskedForRunningEpoch: true });
    expect(parseAgentPurchase({ service: MODEL_A, value: '7', epoch: '42' }).epoch).toBe(42);
    for (const body of [
      { service: MODEL_A, value: '7', valueTrac: '1' }, { service: MODEL_A }, { service: '', value: '7' },
      { service: MODEL_A, valueTrac: '1e3' }, { service: MODEL_A, value: '7', epoch: 'last' },
      { service: MODEL_A, value: '7', userAskedForRunningEpoch: 'yes' }, [],
    ]) expect(() => parseAgentPurchase(body)).toThrow(PlanError);
  });

  it('needs the quote it buys, and a key of letters, digits or ._:- when it names one', () => {
    expect(() => parseAgentOrder({ service: MODEL_A, value: '7' })).toThrow(/ask for a quote first/);
    const quoteId = 'ab'.repeat(32);
    expect(parseAgentOrder({ service: MODEL_A, value: '7', quoteId, idempotencyKey: 'k-1' })).toMatchObject({ quoteId, idempotencyKey: 'k-1' });
    expect(() => parseAgentOrder({ service: MODEL_A, value: '7', quoteId, idempotencyKey: 'a key' })).toThrow(PlanError);
  });
});

describe('a quote', () => {
  it('names the next epoch by default, what it costs and that the money goes to its pool, and sends nothing', async () => {
    const sends = (['fundFromWallet', 'topUpFromWallet', 'approveServiceSubscriptionsWallet'] as const).map((name) => vi.spyOn(chain, name));
    const quote = await agentPurchasesOf(buyer).quote(gateway, ON, ask());
    expect(quote).toMatchObject({
      epoch: epoch + 1, running: false, kind: 'fund', subscriptionId: subscriptionIdOf(NODE.address, epoch + 1), serviceId: A,
      model: MODEL_A, serviceClass: 'inference',
      // The highest price a seller offers: any of them can serve the budget.
      maxPricePerUnit: '10',
      sellers: [{ seller: Number(CHEAP), pricePerUnit: '8' }, { seller: Number(SELLER), pricePerUnit: '10' }],
      budgetBefore: '0', value: String(10n * TRAC), cost: String(10n * TRAC), valueTrac: '10.0', costTrac: '10.0',
      source: { kind: 'wallet' }, agentSpending: { maxSpendPerEpoch: String(50n * TRAC), spent: '0', left: String(50n * TRAC) },
    });
    expect(quote.refusal).toBeUndefined();
    expect(quote.notice).toContain(`It costs 10.0 TRAC, paid from the buyer wallet ${NODE.address}`);
    expect(quote.notice).toContain(`The money goes to epoch ${epoch + 1}'s service pool when it is sent, and is not refunded`);
    expect(quote.notice).toContain(`It buys epoch ${epoch + 1} only, and does not renew`);
    expect((await agentPurchasesOf(buyer).quote(gateway, ON, ask())).quoteId).toBe(quote.quoteId);
    for (const send of sends) expect(send).not.toHaveBeenCalled();
  });

  it('says what the operator must change while buying is off', async () => {
    const quote = await agentPurchasesOf(buyer).quote(gateway, OFF, ask());
    expect(quote.refusal).toEqual({ code: 'AgentBuyingOff', args: [], detail: expect.stringContaining('marketplace.agents.buying and marketplace.agents.maxSpendPerEpoch') });
  });

  it('refuses an epoch the node cannot buy, and a service no seller offers', async () => {
    const purchases = agentPurchasesOf(buyer);
    expect((await refused(purchases.quote(gateway, ON, ask({ epoch: epoch + 2 })))).code).toBe('EpochNotOpen');
    const none = await refused(purchases.quote(gateway, ON, ask({ serviceId: serviceIdOf('urn:test:model:none') })));
    expect(none.code).toBe('ServiceNotOffered');
    expect(none.detail).toMatch(/find the services on offer/);
  });
});

describe('a purchase', () => {
  it('funds the next epoch once, never writes the plan, and leaves the renewal job nothing to pay', async () => {
    const send = vi.spyOn(chain, 'fundFromWallet');
    const purchases = agentPurchasesOf(buyer);
    const { quoteId } = await purchases.quote(gateway, ON, ask());
    const bought = await purchases.buy(gateway, ON, { ...ask(), quoteId });
    expect(bought).toMatchObject({ idempotencyKey: quoteId, repeated: false, epoch: epoch + 1, kind: 'fund', serviceId: A, cost: String(10n * TRAC) });
    expect(bought.txHash).toMatch(/^0x/);
    expect(bought.notice).toContain(`went to epoch ${epoch + 1}'s service pool and is not refunded`);
    const subscriptionId = subscriptionIdOf(NODE.address, epoch + 1);
    expect(await chain.getBudgets(subscriptionId)).toEqual([{ serviceId: A, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n * TRAC, maxPricePerUnit: 10n }]);
    expect(await store.readPlan()).toBeNull();
    await buyer.tick();
    // A repeat is the first answer.
    expect(await purchases.buy(gateway, ON, { ...ask(), quoteId })).toEqual({ ...bought, repeated: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await purchases.spentOn(epoch + 1)).toBe(10n * TRAC);
    await expect(readFile(join(dir, 'plan.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it("adds to the subscription the epoch has, under a key of its own in the buyer's top-up journal", async () => {
    await operatorFunds(epoch + 1, B);
    const purchases = agentPurchasesOf(buyer);
    const quote = await purchases.quote(gateway, ON, ask());
    expect(quote).toMatchObject({ kind: 'top-up', budgetBefore: '0' });
    expect(quote.notice).toContain(`adds 10.0 TRAC for ${MODEL_A} to this node's subscription for epoch ${epoch + 1}`);
    const topUp = vi.spyOn(chain, 'topUpFromWallet');
    expect(await purchases.buy(gateway, ON, { ...ask(), quoteId: quote.quoteId })).toMatchObject({ kind: 'top-up', repeated: false });
    expect(topUp).toHaveBeenCalledTimes(1);
    expect((await chain.getBudgets(subscriptionIdOf(NODE.address, epoch + 1))).map((b) => b.serviceId).sort()).toEqual([A, B].sort());
    // A key the node API's callers cannot name: theirs start with a letter or a digit.
    expect(await readFile(join(dir, 'top-ups.jsonl'), 'utf8')).toContain(`"key":"_agent:${quote.quoteId}"`);
  });

  it('is refused while buying is off, and sends nothing', async () => {
    const send = vi.spyOn(chain, 'fundFromWallet');
    const { quoteId } = await agentPurchasesOf(buyer).quote(gateway, ON, ask());
    expect((await refused(agentPurchasesOf(buyer).buy(gateway, OFF, { ...ask(), quoteId }))).code).toBe('AgentBuyingOff');
    expect(send).not.toHaveBeenCalled();
  });

  it("is refused past the operator's cap, two purchases at once included", async () => {
    const settings = { ...ON, maxSpendPerEpoch: 15n * TRAC };
    const purchases = agentPurchasesOf(buyer);
    const a = await purchases.quote(gateway, settings, ask());
    const b = await purchases.quote(gateway, settings, ask({ serviceId: B }));
    expect([a.refusal, b.refusal]).toEqual([undefined, undefined]);
    const results = await Promise.allSettled([
      purchases.buy(gateway, settings, { ...ask(), quoteId: a.quoteId }),
      purchases.buy(gateway, settings, { ...ask({ serviceId: B }), quoteId: b.quoteId }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    const over = (results[1] as PromiseRejectedResult).reason as AgentRefusal;
    expect(over.code).toBe('AgentSpendCapReached');
    expect(over.detail).toMatch(/agents may spend 15.0 TRAC on epoch \d+, have spent 10.0 TRAC, and this costs 10.0 TRAC; buy at most 5.0 TRAC, or the node operator raises marketplace.agents.maxSpendPerEpoch/);
    expect(await purchases.spentOn(epoch + 1)).toBe(10n * TRAC);
  });

  it('pays for the running epoch only when the user asked for it, and not near its end', async () => {
    const send = vi.spyOn(chain, 'fundFromWallet');
    const purchases = agentPurchasesOf(buyer);
    const unasked = await purchases.quote(gateway, ON, ask({ epoch: 'current' }));
    expect(unasked.refusal?.code).toBe('RunningEpochNotAsked');
    expect(unasked.refusal?.detail).toMatch(new RegExp(`userAskedForRunningEpoch, or buy the next epoch \\(${epoch + 1}\\)`));
    expect((await refused(purchases.buy(gateway, ON, { ...ask({ epoch: 'current' }), quoteId: unasked.quoteId }))).code).toBe('RunningEpochNotAsked');
    // The epoch named by its number is running too.
    expect((await purchases.quote(gateway, ON, ask({ epoch }))).refusal?.code).toBe('RunningEpochNotAsked');
    expect(send).not.toHaveBeenCalled();

    const times = await chain.getEpochTimes();
    const late = vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, now: times.endsAt - 600 });
    expect((await purchases.quote(gateway, ON, ask({ epoch: 'current', userAskedForRunningEpoch: true }))).refusal?.code).toBe('EpochEnding');
    late.mockRestore();

    const asked = ask({ epoch: 'current', userAskedForRunningEpoch: true });
    const quote = await purchases.quote(gateway, ON, asked);
    expect(quote).toMatchObject({ epoch, running: true });
    expect(quote.refusal).toBeUndefined();
    expect(quote.notice).toContain(`Epoch ${epoch} is running now`);
    expect(await purchases.buy(gateway, ON, { ...asked, quoteId: quote.quoteId })).toMatchObject({ epoch, kind: 'fund' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is refused when what it would send changed since its quote, with the new quote', async () => {
    const purchases = agentPurchasesOf(buyer);
    const { quoteId } = await purchases.quote(gateway, ON, ask());
    await operatorFunds(epoch + 1, B);
    const topUp = vi.spyOn(chain, 'topUpFromWallet');
    const changed = await refused(purchases.buy(gateway, ON, { ...ask(), quoteId }));
    expect(changed.code).toBe('QuoteChanged');
    expect(changed.quote).toMatchObject({ kind: 'top-up' });
    expect(changed.quote!.quoteId).not.toBe(quoteId);
    expect(topUp).not.toHaveBeenCalled();
  });

  it('answers a repeat whose answer was lost from what the chain shows, and never sends it again', async () => {
    const send = chain.fundFromWallet.bind(chain);
    const funds = vi.spyOn(chain, 'fundFromWallet').mockImplementationOnce(async (funding, opts) => {
      await send(funding, opts);
      throw new Error('socket hang up');
    });
    const purchases = agentPurchasesOf(buyer);
    const { quoteId } = await purchases.quote(gateway, ON, ask());
    await expect(purchases.buy(gateway, ON, { ...ask(), quoteId })).rejects.toThrow('socket hang up');
    expect(await purchases.spentOn(epoch + 1)).toBe(10n * TRAC);
    // A new process reads the same records.
    expect(await new AgentPurchases(buyer).buy(gateway, ON, { ...ask(), quoteId })).toMatchObject({ repeated: true, txHash: null, blockNumber: null, kind: 'fund' });
    expect(funds).toHaveBeenCalledTimes(1);
    expect((await refused(purchases.buy(gateway, ON, { ...ask({ serviceId: B }), quoteId }))).code).toBe('IdempotencyKeyReused');
  });

  it('keeps a purchase whose outcome is not known against the cap, and frees one refused before it went', async () => {
    const send = chain.fundFromWallet.bind(chain);
    const purchases = agentPurchasesOf(buyer);
    const { quoteId } = await purchases.quote(gateway, ON, ask());
    const sends = vi.spyOn(chain, 'fundFromWallet').mockRejectedValueOnce(new Error('socket hang up'));
    await expect(purchases.buy(gateway, ON, { ...ask(), quoteId })).rejects.toThrow('socket hang up');
    const unknown = await refused(purchases.buy(gateway, ON, { ...ask(), quoteId }));
    expect(unknown.code).toBe('PurchaseOutcomeUnknown');
    expect(unknown.detail).toMatch(/never sent again under this key/);
    expect(await purchases.spentOn(epoch + 1)).toBe(10n * TRAC);

    // The contract refuses the funding it is sent: a revert, which adds nothing.
    const b = await purchases.quote(gateway, ON, ask({ serviceId: B }));
    sends.mockImplementationOnce((funding, opts) => send({ ...funding, budgets: [] }, opts));
    const reverted = await purchases.buy(gateway, ON, { ...ask({ serviceId: B }), quoteId: b.quoteId }).catch((e: unknown) => e);
    expect(agentRefusalOf(reverted)?.code).toBe('InvalidFundingRequest');
    expect(await purchases.spentOn(epoch + 1)).toBe(10n * TRAC);
    // Its key is free again.
    expect(await purchases.buy(gateway, ON, { ...ask({ serviceId: B }), quoteId: b.quoteId })).toMatchObject({ repeated: false, serviceId: B });
  });

  it('frees a purchase the wallet had no gas for', async () => {
    const purchases = agentPurchasesOf(buyer);
    const { quoteId } = await purchases.quote(gateway, ON, ask());
    vi.spyOn(chain, 'fundFromWallet').mockRejectedValueOnce(Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' }));
    await expect(purchases.buy(gateway, ON, { ...ask(), quoteId })).rejects.toThrow('insufficient funds');
    expect(await purchases.spentOn(epoch + 1)).toBe(0n);
    expect(await purchases.buy(gateway, ON, { ...ask(), quoteId })).toMatchObject({ repeated: false });
  });

  it('frees one that adds to a subscription the wallet had no gas for, too, and then adds it once', async () => {
    await operatorFunds(epoch + 1, A);
    const purchases = agentPurchasesOf(buyer);
    const order = ask({ serviceId: B });
    const { quoteId, kind } = await purchases.quote(gateway, ON, order);
    expect(kind).toBe('top-up');
    vi.spyOn(chain, 'topUpFromWallet').mockRejectedValueOnce(Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' }));
    await expect(purchases.buy(gateway, ON, { ...order, quoteId })).rejects.toThrow('insufficient funds');
    expect(await purchases.spentOn(epoch + 1)).toBe(0n);
    expect(await purchases.buy(gateway, ON, { ...order, quoteId })).toMatchObject({ repeated: false });
    expect(await purchases.buy(gateway, ON, { ...order, quoteId })).toMatchObject({ repeated: true });
    const budgets = await chain.getBudgets(subscriptionIdOf(NODE.address, epoch + 1));
    expect(budgets.map((b) => [b.serviceId, b.value])).toEqual([[A, 5n * TRAC], [B, 10n * TRAC]]);
  });

  it('keeps the budget the subscription has, and refuses adding to one whose price cap is below every seller', async () => {
    await operatorFunds(epoch + 1, A, 5n);
    const quote = await agentPurchasesOf(buyer).quote(gateway, ON, ask());
    expect(quote).toMatchObject({ kind: 'top-up', maxPricePerUnit: '5', budgetBefore: String(5n * TRAC) });
    expect(quote.refusal?.code).toBe('PriceCapBelowOffers');
  });

  it('never adds to a subscription paid from another source than the operator named', async () => {
    await operatorFunds(epoch + 1, B);
    const quote = await agentPurchasesOf(buyer).quote(gateway, { ...ON, source: { kind: 'account', accountId: 7n } }, ask());
    expect(quote.refusal?.code).toBe('AgentSourceMismatch');
    expect(quote.refusal?.detail).toMatch(/marketplace.agents.source/);
  });

  it("says what a refusal of the buyer's checks means, and keeps the quote a refused purchase carries", async () => {
    expect(agentRefusalOf(new MarketplaceRefusal('ERC20InsufficientBalance', [NODE.address, String(TRAC), String(3n * TRAC)]))).toEqual({
      code: 'ERC20InsufficientBalance', args: [NODE.address, String(TRAC), String(3n * TRAC)],
      detail: `the buyer wallet ${NODE.address} holds 1.0 TRAC and the purchase needs 3.0 TRAC; send TRAC to the buyer wallet, or buy less`,
    });
    expect(agentRefusalOf(new MarketplaceRefusal('SubscriptionAlreadyFunded', ['0x']))?.detail).toBe("the epoch's subscription was funded meanwhile; ask for a new quote");
    expect(agentRefusalOf(new MarketplaceRefusal('SomethingElse', ['1']))?.detail).toBe('the chain would refuse it: SomethingElse(1)');
    const short = ['7', '1', String(8n * TRAC), String(5n * TRAC)];
    expect(agentRefusalOf(new MarketplaceRefusal('InsufficientAllowance', short))?.detail)
      .toBe('the account has 5.0 TRAC left to spend in this window; buy less');
    expect(agentRefusalOf(new MarketplaceRefusal('InsufficientAllowance', [...short, BASE_CAPPED]))?.detail)
      .toBe("the account has 5.0 TRAC left for services in this window, its base capped per window; buy less, wait for the next window, or the account's owner tops it up");
    expect(agentRefusalOf(new Error('socket hang up'))).toBeNull();
    const purchases = agentPurchasesOf(buyer);
    const quote = await purchases.quote(gateway, OFF, ask());
    const off = await purchases.buy(gateway, { ...ON, maxSpendPerEpoch: TRAC }, { ...ask(), quoteId: quote.quoteId }).catch((e: unknown) => e);
    expect(agentRefusalOf(off)).toMatchObject({ code: 'AgentSpendCapReached', quote: { serviceId: A, refusal: { code: 'AgentSpendCapReached' } } });
  });

  it('drops the records of an epoch that ended', async () => {
    const purchases = agentPurchasesOf(buyer);
    const { quoteId } = await purchases.quote(gateway, ON, ask());
    await purchases.buy(gateway, ON, { ...ask(), quoteId });
    const times = await chain.getEpochTimes();
    // Two epochs on, the purchase's epoch has ended.
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, epoch: epoch + 2 });
    expect(await new AgentPurchases(buyer).spentOn(epoch + 1)).toBe(0n);
    expect(await readFile(join(dir, AGENT_PURCHASES_FILE), 'utf8')).toBe('');
  });
});

describe("a purchase waiting in the buyer's queue", () => {
  /** The next epoch's times, a minute after it started. */
  const turned = (t: EpochTimes): EpochTimes => ({ epoch: t.epoch + 1, startsAt: t.endsAt, endsAt: 2 * t.endsAt - t.startsAt, now: t.endsAt + 60 });

  /**
   * What `buy` answers when the operator's funding of the running epoch holds the buyer's queue as the purchase gets
   * there with `write`, and the chain's times become `meanwhile` before the queue moves on; and the fundings sent,
   * the operator's included.
   */
  async function afterWaiting(write: 'fund' | 'topUpOnce', buy: () => Promise<unknown>, meanwhile: (t: EpochTimes) => EpochTimes) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const fundings = vi.spyOn(chain, 'fundFromWallet').mockImplementationOnce(async () => {
      await gate;
      throw new Error('the operator stopped it');
    });
    const held = operatorFunds(epoch, B).catch(() => undefined);
    const waiting = vi.spyOn(buyer, write);
    const answer = buy().catch((e: unknown) => e);
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), { timeout: 10_000 });
    const times = await chain.getEpochTimes();
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue(meanwhile(times));
    open();
    await held;
    return { answer: await answer, fundings: fundings.mock.calls.length };
  }

  it('is checked again there, just before it is sent: the epoch it buys may have started meanwhile', async () => {
    const purchases = agentPurchasesOf(buyer);
    const order = ask({ epoch: epoch + 1 });
    const quote = await purchases.quote(gateway, ON, order);
    expect(quote).toMatchObject({ kind: 'fund', running: false });
    expect(quote.refusal).toBeUndefined();
    const { answer, fundings } = await afterWaiting('fund', () => purchases.buy(gateway, ON, { ...order, quoteId: quote.quoteId }), turned);
    expect(answer).toBeInstanceOf(AgentRefusal);
    expect((answer as AgentRefusal).code).toBe('RunningEpochNotAsked');
    // Only the operator's funding went; the purchase left no record, and counts for nothing.
    expect(fundings).toBe(1);
    expect(await chain.subscriptionExists(subscriptionIdOf(NODE.address, epoch + 1))).toBe(false);
    expect(await purchases.spentOn(epoch + 1)).toBe(0n);
    expect(await readFile(join(dir, AGENT_PURCHASES_FILE), 'utf8').catch(() => '')).toBe('');
  });

  it('is refused when the running epoch it pays for came close to its end meanwhile', async () => {
    const purchases = agentPurchasesOf(buyer);
    const order = ask({ epoch: 'current', userAskedForRunningEpoch: true });
    const quote = await purchases.quote(gateway, ON, order);
    expect(quote.refusal).toBeUndefined();
    const { answer, fundings } = await afterWaiting('fund', () => purchases.buy(gateway, ON, { ...order, quoteId: quote.quoteId }), (t) => ({ ...t, now: t.endsAt - 600 }));
    expect((answer as AgentRefusal).code).toBe('EpochEnding');
    expect(fundings).toBe(1);
    expect(await purchases.spentOn(epoch)).toBe(0n);
  });

  it("adds to a subscription after the same checks, and leaves no key in the buyer's top-up journal when they refuse it", async () => {
    await operatorFunds(epoch + 1, B);
    const purchases = agentPurchasesOf(buyer);
    const quote = await purchases.quote(gateway, ON, ask());
    expect(quote).toMatchObject({ kind: 'top-up', epoch: epoch + 1 });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    const { answer } = await afterWaiting('topUpOnce', () => purchases.buy(gateway, ON, { ...ask(), quoteId: quote.quoteId }), turned);
    // The next epoch is another one now: a new quote, to show the user.
    expect((answer as AgentRefusal).code).toBe('QuoteChanged');
    expect((answer as AgentRefusal).quote).toMatchObject({ epoch: epoch + 2, kind: 'fund' });
    expect(topUps).not.toHaveBeenCalled();
    expect(await purchases.spentOn(epoch + 1)).toBe(0n);
    expect(await readFile(join(dir, 'top-ups.jsonl'), 'utf8').catch(() => '')).not.toContain('_agent:');
  });
});
