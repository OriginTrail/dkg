// SPDX-License-Identifier: Apache-2.0
/**
 * Access to Conviction Accounts against MockChainAdapter: the consents the
 * buyer wallet signs, kept and read as waiting, checking, added or stale, two
 * signed at one nonce told apart by the terms the grant was added with, and
 * read as checking, neither added, while the chain cannot tell which; one
 * added still added once a later grant took its place; the account
 * read, over every wallet of the node, with what each grant used this epoch;
 * the accounts a wallet owns, as the node reads them on chain; and what an
 * owner's wallet sends to add the buyer wallet, which encodes as the contract
 * takes it, with the refusals before anything is signed, an account past its
 * expiry and a grant that ends by the next epoch's start among them.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, hashBuyerGrant, marketplaceChainOf, recoverSigner, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  Buyer,
  BuyerStore,
  OWNER_WRITES,
  accountsAccessView,
  buyerConsent,
  consentsView,
  prepareWalletGrant,
  refusalOf,
  walletAccountsView,
} from '../src/index.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SECOND = ethers.getAddress(`0x${'0d'.repeat(20)}`);
const OUTSIDER = new ethers.Wallet(`0x${'44'.repeat(32)}`);
const A = `0x${'0a'.repeat(32)}`;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;

const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => refusalOf(err));
const limitsIn = async (days: number, trac: bigint) => ({ maxCostPerEpoch: trac * TRAC, expiresAt: (await chain.getEpochTimes()).now + days * DAY });
/** Limits a grant for a plan takes: its expiry a day past the running epoch's end, the start of the first epoch a plan pays. */
const planLimits = async (trac: bigint) => ({ maxCostPerEpoch: trac * TRAC, expiresAt: (await chain.getEpochTimes()).endsAt + DAY });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-account-access-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  chain = marketplaceChainOf(mock)!;
  buyer = new Buyer({
    chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
    nodeWallets: [SIGNER.address, SECOND],
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("an owner's writes", () => {
  it('encode as the contract takes them', () => {
    const raw = JSON.parse(readFileSync(new URL('../../chain/abi/ServiceSubscriptions.json', import.meta.url), 'utf8'));
    const contract = new ethers.Interface(raw.abi ?? raw);
    for (const name of ['setServiceSpending', 'addBuyer']) expect(OWNER_WRITES.getFunction(name)!.selector).toBe(contract.getFunction(name)!.selector);
  });
});

describe('the consents the buyer wallet signs', () => {
  it('are none before the first, then kept, the latest per account, and read as waiting, added or stale', async () => {
    expect(await consentsView(chain, dir)).toEqual([]);
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const limits = await limitsIn(30, 50n);
    const first = await buyerConsent(buyer, accountId, limits);
    expect(await consentsView(chain, dir)).toEqual([{
      accountId: String(accountId), at: expect.any(Number), maxCostPerEpoch: String(50n * TRAC), maxCostPerEpochTrac: '50.0',
      expiresAt: limits.expiresAt, state: 'waiting', consent: first,
    }]);
    // The owner adds the grant at its nonce: added.
    await chain.addBuyer({ accountId, buyer: SIGNER.address, ...limits, nonce: BigInt(first.terms.nonce) }, '0x', '0x');
    expect((await consentsView(chain, dir)).map((c) => c.state)).toEqual(['added']);
    // A new consent takes its place, and the account's nonce moves past it without it: stale.
    const second = await buyerConsent(buyer, accountId, { ...limits, maxCostPerEpoch: 60n * TRAC });
    await chain.advanceGrantNonce(accountId);
    expect(await consentsView(chain, dir)).toMatchObject([{ state: 'stale', maxCostPerEpochTrac: '60.0', consent: second }]);
    // Another account's consent is kept beside it, newest first.
    const other = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const { now } = await chain.getEpochTimes();
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...(await chain.getEpochTimes()), now: now + 60 });
    await buyerConsent(buyer, other.accountId, limits);
    expect((await consentsView(chain, dir)).map((c) => [c.accountId, c.state])).toEqual([[String(other.accountId), 'waiting'], [String(accountId), 'stale']]);
  });

  it("read one not sent as stale once its expiry comes, its nonce still the account's, and by its nonce when the chain's time cannot be read", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const limits = await limitsIn(30, 50n);
    await buyerConsent(buyer, accountId, limits);
    expect((await consentsView(chain, dir))[0]?.state).toBe('waiting');
    const times = await chain.getEpochTimes();
    const clock = vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, now: limits.expiresAt - 1 });
    expect((await consentsView(chain, dir))[0]?.state).toBe('waiting');
    // At its expiry the contract refuses it: the owner can no longer send it.
    clock.mockResolvedValue({ ...times, now: limits.expiresAt });
    expect((await consentsView(chain, dir))[0]?.state).toBe('stale');
    expect(await chain.grantNonce(accountId)).toBe(0n);
    clock.mockRejectedValue(new Error('no block'));
    expect((await consentsView(chain, dir))[0]?.state).toBe('waiting');
  });

  it('tell which of two signed at one nonce the grant was added with, whatever limits its owner set since', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const fifty = await limitsIn(30, 50n);
    await buyerConsent(buyer, accountId, fifty);
    const five = await buyerConsent(buyer, accountId, await limitsIn(30, 5n));
    expect(five.terms.nonce).toBe('0');
    // The owner sends the first: the one kept, the second, did not land, and never can.
    await chain.addBuyer({ accountId, buyer: SIGNER.address, ...fifty, nonce: 0n }, '0x', '0x');
    expect(await consentsView(chain, dir)).toMatchObject([{ state: 'stale', maxCostPerEpochTrac: '5.0', consent: five }]);

    // Another account, whose owner sends the one kept: added, and still so once the owner changes the grant's limits.
    const other = (await mock.createPublishingConvictionAccount(120_000n * TRAC)).accountId;
    await chain.setServiceSpending(other, true);
    await buyerConsent(buyer, other, fifty);
    const kept = await buyerConsent(buyer, other, await limitsIn(30, 5n));
    await chain.addBuyer({ accountId: other, buyer: SIGNER.address, maxCostPerEpoch: 5n * TRAC, expiresAt: kept.terms.expiresAt, nonce: 0n }, '0x', '0x');
    await chain.setBuyerLimits(other, SIGNER.address, { maxCostPerEpoch: 9n * TRAC, expiresAt: kept.terms.expiresAt });
    expect((await consentsView(chain, dir)).find((c) => c.accountId === String(other))).toMatchObject({ state: 'added', consent: kept });
  });

  it('keep one added once a later grant took its place, and one never added stale', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const fifty = await limitsIn(30, 50n);
    const sent = await buyerConsent(buyer, accountId, fifty);
    await chain.addBuyer({ accountId, buyer: SIGNER.address, ...fifty, nonce: 0n }, '0x', '0x');
    // The owner adds the buyer wallet again, on other terms: the grant in place is the later one, the consent still landed.
    await chain.addBuyer({ accountId, buyer: SIGNER.address, maxCostPerEpoch: 9n * TRAC, expiresAt: fifty.expiresAt, nonce: 1n }, '0x', '0x');
    expect(await chain.getGrant(accountId, SIGNER.address)).toMatchObject({ nonce: 1n });
    expect(await consentsView(chain, dir)).toMatchObject([{ state: 'added', consent: sent }]);
    // While the chain cannot tell which grant spent its nonce, checking; once it says no grant to the buyer wallet did, stale.
    const read = vi.spyOn(chain, 'grantDigest');
    read.mockReturnValueOnce(new Promise(() => undefined));
    expect((await consentsView(chain, dir, 20))[0]?.state).toBe('checking');
    read.mockRejectedValueOnce(new Error('the logs cannot be read'));
    expect((await consentsView(chain, dir))[0]?.state).toBe('checking');
    read.mockResolvedValueOnce(null);
    expect((await consentsView(chain, dir))[0]?.state).toBe('stale');

    // On another account, the grant that spent the kept consent's nonce took other terms, and a later one its place.
    const other = (await mock.createPublishingConvictionAccount(120_000n * TRAC)).accountId;
    await chain.setServiceSpending(other, true);
    const unsent = await buyerConsent(buyer, other, await limitsIn(30, 5n));
    await chain.addBuyer({ accountId: other, buyer: SIGNER.address, ...fifty, nonce: 0n }, '0x', '0x');
    await chain.addBuyer({ accountId: other, buyer: SIGNER.address, ...fifty, nonce: 1n }, '0x', '0x');
    expect((await consentsView(chain, dir)).find((c) => c.accountId === String(other))).toMatchObject({ state: 'stale', consent: unsent });
  });

  it('say checking, not added by the nonce alone, while the chain cannot tell which of two signed at one nonce landed', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const fifty = await limitsIn(30, 50n);
    await buyerConsent(buyer, accountId, fifty);
    await buyerConsent(buyer, accountId, await limitsIn(30, 5n));
    // The owner sends the 50; the consent kept is the 5, at the same nonce.
    await chain.addBuyer({ accountId, buyer: SIGNER.address, ...fifty, nonce: 0n }, '0x', '0x');
    const read = vi.spyOn(chain, 'grantDigest');
    // A read that takes longer than the wait, one that fails, and one whose logs name no grant at the nonce of the
    // grant in place, which a grant to the buyer wallet spent: none tells with which terms.
    read.mockReturnValueOnce(new Promise(() => undefined));
    expect((await consentsView(chain, dir, 20))[0]?.state).toBe('checking');
    read.mockRejectedValueOnce(new Error('the logs cannot be read'));
    expect((await consentsView(chain, dir))[0]?.state).toBe('checking');
    read.mockResolvedValueOnce(null);
    expect((await consentsView(chain, dir))[0]?.state).toBe('checking');
    // Read in time, it tells: the 5 never landed.
    expect((await consentsView(chain, dir))[0]?.state).toBe('stale');
    expect(read).toHaveBeenLastCalledWith(accountId, SIGNER.address, 0n);

    // Signed again, at the next nonce, and this one sent: checking while the chain cannot tell, then added.
    const sent = await buyerConsent(buyer, accountId, await limitsIn(30, 5n));
    expect(sent.terms.nonce).toBe('1');
    await chain.addBuyer({ accountId, buyer: SIGNER.address, maxCostPerEpoch: 5n * TRAC, expiresAt: sent.terms.expiresAt, nonce: 1n }, '0x', '0x');
    read.mockReturnValueOnce(new Promise(() => undefined));
    expect((await consentsView(chain, dir, 20))[0]?.state).toBe('checking');
    expect(await consentsView(chain, dir)).toMatchObject([{ state: 'added', consent: sent }]);
  });

  it('are kept whole when two are signed at once', async () => {
    const accounts = await Promise.all([1, 2].map(() => mock.createPublishingConvictionAccount(120_000n * TRAC)));
    const limits = await limitsIn(30, 5n);
    await Promise.all(accounts.map(({ accountId }) => buyerConsent(buyer, accountId, limits)));
    expect((await consentsView(chain, dir)).map((c) => c.accountId).sort()).toEqual(accounts.map((a) => String(a.accountId)).sort());
  });

  it('fail to read from a file that is not theirs', async () => {
    await writeFile(join(dir, 'consents.json'), 'not json');
    await expect(consentsView(chain, dir)).rejects.toThrow();
  });
});

