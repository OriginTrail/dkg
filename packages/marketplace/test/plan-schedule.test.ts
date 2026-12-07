// SPDX-License-Identifier: Apache-2.0
/**
 * The plan's schedule against MockChainAdapter (30-day epochs): every payment
 * the renewal job will make, as the job decides them. The next epoch paid
 * under an earlier plan shows as paid; a plan in force at once also shows the
 * top-up of a funded epoch that lacks its services; the running epoch and the
 * next are checked as the job's funding or top-up would be, a refused top-up
 * shown with the job's refusal, later epochs estimated; an epoch is paid no
 * earlier than the one before it starts, whatever the prefund lead; epochs
 * alike are one step; and the open end says after which epoch the job stops.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type EpochTimes, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, parsePlan, scheduleView, type StandingPlan, type StandingPlanWire } from '../src/index.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const TRAC = 10n ** 18n;
const DAY = 86_400;
const LEAD = 7_200;
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const service = (serviceId: string) => ({ serviceId, serviceClass: 'inference' as const, value: String(10n * TRAC), maxPricePerUnit: '1000' });
const trac = (n: bigint) => ({ wei: String(n * TRAC), trac: ethers.formatEther(n * TRAC) });
const wallet = { kind: 'wallet' };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let times: EpochTimes;
let E: number;
/** The start of epoch `e`. */
const startOf = (e: number) => (e === E ? times.startsAt : times.endsAt + (e - E - 1) * 30 * DAY);
const plan = (services = [A], extra: Partial<StandingPlanWire> = {}, fromEpoch?: number): StandingPlan => ({
  ...parsePlan({ services: services.map(service), source: { kind: 'wallet' }, renew: true, renewUntilEpoch: E + 5, ...extra }),
  ...(fromEpoch !== undefined ? { fromEpoch } : {}),
});
const each = (n: bigint) => ({ each: trac(n).wei, eachTrac: trac(n).trac });
const total = (n: bigint) => ({ total: trac(n).wei, totalTrac: trac(n).trac });

