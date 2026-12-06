// SPDX-License-Identifier: Apache-2.0
/**
 * Adding the node's buyer wallet to an account a browser wallet owns, on the
 * evm-module's Hardhat chain, through the daemon's /api/marketplace routes,
 * the buyer, the EVM adapter and the contracts, with nothing mocked between
 * them: the node reads the wallet's account, prepares what the wallet sends
 * (service spending on, then the grant with the node's consent), the wallet
 * sends it as prepared, and the node reads the result; the plan then pays
 * from the account, and the account read gives that grant's use this epoch. A
 * consent the account's grant nonce moved past is stale, and the grant it
 * carries reverts. Of two consents prepared at one nonce, the one the wallet
 * did not send is stale, and the one it sent stays added whatever limits the
 * owner sets later. An account past its expiry, whose spending the contract
 * no longer turns on, gets nothing prepared, its spending off or on. One
 * snapshot per test; the file's snapshot is reverted at its end.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Wallet, ethers } from 'ethers';
import { EVMChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, refusalOf } from '@origintrail-official/dkg-marketplace';
import { createProvider, getSharedContext, revertSnapshot, takeSnapshot } from '../../chain/test/evm-test-context.js';
import { HARDHAT_KEYS, makeAdapterConfig, mintTokens } from '../../chain/test/hardhat-harness.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const A = ethers.id('urn:dkg:model:a');
const NODE = new Wallet(HARDHAT_KEYS.PUBLISHER2).address;

let fileSnapshot: string;
let testSnapshot: string;
let dir: string;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let browser: EVMChainAdapter;
let ownerWallet: Wallet;

/** One request through the daemon's marketplace routes, as the node admin. */
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res: any = { statusCode: 0, body: '' };
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const req: any = { method, url: path };
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, marketplace: buyer, actor: { authentication: requestAuthentication({ kind: 'nodeOperator' }) },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

/** The chain's time moved on to `timestamp`, in a block of its own. */
async function travelTo(timestamp: number): Promise<void> {
  const provider = createProvider();
  const latest = (await provider.getBlock('latest'))!.timestamp;
  await provider.send('evm_increaseTime', [timestamp - latest]);
  await provider.send('evm_mine', []);
}

/** The owner's browser wallet sends a prepared transaction as it is. */
async function send(tx: { to: string; data: string; value: string }): Promise<void> {
  await (await ownerWallet.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value) })).wait();
}

