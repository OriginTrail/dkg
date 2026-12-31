// SPDX-License-Identifier: Apache-2.0
/**
 * The marketplace buyer end to end on the evm-module's Hardhat chain: the
 * daemon's /api/marketplace routes, the buyer and its job, the EVM adapter and
 * the contracts, with nothing mocked between them.
 *   - wallet and account funding for the current and the next epoch, top-ups
 *     and an upgrade from the plan;
 *   - the job prefunding the next epoch across a boundary, by time travel;
 *   - an account the node owns, opted in with the node as its own buyer; an old
 *     account, scheduled in full, paying for services from its base up to the
 *     cap per window and then from its top-up buffer; and an account a browser
 *     wallet owns, granted with the node's signed consent;
 *   - refusals: `LimitExceeded`, `GrantEndsBeforeSubscription` and a short
 *     window allowance, each as the buyer's check gives it and as the contract
 *     reverts it in simulation, with nothing sent.
 * One snapshot per test; the file's snapshot is reverted at its end, so its
 * time travel does not reach other files.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Contract, Wallet, ethers } from 'ethers';
import { EVMChainAdapter, marketplaceChainOf, recoverSigner, subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, refusalOf, type ResolvedMarketplaceConfig } from '@origintrail-official/dkg-marketplace';
import { createProvider, getSharedContext, revertSnapshot, takeSnapshot } from '../../chain/test/evm-test-context.js';
import { HARDHAT_KEYS, makeAdapterConfig, mintTokens } from '../../chain/test/hardhat-harness.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const A = ethers.id('urn:dkg:model:a');
const B = ethers.id('urn:dkg:model:b');
const C = ethers.id('urn:dkg:model:c');
const NODE = new Wallet(HARDHAT_KEYS.PUBLISHER2).address;

const service = (serviceId: string, trac: bigint, serviceClass: 'inference' | 'query' = 'inference') =>
  ({ serviceId, serviceClass, value: String(trac * TRAC), maxPricePerUnit: '1000000000000' });

let fileSnapshot: string;
let testSnapshot: string;
let dir: string;
let node: EVMChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;

function buyerWith(config: Partial<ResolvedMarketplaceConfig> = {}): Buyer {
  return new Buyer({
    chain,
    store: new BuyerStore(dir),
    config: { enabled: true, buyerWallet: NODE, prefundLeadSeconds: 7_200, tickSeconds: 300, ...config },
    nodeWallets: [NODE, new Wallet(HARDHAT_KEYS.EXTRA2).address],
  });
}

/** One request through the daemon's marketplace routes, as the node admin. */
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res: any = { statusCode: 0, body: '' };
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = { method, url: path };
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  const ctx = {
    req, res, url, path: url.pathname, marketplace: buyer,
    actor: { authentication: requestAuthentication({ kind: 'nodeOperator' }) },
  } as unknown as RequestContext;
  await handleMarketplaceRoutes(ctx);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

/** The decoded name of the revert the send meets in simulation, and that it sent nothing. */
async function simulatedRevert(send: () => Promise<unknown>): Promise<string | undefined> {
  const nonce = await createProvider().getTransactionCount(NODE);
  const err = await send().then(() => undefined, (e: unknown) => e);
  expect(await createProvider().getTransactionCount(NODE)).toBe(nonce);
  return refusalOf(err)?.code;
}

async function travelTo(timestamp: number): Promise<void> {
  const provider = createProvider();
  const latest = (await provider.getBlock('latest'))!.timestamp;
  await provider.send('evm_increaseTime', [timestamp - latest]);
  await provider.send('evm_mine', []);
}