describe('the account read', () => {
  it("lists the accounts any of the node's wallets owns, not those it only publishes for", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const read = vi.spyOn(chain, 'listPublishingConvictionAccountsForWallets');
    read.mockResolvedValueOnce([{ accountId, relation: 'both' }, { accountId: accountId + 50n, relation: 'agent' }]);
    const { accounts } = await accountsAccessView(buyer);
    expect(read).toHaveBeenCalledWith([SIGNER.address, SECOND]);
    expect(accounts.map((a) => a.accountId)).toEqual([String(accountId)]);
  });

  it('gives each grant what its subscription took from the account this epoch, and the consents signed', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const limits = await limitsIn(30, 100n);
    await chain.addBuyer({ accountId, buyer: SIGNER.address, ...limits, nonce: 0n }, '0x', '0x');
    const { grantDomain } = await chain.getMarketplaceContracts();
    const digest = hashBuyerGrant(grantDomain, { accountId, buyer: OUTSIDER.address, ...limits, nonce: 1n });
    await chain.addBuyer({ accountId, buyer: OUTSIDER.address, ...limits, nonce: 1n }, '0x', ethers.Signature.from(OUTSIDER.signingKey.sign(digest)).compactSerialized);
    const { epoch } = await chain.getEpochTimes();
    const funded = await buyer.fund({ epoch, source: { kind: 'account', accountId }, services: [{ serviceId: A, serviceClass: 1, value: 10n * TRAC, maxPricePerUnit: 1000n }] });
    await buyerConsent(buyer, accountId, limits);

    const answer = await accountsAccessView(buyer);
    const [account] = answer.accounts;
    const used = (address: string) => account!.buyerWallets.find((g) => g.buyer === address)!;
    expect(used(SIGNER.address)).toMatchObject({ usedThisEpoch: String(funded.cost), usedThisEpochTrac: ethers.formatEther(funded.cost) });
    expect(used(OUTSIDER.address)).toMatchObject({ usedThisEpoch: '0', usedThisEpochTrac: '0.0' });
    expect(account!.grant).toEqual(used(SIGNER.address));
    expect(answer).toMatchObject({ accountsPending: false, consents: [{ accountId: String(accountId), state: 'waiting' }] });
  });
});