describe('an account a browser wallet owns, on Hardhat', () => {
  beforeAll(async () => {
    fileSnapshot = await takeSnapshot();
    await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, NODE, 10_000n * TRAC);
  }, 120_000);
  afterAll(async () => { await revertSnapshot(fileSnapshot); });
  beforeEach(async () => {
    testSnapshot = await takeSnapshot();
    dir = await mkdtemp(join(tmpdir(), 'marketplace-account-access-evm-'));
    const { rpcUrl, hubAddress } = getSharedContext();
    chain = marketplaceChainOf(new EVMChainAdapter(makeAdapterConfig(rpcUrl, hubAddress, HARDHAT_KEYS.PUBLISHER2, [HARDHAT_KEYS.EXTRA2])))!;
    buyer = new Buyer({
      chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: NODE, prefundLeadSeconds: 7_200, tickSeconds: 300 },
      nodeWallets: [NODE, new Wallet(HARDHAT_KEYS.EXTRA2).address],
    });
    browser = new EVMChainAdapter(makeAdapterConfig(rpcUrl, hubAddress, HARDHAT_KEYS.EXTRA1));
    ownerWallet = new Wallet(HARDHAT_KEYS.EXTRA1, createProvider());
    await mintTokens(createProvider(), hubAddress, HARDHAT_KEYS.DEPLOYER, ownerWallet.address, 50_000n * TRAC);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await revertSnapshot(testSnapshot);
    await rm(dir, { recursive: true, force: true });
  });

  it("adds the node's buyer wallet in the wallet's own transactions, and the plan pays from the account", async () => {
    const { accountId } = await browser.createPublishingConvictionAccount(50_000n * TRAC);
    const owner = ownerWallet.address;
    expect((await api('GET', `/api/marketplace/accounts/of/${owner}`)).body.accounts).toEqual([
      expect.objectContaining({ accountId: String(accountId), serviceSpending: false, serviceCapable: false, grantNonce: '0', grant: null }),
    ]);

    const { endsAt } = await chain.getEpochTimes();
    const prepared = await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, { owner, maxCostPerEpoch: String(500n * TRAC), expiresAt: endsAt + 10 * DAY });
    expect(prepared.status).toBe(200);
    expect(prepared.body.transactions.map((t: { purpose: string }) => t.purpose)).toEqual(['service-spending', 'add-buyer']);
    for (const tx of prepared.body.transactions) await send(tx);

    expect((await api('GET', `/api/marketplace/accounts/of/${owner}`)).body.accounts[0]).toMatchObject({
      serviceSpending: true, serviceCapable: true, grantNonce: '1', grant: { maxCostPerEpoch: String(500n * TRAC), live: true },
    });
    const listed = (await api('GET', '/api/marketplace/accounts')).body;
    expect(listed.consents).toMatchObject([{ accountId: String(accountId), state: 'added' }]);

    const funded = await api('POST', '/api/marketplace/subscriptions', {
      epoch: 'current', source: { kind: 'account', accountId: String(accountId) }, services: [{ serviceId: A, serviceClass: 'inference', value: String(100n * TRAC), maxPricePerUnit: '1000000000000' }],
    });
    expect(funded.status).toBe(200);
    const account = (await api('GET', '/api/marketplace/accounts')).body.accounts.find((a: any) => a.accountId === String(accountId));
    expect(account.grant).toMatchObject({ buyer: NODE, live: true, usedThisEpoch: funded.body.subscription.cost });
  });

  it('marks a consent stale once the grant nonce moves past it, and the grant it carries then reverts', async () => {
    const { accountId } = await browser.createPublishingConvictionAccount(50_000n * TRAC);
    await browser.setServiceSpending(accountId, true);
    const { endsAt } = await chain.getEpochTimes();
    const prepared = (await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, { owner: ownerWallet.address, maxCostPerEpoch: String(TRAC), expiresAt: endsAt + DAY })).body;
    expect(prepared.transactions.map((t: { purpose: string }) => t.purpose)).toEqual(['add-buyer']);
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'waiting' }]);
    await browser.advanceGrantNonce(accountId);
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'stale' }]);
    await expect(send(prepared.transactions[0])).rejects.toThrow();
    // Prepared again, at the nonce now: it lands.
    const again = (await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, { owner: ownerWallet.address, maxCostPerEpoch: String(TRAC), expiresAt: endsAt + DAY })).body;
    await send(again.transactions[0]);
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'added' }]);
  });

  it('tells which of two consents prepared at one nonce the wallet sent, whatever limits it sets later', async () => {
    const { accountId } = await browser.createPublishingConvictionAccount(50_000n * TRAC);
    await browser.setServiceSpending(accountId, true);
    const { endsAt } = await chain.getEpochTimes();
    const prepare = async (trac: bigint) => (await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, {
      owner: ownerWallet.address, maxCostPerEpoch: String(trac * TRAC), expiresAt: endsAt + DAY,
    })).body;
    const fifty = await prepare(50n);
    const five = await prepare(5n);
    expect([fifty.consent.terms.nonce, five.consent.terms.nonce]).toEqual(['0', '0']);
    // The wallet sends the first: the consent kept, the second, did not land.
    await send(fifty.transactions[0]);
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'stale', maxCostPerEpoch: String(5n * TRAC) }]);
    expect((await api('GET', `/api/marketplace/accounts/of/${ownerWallet.address}`)).body.accounts[0].grant).toMatchObject({ maxCostPerEpoch: String(50n * TRAC), live: true });
    // Prepared again, at the next nonce, and sent: added, and still so once the owner changes the grant's limits.
    const again = await prepare(7n);
    await send(again.transactions[0]);
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'added', maxCostPerEpoch: String(7n * TRAC) }]);
    await browser.setBuyerLimits(accountId, NODE, { maxCostPerEpoch: 9n * TRAC, expiresAt: endsAt + DAY });
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'added', maxCostPerEpoch: String(7n * TRAC) }]);
  });

  it('prepares nothing for an account past its expiry, its spending off or on, and signs no consent', async () => {
    const off = (await browser.createPublishingConvictionAccount(50_000n * TRAC)).accountId;
    const on = (await browser.createPublishingConvictionAccount(50_000n * TRAC)).accountId;
    await browser.setServiceSpending(on, true);
    const infos = await Promise.all([off, on].map(async (id) => (await chain.getPublishingConvictionAccountInfo(id))!));
    await travelTo(Math.max(...infos.map((i) => i.expiresAtTimestamp)));
    // The contract no longer turns its spending on.
    expect(refusalOf(await browser.setServiceSpending(off, true).then(() => null, (err: unknown) => err))?.code).toBe('AccountExpired');
    const { now } = await chain.getEpochTimes();
    for (const [i, accountId] of [off, on].entries()) {
      const prepared = await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, { owner: ownerWallet.address, maxCostPerEpoch: String(TRAC), expiresAt: now + DAY });
      expect(prepared).toMatchObject({ status: 409, body: { code: 'AccountExpired', args: [String(accountId), String(infos[i]!.expiresAtEpoch)] } });
    }
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toEqual([]);
  });
});
