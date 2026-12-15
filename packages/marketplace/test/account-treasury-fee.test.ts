// SPDX-License-Identifier: Apache-2.0
/**
 * An account's purchases while a protocol treasury is set, against MockChainAdapter. With
 * ServiceSubscriptions 1.5.0 and PublishingConviction 10.5.0 or later registered, which fund an account
 * then and pay the treasury fee out of the vault, the buyer funds and tops up from it, shows it able to
 * pay, and prepares a grant on it as it does with no treasury. Beside either older build, which refuses
 * every such funding, it refuses them all (`ServiceFundingPausedTreasuryWired`) before anything is sent,
 * signed or kept. The versions are read only while a treasury is set, and one the node cannot read lets
 * nothing through.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { HubContractNotFoundError, MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, accountView, consentsView, prepareWalletGrant, refusalOf, walletAccountsView, type PlannedService } from '../src/index.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const TREASURY = ethers.getAddress(`0x${'7e'.repeat(20)}`);
const A = `0x${'0a'.repeat(32)}`;
const service = (value: bigint): PlannedService => ({ serviceId: A, serviceClass: 1, value, maxPricePerUnit: 10n ** 9n });
const WIRED = { code: 'ServiceFundingPausedTreasuryWired', args: [TREASURY] };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-treasury-fee-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  chain = marketplaceChainOf(mock)!;
  buyer = new Buyer({
    chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => refusalOf(err));

/** An account of the node's own wallet, with service spending on and the wallet as its buyer. */
async function grantedAccount(): Promise<bigint> {
  const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
  await chain.setServiceSpending(accountId, true);
  const { now } = await chain.getEpochTimes();
  await chain.addBuyer(
    { accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: now + 90 * DAY, nonce: await chain.grantNonce(accountId) },
    '0x', '0x',
  );
  return accountId;
}

/** The Hub names these builds from now on: a version, or an error its read fails with. */
function registered(subscriptions: string | Error, publishing: string | Error) {
  const read = (v: string | Error) => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
  return {
    subscriptions: vi.spyOn(chain, 'getServiceSubscriptionsVersion').mockImplementation(() => read(subscriptions)),
    publishing: vi.spyOn(chain, 'getPublishingConvictionVersion').mockImplementation(() => read(publishing)),
  };
}

const grantLimits = async () => ({ maxCostPerEpoch: 70n * TRAC, expiresAt: (await chain.getEpochTimes()).endsAt + DAY });