describe("a wallet's accounts", () => {
  it('reads each as this node sees it on chain: spending, allowance, grant nonce and the grant to the buyer wallet', async () => {
    expect(await walletAccountsView(buyer, OUTSIDER.address)).toEqual({ owner: OUTSIDER.address, accounts: [] });
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const info = (await chain.getPublishingConvictionAccountInfo(accountId))!;
    const window = await chain.currentWindowAllowance(accountId);
    const before = await walletAccountsView(buyer, SIGNER.address.toLowerCase());
    expect(before).toEqual({
      owner: SIGNER.address,
      accounts: [{
        accountId: String(accountId), discountBps: info.discountBps, serviceCapable: false, refusal: 'ServiceSpendingDisabled', serviceSpending: false,
        baseRemaining: String(window.baseRemaining), baseRemainingTrac: ethers.formatEther(window.baseRemaining), grantNonce: '0', grant: null,
      }],
    });
    await chain.setServiceSpending(accountId, true);
    const limits = await limitsIn(30, 100n);
    await chain.addBuyer({ accountId, buyer: SIGNER.address, ...limits, nonce: 0n }, '0x', '0x');
    expect((await walletAccountsView(buyer, SIGNER.address)).accounts[0]).toMatchObject({
      serviceCapable: true, serviceSpending: true, grantNonce: '1', grant: { maxCostPerEpoch: String(100n * TRAC), maxCostPerEpochTrac: '100.0', expiresAt: limits.expiresAt, live: true },
    });
    expect((await walletAccountsView(buyer, SIGNER.address)).accounts[0]).not.toHaveProperty('refusal');
  });

  it('leaves out an account it only publishes for and one the chain no longer shows, and says an expired window', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    vi.spyOn(chain, 'listPublishingConvictionAccountsForWallets').mockResolvedValue([
      { accountId, relation: 'owned' }, { accountId: accountId + 1n, relation: 'owned' }, { accountId: accountId + 2n, relation: 'agent' },
    ]);
    vi.spyOn(chain, 'currentWindowAllowance').mockResolvedValue({ ...(await chain.currentWindowAllowance(accountId)), expired: true });
    const { accounts } = await walletAccountsView(buyer, SIGNER.address);
    expect(accounts.map((a) => [a.accountId, a.serviceCapable, a.refusal])).toEqual([[String(accountId), false, 'AccountExpired']]);
    // Expired whatever its spending: not an account to turn spending on for, which the contract would refuse.
    await chain.setServiceSpending(accountId, false);
    const off = await walletAccountsView(buyer, SIGNER.address);
    expect(off.accounts.map((a) => [a.accountId, a.serviceCapable, a.refusal, a.serviceSpending])).toEqual([[String(accountId), false, 'AccountExpired', false]]);
  });

  it("refuses an account scheduled in full under older builds, and says so when it can't read a version", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const { now } = await chain.getEpochTimes();
    const info = (await chain.getPublishingConvictionAccountInfo(accountId))!;
    vi.spyOn(chain, 'getPublishingConvictionAccountInfo').mockResolvedValue({ ...info, expiresAtTimestamp: now + 30 * DAY });
    vi.spyOn(chain, 'getConvictionAccountLockDurationEpochs').mockResolvedValue(0);
    const subscriptions = vi.spyOn(chain, 'getServiceSubscriptionsVersion');
    const view = async () => (await walletAccountsView(buyer, SIGNER.address)).accounts.map((a) => [a.serviceCapable, a.refusal, a.capabilityUnknown]);
    subscriptions.mockResolvedValueOnce('1.2.0');
    expect(await view()).toEqual([[false, 'EmissionAlreadyScheduled', undefined]]);
    // A read that fails for any other reason than an older build is neither a refusal nor a yes.
    subscriptions.mockRejectedValueOnce(new Error('rate limit exceeded'));
    expect(await view()).toEqual([[false, undefined, true]]);
    expect(await view()).toEqual([[true, undefined, undefined]]);
  });
});