/** An account of the node's own wallet, with service spending on and the wallet as its buyer. */
async function grantedAccount(): Promise<bigint> {
  const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
  await chain.setServiceSpending(accountId, true);
  await chain.addBuyer(
    { accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: times.now + 400 * DAY, nonce: await chain.grantNonce(accountId) },
    '0x', '0x',
  );
  return accountId;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-schedule-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  chain = marketplaceChainOf(mock)!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: LEAD, tickSeconds: 300 } });
  const real = await chain.getEpochTimes();
  // A day into the epoch, so the epoch under way has enough left for the job to fund it.
  times = { ...real, now: real.startsAt + DAY };
  vi.spyOn(chain, 'getEpochTimes').mockResolvedValue(times);
  E = times.epoch;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the plan's schedule", () => {
  it('is empty without a plan', async () => {
    expect(await scheduleView(buyer, null)).toEqual({ epoch: E, fromEpoch: null, renew: false, renewUntilEpoch: null, steps: [], sourceHolds: null });
  });

  it('pays each epoch of a plan from the next one, at the prefund lead, and stops after its last', async () => {
    const { trac: holds } = await chain.getWalletBalances(SIGNER.address);
    expect(await scheduleView(buyer, plan([A], {}, E + 1))).toEqual({
      epoch: E,
      fromEpoch: E + 1,
      renew: true,
      renewUntilEpoch: E + 5,
      steps: [
        { fromEpoch: E + 1, toEpoch: E + 5, state: 'scheduled', at: startOf(E + 1), paysAt: startOf(E + 1) - LEAD, ...each(10n), ...total(50n), budgets: 1, source: wallet },
        { fromEpoch: E + 6, toEpoch: null, state: 'none', at: startOf(E + 6) },
      ],
      sourceHolds: { trac: String(holds), tracTrac: ethers.formatEther(holds) },
    });
  });

  it('pays a later epoch no earlier than the epoch before it starts, when the prefund lead is longer than an epoch', async () => {
    // A 45-day lead: the job funds the next epoch at once, and an epoch after it only once the epoch before it starts.
    buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 45 * DAY, tickSeconds: 300 } });
    expect((await scheduleView(buyer, plan([A], {}, E + 2))).steps).toEqual([
      { fromEpoch: E + 1, toEpoch: E + 1, state: 'none', at: startOf(E + 1) },
      { fromEpoch: E + 2, toEpoch: E + 5, state: 'scheduled', at: startOf(E + 2), paysAt: startOf(E + 1), ...each(10n), ...total(40n), budgets: 1, source: wallet },
      { fromEpoch: E + 6, toEpoch: null, state: 'none', at: startOf(E + 6) },
    ]);
    expect((await scheduleView(buyer, plan([A], {}, E + 1))).steps[0]).toMatchObject({ fromEpoch: E + 1, state: 'scheduled', paysAt: times.now });
  });

  it('shows the next epoch paid under the plan before, and the new plan from the epoch after', async () => {
    await buyer.fund({ epoch: E + 1, source: { kind: 'wallet' }, services: plan().services });
    const { steps } = await scheduleView(buyer, plan([A, B], {}, E + 1));
    expect(steps).toEqual([
      { fromEpoch: E + 1, toEpoch: E + 1, state: 'paid', at: startOf(E + 1), ...each(10n), budgets: 1, source: wallet },
      { fromEpoch: E + 2, toEpoch: E + 5, state: 'scheduled', at: startOf(E + 2), paysAt: startOf(E + 2) - LEAD, ...each(20n), ...total(80n), budgets: 2, source: wallet },
      { fromEpoch: E + 6, toEpoch: null, state: 'none', at: startOf(E + 6) },
    ]);
  });

  it('shows a plan in force at once funding the epoch under way at once, and its top-up of a funded epoch that lacks its services', async () => {
    expect((await scheduleView(buyer, plan())).steps).toEqual([
      { fromEpoch: E, toEpoch: E + 5, state: 'scheduled', at: times.startsAt, paysAt: times.now, ...each(10n), ...total(60n), budgets: 1, source: wallet },
      { fromEpoch: E + 6, toEpoch: null, state: 'none', at: startOf(E + 6) },
    ]);
    await buyer.fund({ epoch: E, source: { kind: 'wallet' }, services: plan().services });
    await buyer.fund({ epoch: E + 1, source: { kind: 'wallet' }, services: plan().services });
    expect((await scheduleView(buyer, plan([A, B]))).steps).toEqual([
      { fromEpoch: E, toEpoch: E, state: 'scheduled', at: times.startsAt, paysAt: times.now, ...each(10n), ...total(10n), budgets: 1, source: wallet },
      { fromEpoch: E + 1, toEpoch: E + 1, state: 'paid', at: startOf(E + 1), ...each(10n), budgets: 1, source: wallet },
      { fromEpoch: E + 1, toEpoch: E + 1, state: 'scheduled', at: startOf(E + 1), paysAt: startOf(E + 1) - LEAD, ...each(10n), ...total(10n), budgets: 1, source: wallet },
      { fromEpoch: E + 2, toEpoch: E + 5, state: 'scheduled', at: startOf(E + 2), paysAt: startOf(E + 2) - LEAD, ...each(20n), ...total(80n), budgets: 2, source: wallet },
      { fromEpoch: E + 6, toEpoch: null, state: 'none', at: startOf(E + 6) },
    ]);
  });

  it("shows a top-up of a funded epoch that the job would refuse as refused, with the job's refusal", async () => {
    await buyer.fund({ epoch: E, source: { kind: 'wallet' }, services: plan().services });
    const upgrade = plan([A, B]);
    // The wallet has no TRAC left for B.
    vi.spyOn(chain, 'getWalletBalances').mockResolvedValue({ eth: 0n, trac: 0n });
    const { steps } = await scheduleView(buyer, upgrade);
    expect(steps[0]).toEqual({
      fromEpoch: E, toEpoch: E, state: 'refused', at: times.startsAt, paysAt: times.now, ...each(10n), budgets: 1, source: wallet, refusal: 'ERC20InsufficientBalance',
    });
    expect(steps.map((s) => s.state)).toEqual(['refused', 'refused', 'scheduled', 'none']);
    // The job's top-up meets the same refusal.
    await buyer.store.writePlan(upgrade);
    await buyer.tick();
    expect(buyer.renewals.get(E)?.refusal?.code).toBe('ERC20InsufficientBalance');
  });

  it('shows the refusal the next epoch would meet, and an account’s cost with its discount after it', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    const source = { kind: 'account' as const, accountId: String(accountId) };
    const { cost, discountBps } = await chain.previewCost(accountId, 10n * TRAC);
    expect(discountBps).toBeGreaterThan(0);
    const schedule = await scheduleView(buyer, plan([A], { source }, E + 1));
    const view = { ...source, discountBps };
    expect(schedule.steps).toEqual([
      { fromEpoch: E + 1, toEpoch: E + 1, state: 'refused', at: startOf(E + 1), paysAt: startOf(E + 1) - LEAD, each: String(cost), eachTrac: ethers.formatEther(cost), budgets: 1, source: view, refusal: 'ServiceSpendingDisabled' },
      { fromEpoch: E + 2, toEpoch: E + 5, state: 'scheduled', at: startOf(E + 2), paysAt: startOf(E + 2) - LEAD, each: String(cost), eachTrac: ethers.formatEther(cost), total: String(cost * 4n), totalTrac: ethers.formatEther(cost * 4n), budgets: 1, source: view },
      { fromEpoch: E + 6, toEpoch: null, state: 'none', at: startOf(E + 6) },
    ]);
    const window = await chain.currentWindowAllowance(accountId);
    expect(schedule.sourceHolds).toEqual({ trac: String(window.baseRemaining + window.topUpBuffer), tracTrac: ethers.formatEther(window.baseRemaining + window.topUpBuffer) });
  });

  it('funds a granted account from the next epoch, its run one step', async () => {
    const accountId = await grantedAccount();
    const { cost } = await chain.previewCost(accountId, 10n * TRAC);
    const funding = plan([A], { source: { kind: 'account', accountId: String(accountId) } }, E + 1);
    const { steps } = await scheduleView(buyer, funding);
    expect(steps.map((s) => [s.fromEpoch, s.toEpoch, s.state, s.each])).toEqual([[E + 1, E + 5, 'scheduled', String(cost)], [E + 6, null, 'none', undefined]]);
    // Once the job funds the next epoch from the account, it shows paid from the account.
    await buyer.fund({ epoch: E + 1, source: funding.source, services: funding.services });
    const paid = (await scheduleView(buyer, funding)).steps[0];
    expect(paid).toMatchObject({ fromEpoch: E + 1, state: 'paid', each: String(cost), source: { kind: 'account', accountId: String(accountId) } });
  });

  it('shows nothing funded before a later first epoch, after a plan that stops renewing, and after one that ended', async () => {
    expect((await scheduleView(buyer, plan([A], {}, E + 3))).steps.map((s) => [s.fromEpoch, s.toEpoch, s.state])).toEqual([
      [E + 1, E + 2, 'none'], [E + 3, E + 5, 'scheduled'], [E + 6, null, 'none'],
    ]);
    // A first epoch past the last: nothing at all.
    expect((await scheduleView(buyer, plan([A], { renewUntilEpoch: E + 2 }, E + 4))).steps.map((s) => [s.fromEpoch, s.toEpoch, s.state])).toEqual([
      [E + 1, null, 'none'],
    ]);
    const once = plan([A], { renew: false, renewUntilEpoch: undefined }, E + 1);
    expect((await scheduleView(buyer, once)).steps).toEqual([{ fromEpoch: E + 1, toEpoch: null, state: 'none', at: startOf(E + 1) }]);
    // A plan whose last epoch is the one under way, too near its end for the job to fund it.
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, now: times.endsAt - 3_600 });
    expect((await scheduleView(buyer, plan([A], { renewUntilEpoch: E }))).steps.map((s) => s.state)).toEqual(['none']);
    await buyer.fund({ epoch: E + 1, source: { kind: 'wallet' }, services: plan().services });
    expect((await scheduleView(buyer, once)).steps.map((s) => [s.fromEpoch, s.toEpoch, s.state])).toEqual([[E + 1, E + 1, 'paid'], [E + 2, null, 'none']]);
  });

  it("estimates an account's epochs at their value when its discount cannot be read, and answers no holdings it cannot read", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    vi.spyOn(chain, 'previewCost').mockRejectedValue(new Error('socket hang up'));
    vi.spyOn(chain, 'currentWindowAllowance').mockRejectedValue(new Error('socket hang up'));
    const schedule = await scheduleView(buyer, plan([A], { source: { kind: 'account', accountId: String(accountId) } }, E + 2));
    expect(schedule.steps[1]).toMatchObject({ fromEpoch: E + 2, state: 'scheduled', ...each(10n) });
    expect(schedule.sourceHolds).toBeNull();
  });
});