/** An account the node's primary wallet owns, opted in, with the node as its own buyer. */
async function grantedAccount(committed: bigint, maxCostPerEpoch: bigint, expiresAt?: number): Promise<bigint> {
  const { accountId } = await node.createPublishingConvictionAccount(committed * TRAC);
  expect((await api('POST', `/api/marketplace/accounts/${accountId}/service-spending`, { enabled: true })).status).toBe(200);
  const { endsAt } = await chain.getEpochTimes();
  const added = await api('POST', `/api/marketplace/accounts/${accountId}/buyers`, {
    maxCostPerEpoch: String(maxCostPerEpoch * TRAC), expiresAt: expiresAt ?? endsAt + 40 * DAY,
  });
  expect(added.status).toBe(200);
  return accountId;
}

describe('the marketplace buyer on Hardhat', () => {
  beforeAll(async () => {
    fileSnapshot = await takeSnapshot();
    await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, NODE, 500_000n * TRAC);
  }, 120_000);
  afterAll(async () => { await revertSnapshot(fileSnapshot); });
  beforeEach(async () => {
    testSnapshot = await takeSnapshot();
    dir = await mkdtemp(join(tmpdir(), 'marketplace-buyer-evm-'));
    // A fresh adapter per test: its account reads are cached briefly, and each test reverts the chain.
    const { rpcUrl, hubAddress } = getSharedContext();
    node = new EVMChainAdapter(makeAdapterConfig(rpcUrl, hubAddress, HARDHAT_KEYS.PUBLISHER2, [HARDHAT_KEYS.EXTRA2]));
    chain = marketplaceChainOf(node)!;
    buyer = buyerWith();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await revertSnapshot(testSnapshot);
    await rm(dir, { recursive: true, force: true });
  });

  it('funds the current and the next epoch from the wallet, tops up, and upgrades from the plan', async () => {
    const times = await chain.getEpochTimes();
    const funding = (await api('GET', '/api/marketplace/funding')).body;
    expect(funding).toMatchObject({ buyerWallet: { address: NODE }, epoch: times.epoch, epochEndsAt: times.endsAt });
    expect(BigInt(funding.buyerWallet.trac)).toBeGreaterThanOrEqual(500_000n * TRAC);
    const request = { epoch: 'current', source: { kind: 'wallet' }, services: [service(A, 100n)] };
    const dryRun = await api('POST', '/api/marketplace/subscriptions/preview', request);
    expect(dryRun.body).toEqual({
      epoch: times.epoch, source: { kind: 'wallet' }, value: String(100n * TRAC), valueTrac: '100.0',
      cost: String(100n * TRAC), costTrac: '100.0', discountBps: 0,
    });

    const current = await api('POST', '/api/marketplace/subscriptions', request);
    expect(current.status).toBe(200);
    expect(current.body.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const id = subscriptionIdOf(NODE, times.epoch);
    expect(current.body.subscription).toMatchObject({ subscriptionId: id, epoch: times.epoch, endsAt: times.endsAt, cost: String(100n * TRAC) });
    // The subscription names the session key the node stored for it; the buyer's unit test checks it is stored before the send.
    expect(current.body.subscription.sessionKey).toBe(await buyer.store.sessionKeyAddress(id));

    const next = await api('POST', '/api/marketplace/subscriptions', { ...request, epoch: 'next' });
    expect(next.body.subscription).toMatchObject({ epoch: times.epoch + 1, startsAt: times.endsAt });
    const again = await api('POST', '/api/marketplace/subscriptions', request);
    expect(again).toEqual({ status: 409, body: { error: `SubscriptionAlreadyFunded(${id})`, code: 'SubscriptionAlreadyFunded', args: [id], retryable: false } });

    const topUp = await api('POST', `/api/marketplace/subscriptions/${id}/top-up`, { services: [service(A, 10n), service(B, 20n, 'query')] });
    expect(topUp.status).toBe(200);
    const budgets = (ids: string[]) => topUp.body.subscription.budgets.filter((b: any) => ids.includes(b.serviceId));
    expect(budgets([A.toLowerCase(), B.toLowerCase()]).map((b: any) => b.value)).toEqual([String(110n * TRAC), String(20n * TRAC)]);
    expect((await api('GET', '/api/marketplace/subscriptions')).body.subscriptions).toHaveLength(2);

    // The plan adds C: the job appends it to this epoch's subscription.
    const plan = { services: [service(A, 100n), service(B, 20n, 'query'), service(C, 5n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: times.epoch + 1 };
    expect((await api('PUT', '/api/marketplace/plan', plan)).status).toBe(200);
    await buyer.tick();
    const upgraded = (await api('GET', `/api/marketplace/subscriptions?epoch=current`)).body.subscriptions[0];
    expect(upgraded.budgets.map((b: any) => b.serviceId)).toContain(C.toLowerCase());
    expect(buyer.renewals.get(times.epoch)?.refusal).toBeNull();
  });

  it('prefunds the next epoch across the boundary, by time travel', async () => {
    buyer = buyerWith({ prefundLeadSeconds: 600 });
    const times = await chain.getEpochTimes();
    const plan = { services: [service(A, 50n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: times.epoch + 1 };
    expect((await api('PUT', '/api/marketplace/plan', plan)).body.next).toMatchObject({ epoch: times.epoch, cost: String(50n * TRAC) });
    const sends = vi.spyOn(chain, 'fundFromWallet');
    await buyer.tick();
    expect(sends).toHaveBeenCalledTimes(1);
    expect((await api('GET', '/api/marketplace/plan')).body.next).toMatchObject({ epoch: times.epoch + 1, at: times.endsAt - 600 });

    // Outside the lead the next epoch waits; inside it, the job prefunds.
    await travelTo(times.endsAt - 900);
    await buyer.tick();
    expect(sends).toHaveBeenCalledTimes(1);
    await travelTo(times.endsAt - 300);
    await buyer.tick();
    expect(sends).toHaveBeenCalledTimes(2);
    const prefunded = await chain.getSubscription(subscriptionIdOf(NODE, times.epoch + 1));
    expect(prefunded).toMatchObject({ epoch: times.epoch + 1, startsAt: times.endsAt, fundedEpoch: times.epoch });

    // Across the boundary the prefunded subscription is the current one, and nothing is funded twice.
    await travelTo(times.endsAt + 60);
    await buyer.tick();
    expect(sends).toHaveBeenCalledTimes(2);
    const now = (await api('GET', '/api/marketplace/subscriptions?epoch=current')).body.subscriptions;
    expect(now.map((s: any) => s.epoch)).toEqual([times.epoch + 1]);
    expect((await api('GET', '/api/marketplace/plan')).body).not.toHaveProperty('next');
  });

  it('funds from an account the node owns and is its own buyer: two empty signatures, the current and the next epoch', async () => {
    const consents = vi.spyOn(chain, 'addBuyer');
    const accountId = await grantedAccount(50_000n, 1_000n);
    expect(consents).toHaveBeenCalledWith(expect.objectContaining({ accountId, buyer: NODE }), '0x', '0x', { from: NODE });
    const account = (await api('GET', '/api/marketplace/accounts')).body.accounts.find((a: any) => a.accountId === String(accountId));
    expect(account).toMatchObject({ ownedByNode: true, serviceCapable: true, discountBps: 2000, grant: { buyer: NODE, live: true }, publisherWallets: [] });

    const source = { kind: 'account', accountId: String(accountId) };
    const current = await api('POST', '/api/marketplace/subscriptions', { epoch: 'current', source, services: [service(A, 500n)] });
    expect(current.body.subscription).toMatchObject({ source: { ...source, discountBps: 2000 }, value: String(500n * TRAC), cost: String(400n * TRAC) });
    const next = await api('POST', '/api/marketplace/subscriptions', { epoch: 'next', source, services: [service(A, 500n)] });
    expect(next.status).toBe(200);
    const topUp = await api('POST', `/api/marketplace/subscriptions/${current.body.subscription.subscriptionId}/top-up`, { services: [service(B, 100n, 'query')] });
    expect(topUp.body.subscription.cost).toBe(String(480n * TRAC));

    // The owner's later actions: a new limit, then the buyer removed; its subscriptions run on.
    const limits = await api('POST', `/api/marketplace/accounts/${accountId}/buyers/${NODE}/limits`, { maxCostPerEpoch: String(2_000n * TRAC), expiresAt: account.grant.expiresAt });
    expect(limits.status).toBe(200);
    expect((await chain.getGrant(accountId, NODE))!.maxCostPerEpoch).toBe(2_000n * TRAC);
    expect((await api('DELETE', `/api/marketplace/accounts/${accountId}/buyers/${NODE}`)).status).toBe(200);
    const refused = await api('POST', '/api/marketplace/subscriptions/preview', { epoch: 'next', source, services: [service(A, 1n)] });
    expect(refused.body.refusal.code).toBe('SubscriptionAlreadyFunded');
    expect((await api('GET', '/api/marketplace/subscriptions')).body.subscriptions).toHaveLength(2);
  });

  it('refuses as the contracts do: LimitExceeded, GrantEndsBeforeSubscription and a short window allowance', async () => {
    const { epoch, now, endsAt } = await chain.getEpochTimes();
    const fundOf = (accountId: bigint, at: number, trac: bigint) => async () => chain.fundFromAccount({
      accountId, epoch: at, sessionKey: Wallet.createRandom().address, planDigest: ethers.ZeroHash,
      budgets: [{ serviceId: A, serviceClass: 1, value: trac * TRAC, maxPricePerUnit: 10n ** 12n }],
    }, { from: NODE });
    const fund = (accountId: bigint, at: 'current' | 'next', trac: bigint) =>
      api('POST', '/api/marketplace/subscriptions', { epoch: at, source: { kind: 'account', accountId: String(accountId) }, services: [service(A, trac)] });

    // 200 TRAC at the 20% tier costs 160 TRAC, over the 100 TRAC limit.
    const limited = await grantedAccount(50_000n, 100n);
    expect(await fund(limited, 'current', 200n)).toMatchObject({
      status: 409, body: { code: 'LimitExceeded', args: ['maxCostPerEpoch', String(100n * TRAC), String(160n * TRAC)] },
    });
    expect(await simulatedRevert(fundOf(limited, epoch, 200n))).toBe('LimitExceeded');

    // A grant that ends in this epoch cannot fund the next one.
    const ending = await grantedAccount(50_000n, 1_000n, now + DAY);
    expect(await fund(ending, 'next', 10n)).toMatchObject({
      status: 409, body: { code: 'GrantEndsBeforeSubscription', args: [String(ending), NODE, String(now + DAY), String(endsAt)] },
    });
    expect(await simulatedRevert(fundOf(ending, epoch + 1, 10n))).toBe('GrantEndsBeforeSubscription');

    // A small account: the window allows less than the funding costs.
    const small = await grantedAccount(12_000n, 100_000n);
    const window = await chain.currentWindowAllowance(small);
    const over = (window.baseRemaining + window.topUpBuffer) / TRAC + 1n;
    const short = await fund(small, 'current', over);
    expect(short).toMatchObject({ status: 409, body: { code: 'InsufficientAllowance' } });
    expect(await simulatedRevert(fundOf(small, epoch, over))).toBe('InsufficientAllowance');

    // The grant that ends in this epoch still funds this epoch.
    expect((await fund(ending, 'current', 10n)).status).toBe(200);
  });

  it('an old account opts in and pays for services from its base up to the cap per window, then from its top-up buffer', async () => {
    const { hubAddress } = getSharedContext();
    const hub = new Contract(hubAddress, ['function getContractAddress(string) view returns (address)'], createProvider());
    const storage = new Contract(
      await hub.getContractAddress('PublishingConvictionStorage'),
      ['function setLastSettledWindow(uint256 accountId, uint16 w)'],
      new Wallet(HARDHAT_KEYS.DEPLOYER, createProvider()),
    );
    expect(await chain.getServiceSubscriptionsVersion()).toBe('1.6.0');
    expect(await chain.getPublishingConvictionVersion()).toBe('10.5.0');

    // What PublishingConviction 10.0.8 and 10.1.0 left every account they created: scheduled in full.
    // It opts in, and the node adds itself as its buyer.
    const { accountId: old } = await node.createPublishingConvictionAccount(50_000n * TRAC);
    await (await storage.setLastSettledWindow(old, await chain.getConvictionAccountLockDurationEpochs(old))).wait();
    expect((await api('POST', `/api/marketplace/accounts/${old}/service-spending`, { enabled: true })).status).toBe(200);
    const { epoch, endsAt } = await chain.getEpochTimes();
    const added = await api('POST', `/api/marketplace/accounts/${old}/buyers`, { maxCostPerEpoch: String(1_000n * TRAC), expiresAt: endsAt + 40 * DAY });
    expect(added.status).toBe(200);
    const view = async () => (await api('GET', '/api/marketplace/accounts')).body.accounts.find((a: any) => a.accountId === String(old));
    expect(await view()).toMatchObject({ serviceCapable: true, discountBps: 2000, window: { baseRemaining: '0', topUpBuffer: '0', expired: false, baseCapped: true } });

    // With the cap at 0, as deployed, its base pays for no service: with an empty buffer, the check and the contract refuse alike.
    const source = { kind: 'account', accountId: String(old) };
    const request = { epoch: 'current', source, services: [service(A, 10n)] };
    expect((await api('POST', '/api/marketplace/subscriptions/preview', request)).body.refusal)
      .toEqual({ code: 'InsufficientAllowance', args: [String(old), String(epoch), String(8n * TRAC), '0', 'baseCapped'] });
    expect(await simulatedRevert(() => chain.fundFromAccount({
      accountId: old, epoch, sessionKey: Wallet.createRandom().address, planDigest: ethers.ZeroHash,
      budgets: [{ serviceId: A, serviceClass: 1, value: 10n * TRAC, maxPricePerUnit: 10n ** 12n }],
    }, { from: NODE }))).toBe('InsufficientAllowance');

    // A top-up pays for it: 10 TRAC at the 20% tier costs 8 TRAC, all from the buffer.
    await node.topUpPublishingConvictionAccount(old, 10n * TRAC);
    const funded = await api('POST', '/api/marketplace/subscriptions', request);
    expect(funded.status).toBe(200);
    expect(funded.body.subscription).toMatchObject({ source: { ...source, discountBps: 2000 }, cost: String(8n * TRAC) });
    expect(await chain.currentWindowAllowance(old)).toMatchObject({ baseRemaining: 0n, topUpBuffer: 2n * TRAC, expired: false });

    // Under an older ServiceSubscriptions, or beside an older PublishingConviction, the node refuses it, as the contracts do.
    const subscriptions = vi.spyOn(chain, 'getServiceSubscriptionsVersion').mockResolvedValue('1.2.0');
    expect(await view()).toMatchObject({ serviceCapable: false, refusal: 'EmissionAlreadyScheduled' });
    expect((await api('POST', '/api/marketplace/subscriptions/preview', { ...request, epoch: 'next' })).body.refusal)
      .toEqual({ code: 'EmissionAlreadyScheduled', args: [String(old)] });
    subscriptions.mockRestore();
    vi.spyOn(chain, 'getPublishingConvictionVersion').mockResolvedValue('10.2.0');
    expect(await view()).toMatchObject({ serviceCapable: false, refusal: 'EmissionAlreadyScheduled' });
    expect((await api('POST', '/api/marketplace/subscriptions/preview', { ...request, epoch: 'next' })).body.refusal)
      .toEqual({ code: 'EmissionAlreadyScheduled', args: [String(old)] });
    vi.restoreAllMocks();

    // The Hub owner sets a cap of 20 TRAC per window, in ParametersStorage: from then on its base pays up to the cap,
    // before the buffer.
    const parameters = new Contract(
      await hub.getContractAddress('ParametersStorage'),
      ['function setBaseServiceCapPerWindow(uint96 cap)'],
      new Wallet(HARDHAT_KEYS.DEPLOYER, createProvider()),
    );
    await (await parameters.setBaseServiceCapPerWindow(20n * TRAC)).wait();
    expect(await view()).toMatchObject({ serviceCapable: true, window: { baseRemaining: String(20n * TRAC), topUpBuffer: String(2n * TRAC), baseCapped: true } });
    // 25 TRAC at the 20% tier costs 20 TRAC: the base pays all of it, and the buffer is left as it was.
    const fromBase = await api('POST', '/api/marketplace/subscriptions', { ...request, epoch: 'next', services: [service(A, 25n)] });
    expect(fromBase.status).toBe(200);
    expect(fromBase.body.subscription).toMatchObject({ source: { ...source, discountBps: 2000 }, cost: String(20n * TRAC) });
    expect(await chain.currentWindowAllowance(old)).toMatchObject({ baseRemaining: 0n, topUpBuffer: 2n * TRAC, expired: false });
  });

  it("grants the node on an account a browser wallet owns, with the node's signed consent", async () => {
    const browser = new EVMChainAdapter(makeAdapterConfig(getSharedContext().rpcUrl, getSharedContext().hubAddress, HARDHAT_KEYS.EXTRA1));
    const owner = browser.getSignerAddress();
    await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, owner, 50_000n * TRAC);
    const { accountId } = await browser.createPublishingConvictionAccount(50_000n * TRAC);
    await browser.setServiceSpending(accountId, true);
    expect(await api('POST', `/api/marketplace/accounts/${accountId}/service-spending`, { enabled: false }))
      .toMatchObject({ status: 403, body: { code: 'NotAccountOwner' } });

    const contracts = (await api('GET', '/api/marketplace/accounts/contracts')).body;
    expect(contracts).toMatchObject({ chainId: 31337, buyerWallet: NODE, grantDomain: { name: 'DKGServiceSubscriptions', version: '1' } });
    const { endsAt } = await chain.getEpochTimes();
    const consent = (await api('POST', `/api/marketplace/accounts/${accountId}/buyer-consent`, { maxCostPerEpoch: String(500n * TRAC), expiresAt: endsAt + 10 * DAY })).body;
    expect(recoverSigner(consent.digest, consent.buyerSignature)).toBe(NODE);
    expect(ethers.TypedDataEncoder.hash(contracts.grantDomain, contracts.grantTypes, consent.terms)).toBe(consent.digest);

    // The browser wallet sends addBuyer: its consent by sending, the node's by signature.
    const terms = { ...consent.terms, accountId: BigInt(consent.terms.accountId), maxCostPerEpoch: BigInt(consent.terms.maxCostPerEpoch), nonce: BigInt(consent.terms.nonce) };
    await browser.addBuyer(terms, '0x', consent.buyerSignature);
    const account = (await api('GET', '/api/marketplace/accounts')).body.accounts.find((a: any) => a.accountId === String(accountId));
    expect(account).toMatchObject({ ownedByNode: false, serviceCapable: true, grant: { buyer: NODE, live: true } });
    const funded = await api('POST', '/api/marketplace/subscriptions', { epoch: 'next', source: { kind: 'account', accountId: String(accountId) }, services: [service(A, 100n)] });
    expect(funded.body.subscription).toMatchObject({ epoch: (await chain.getEpochTimes()).epoch + 1, cost: String(80n * TRAC) });
  });
});