describe('a grant from the owner\'s wallet', () => {
  it('is prepared with spending turned on first when it is off, and the consent kept; nothing is sent', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const limits = await planLimits(70n);
    const sends = [vi.spyOn(chain, 'setServiceSpending'), vi.spyOn(chain, 'addBuyer')];
    const prepared = await prepareWalletGrant(buyer, accountId, { owner: SIGNER.address.toLowerCase(), ...limits });
    const { chainId, serviceSubscriptions } = await chain.getMarketplaceContracts();
    const { epoch } = await chain.getEpochTimes();
    expect(prepared).toMatchObject({ accountId: String(accountId), owner: SIGNER.address, chainId, fromEpoch: epoch + 1 });
    expect(prepared.transactions.map((t) => [t.purpose, t.to, t.value])).toEqual([['service-spending', serviceSubscriptions, '0'], ['add-buyer', serviceSubscriptions, '0']]);
    for (const send of sends) expect(send).not.toHaveBeenCalled();
    expect(recoverSigner(prepared.consent.digest, prepared.consent.buyerSignature)).toBe(SIGNER.address);
    expect(await consentsView(chain, dir)).toMatchObject([{ state: 'waiting', consent: prepared.consent }]);

    // The owner's wallet sends them as prepared: here the owner is the buyer wallet itself, so it signs nothing.
    const spending = OWNER_WRITES.decodeFunctionData('setServiceSpending', prepared.transactions[0]!.data);
    expect([spending[0], spending[1]]).toEqual([accountId, true]);
    const [t, ownerSignature, buyerSignature] = OWNER_WRITES.decodeFunctionData('addBuyer', prepared.transactions[1]!.data);
    expect([ownerSignature, buyerSignature]).toEqual(['0x', '0x']);
    await chain.setServiceSpending(accountId, true);
    await chain.addBuyer({ accountId: t[0], buyer: t[1], maxCostPerEpoch: t[2], expiresAt: Number(t[3]), nonce: t[4] }, ownerSignature, buyerSignature);
    expect((await walletAccountsView(buyer, SIGNER.address)).accounts[0]?.grant).toMatchObject({ live: true, maxCostPerEpoch: String(70n * TRAC) });
    expect((await consentsView(chain, dir))[0]?.state).toBe('added');
    // Spending on: the grant alone.
    expect((await prepareWalletGrant(buyer, accountId, { owner: SIGNER.address, ...limits })).transactions.map((x) => x.purpose)).toEqual(['add-buyer']);
  });

  it("carries the buyer wallet's signature to an owner that is another wallet", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    vi.spyOn(chain, 'getPublishingConvictionAccountInfo').mockResolvedValue({ ...(await chain.getPublishingConvictionAccountInfo(accountId))!, owner: OUTSIDER.address });
    const prepared = await prepareWalletGrant(buyer, accountId, { owner: OUTSIDER.address, ...(await planLimits(5n)) });
    const [, , buyerSignature] = OWNER_WRITES.decodeFunctionData('addBuyer', prepared.transactions.at(-1)!.data);
    expect(buyerSignature).toBe(prepared.consent.buyerSignature);
  });

  it('is refused for an account the wallet does not own, one that does not exist or cannot pay, and an expiry past', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const limits = await planLimits(5n);
    const sign = vi.spyOn(chain, 'signBuyerGrant');
    expect(await refusal(prepareWalletGrant(buyer, accountId, { owner: OUTSIDER.address, ...limits }))).toEqual({ code: 'NotAccountOwner', args: [String(accountId), SIGNER.address] });
    expect((await refusal(prepareWalletGrant(buyer, accountId + 9n, { owner: SIGNER.address, ...limits })))?.code).toBe('ERC721NonexistentToken');
    expect(await refusal(prepareWalletGrant(buyer, accountId, { owner: SIGNER.address, ...limits, expiresAt: limits.expiresAt - 40 * DAY })))
      .toEqual({ code: 'InvalidBuyerTerms', args: ['expiresAt'] });
    // An account scheduled in full (its lock live, its cursor at the lock) cannot opt in, whatever its owner sends,
    // while the registered builds refuse such an account.
    const { now } = await chain.getEpochTimes();
    const info = (await chain.getPublishingConvictionAccountInfo(accountId))!;
    vi.spyOn(chain, 'getPublishingConvictionAccountInfo').mockResolvedValue({ ...info, expiresAtTimestamp: now + 30 * DAY });
    vi.spyOn(chain, 'getConvictionAccountLockDurationEpochs').mockResolvedValue(0);
    const subscriptions = vi.spyOn(chain, 'getServiceSubscriptionsVersion').mockResolvedValue('1.2.0');
    expect((await refusal(prepareWalletGrant(buyer, accountId, { owner: SIGNER.address, ...limits })))?.code).toBe('EmissionAlreadyScheduled');
    expect(sign).not.toHaveBeenCalled();
    // With the builds that serve it, it can.
    subscriptions.mockRestore();
    expect((await prepareWalletGrant(buyer, accountId, { owner: SIGNER.address, ...limits })).transactions.at(-1)?.purpose).toBe('add-buyer');
  });

  it('is refused for an account past its expiry, its spending off or on, before anything is signed or kept', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const limits = await planLimits(5n);
    const { expiresAtEpoch } = (await chain.getPublishingConvictionAccountInfo(accountId))!;
    vi.spyOn(chain, 'currentWindowAllowance').mockResolvedValue({ ...(await chain.currentWindowAllowance(accountId)), expired: true });
    const sign = vi.spyOn(chain, 'signBuyerGrant');
    const expired = { code: 'AccountExpired', args: [String(accountId), String(expiresAtEpoch)] };
    // Its spending off: the owner could not turn it on.
    expect(await refusal(prepareWalletGrant(buyer, accountId, { owner: SIGNER.address, ...limits }))).toEqual(expired);
    // On: the grant would land, and fund nothing.
    await chain.setServiceSpending(accountId, true);
    expect(await refusal(prepareWalletGrant(buyer, accountId, { owner: SIGNER.address, ...limits }))).toEqual(expired);
    expect(sign).not.toHaveBeenCalled();
    expect(await consentsView(chain, dir)).toEqual([]);
  });

  it("is refused for an expiry at or before the next epoch's start, the first a plan pays, before anything is signed or kept", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const { epoch, now, endsAt } = await chain.getEpochTimes();
    const sign = vi.spyOn(chain, 'signBuyerGrant');
    const request = { owner: SIGNER.address, maxCostPerEpoch: 5n * TRAC };
    // Live now, ended when the next epoch starts: funding that epoch under it reverts GrantEndsBeforeSubscription.
    for (const expiresAt of [now + DAY, endsAt]) {
      expect(await refusal(prepareWalletGrant(buyer, accountId, { ...request, expiresAt }))).toEqual({ code: 'InvalidBuyerTerms', args: ['expiresAt'] });
    }
    expect(sign).not.toHaveBeenCalled();
    expect(await consentsView(chain, dir)).toEqual([]);
    // A second past that start: the next epoch can be paid.
    expect((await prepareWalletGrant(buyer, accountId, { ...request, expiresAt: endsAt + 1 })).fromEpoch).toBe(epoch + 1);
  });
});