describe('an account while a protocol treasury is set', () => {
  it('is shown able to pay and granted once ServiceSubscriptions 1.5.0 and PublishingConviction 10.5.0 or later are registered, and funded and topped up at its own cost', async () => {
    const accountId = await grantedAccount();
    vi.spyOn(chain, 'getProtocolTreasury').mockResolvedValue(TREASURY);
    for (const [subscriptions, publishing] of [['1.5.0', '10.5.0'], ['1.10.0', '10.10.0'], ['2.0.0', '11.0.0']]) {
      const versions = registered(subscriptions, publishing);
      const pair = `${subscriptions} ${publishing}`;
      expect(await accountView(buyer, accountId), pair).toMatchObject({ serviceCapable: true, serviceSpending: true });
      const listed = (await walletAccountsView(buyer, SIGNER.address)).accounts.find((a) => a.accountId === String(accountId));
      expect(listed, pair).toMatchObject({ serviceCapable: true });
      // The owner's wallet turns spending on and adds the buyer wallet, as it would with no treasury.
      const { accountId: fresh } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
      const prepared = await prepareWalletGrant(buyer, fresh, { owner: SIGNER.address, ...(await grantLimits()) });
      expect(prepared.transactions.map((t) => t.purpose), pair).toEqual(['service-spending', 'add-buyer']);
      versions.subscriptions.mockRestore();
      versions.publishing.mockRestore();
    }

    // The account pays its cost at its tier, as with no treasury: the contracts take the fee out of the vault.
    registered('1.5.0', '10.5.0');
    const { epoch } = await chain.getEpochTimes();
    const request = { epoch, source: { kind: 'account' as const, accountId }, services: [service(10n * TRAC)] };
    expect(await buyer.dryRun(request)).toEqual({ epoch, source: request.source, value: 10n * TRAC, cost: 7n * TRAC, discountBps: 3000 });
    const [fund, topUp] = [vi.spyOn(chain, 'fundFromAccount'), vi.spyOn(chain, 'topUpFromAccount')];
    const { subscriptionId } = await buyer.fund(request);
    await buyer.topUp(subscriptionId, [service(20n * TRAC)]);
    expect([fund.mock.calls.length, topUp.mock.calls.length]).toEqual([1, 1]);
    expect((await chain.getSubscription(subscriptionId))!.cost).toBe(21n * TRAC);
  });

  it('is refused, with nothing sent, signed or kept, beside a ServiceSubscriptions older than 1.5.0 or a PublishingConviction older than 10.5.0', async () => {
    const accountId = await grantedAccount();
    const { epoch } = await chain.getEpochTimes();
    const request = { epoch, source: { kind: 'account' as const, accountId }, services: [service(10n * TRAC)] };
    // A subscription funded before the treasury was set, which a top-up would add to.
    const { subscriptionId } = await buyer.fund(request);
    const { accountId: fresh } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const notRegistered = (name: string) => new HubContractNotFoundError(name, '0xhub');
    // Either build older, either one not registered, or a version that is not major.minor.patch.
    for (const [subscriptions, publishing, readsPublishing] of [
      ['1.4.0', '10.4.0', false],
      ['1.4.0', '10.5.0', false],
      ['1.4.99', '10.99.0', false],
      ['1.5.0', '10.4.0', true],
      ['1.5.0', '10.4.99', true],
      ['1.5.0-rc.1', '10.5.0', false],
      [notRegistered('ServiceSubscriptions'), '10.5.0', false],
      ['1.5.0', notRegistered('PublishingConviction'), true],
    ] as const) {
      vi.restoreAllMocks();
      const reads = registered(subscriptions, publishing);
      vi.spyOn(chain, 'getProtocolTreasury').mockResolvedValue(TREASURY);
      const sends = (['fundFromAccount', 'topUpFromAccount', 'setServiceSpending', 'addBuyer'] as const).map((name) => vi.spyOn(chain, name));
      const pair = `${String(subscriptions)} ${String(publishing)}`;

      expect(await accountView(buyer, accountId), pair).toMatchObject({ serviceCapable: false, refusal: 'ServiceFundingPausedTreasuryWired' });
      expect(await refusal(buyer.fund({ ...request, epoch: epoch + 1 })), pair).toEqual(WIRED);
      expect(await refusal(buyer.topUp(subscriptionId, [service(TRAC)])), pair).toEqual(WIRED);
      expect(await refusal(prepareWalletGrant(buyer, fresh, { owner: SIGNER.address, ...(await grantLimits()) })), pair).toEqual(WIRED);
      for (const send of sends) expect(send, pair).not.toHaveBeenCalled();
      // PublishingConviction is read only once ServiceSubscriptions is new enough.
      expect(reads.publishing.mock.calls.length > 0, pair).toBe(readsPublishing);
    }
    expect(await consentsView(chain, dir)).toEqual([]);
  });

  it('reads no version while no treasury is set, and lets nothing through on a version it cannot read', async () => {
    const accountId = await grantedAccount();
    const { epoch } = await chain.getEpochTimes();
    const request = { epoch, source: { kind: 'account' as const, accountId }, services: [service(10n * TRAC)] };
    const unset = registered('1.4.0', '10.4.0');
    expect(await buyer.dryRun(request)).not.toHaveProperty('refusal');
    expect(await accountView(buyer, accountId)).toMatchObject({ serviceCapable: true });
    expect([unset.subscriptions.mock.calls.length, unset.publishing.mock.calls.length]).toEqual([0, 0]);

    // A transport fault says nothing about the build: the funding fails with it, nothing is sent, and the view
    // says it cannot tell.
    vi.restoreAllMocks();
    const fault = new Error('fetch failed');
    registered(fault, '10.5.0');
    vi.spyOn(chain, 'getProtocolTreasury').mockResolvedValue(TREASURY);
    const send = vi.spyOn(chain, 'fundFromAccount');
    await expect(buyer.fund(request)).rejects.toBe(fault);
    expect(refusalOf(fault)).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await accountView(buyer, accountId)).toMatchObject({ serviceCapable: false, capabilityUnknown: true });
  });
});
