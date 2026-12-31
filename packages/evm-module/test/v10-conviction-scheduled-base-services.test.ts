// Accounts that PublishingConviction 10.0.8 or 10.1.0 scheduled in full pay for
// services from their current window's base again, up to a cap per window, then
// from their top-up buffer (PublishingConviction 10.4.0, ServiceSubscriptions
// 1.4.0, ServiceSpendingStorage 1.0.0; since ServiceSpendingStorage 1.1.0 the
// cap is ParametersStorage's), end to end on the real account
// and service stacks. Their base is already the staker pool's, so the base part
// of a spend is recorded as moved from the staker pool along the curve its window
// was booked on, one amount per epoch, and the cost is counted once, in the
// query/inference pool.
//
// Covered:
//   - a spend from the base, up to the room the cap leaves the window, then
//     from the buffer: `windowSpent` and the cap's counter written, the cost
//     under its subscription's epoch, nothing credited to the staker pool, and
//     the base part recorded along the window's curve;
//   - the curve mirrors the 10.0.8 booking epoch by epoch: a spend of a
//     window's whole base moves exactly what the schedule put in each of
//     its epochs, in every window of the lock, the last with the dust;
//   - the schedule books a treasury fee only while a treasury recipient is
//     wired; with none, as on every chain, the whole base is the staker pool's,
//     so spending it on services takes no epoch past its pool;
//   - an account scheduled while a recipient was wired spends none of its base
//     on services, whose staker share its schedule booked less the fee: its
//     buffer pays, the fee on the whole cost, and the vault holds every TRAC
//     owed; that holds for a schedule made in the network's first epoch,
//     which finalizes no shard, and once anything is booked to the treasury
//     shard after it, no account scheduled in full spends its base on
//     services, one scheduled with no fee included (PublishingConviction
//     10.5.0);
//   - coverServiceCost returns what the fee is taken on (10.5.0);
//   - rounding: a window spent in awkward pieces moves no more than the
//     booking put in its first and middle epochs, at most a few wei a spend
//     more in its last, and exactly what was spent;
//   - no spend reaches an epoch that has ended;
//   - a cap of 0 is 10.3.0: the buffer alone pays, with the same refusal, and
//     nothing is recorded;
//   - the cap is ParametersStorage's, set as its other settings, and takes
//     effect only while StakingV10 reads the storage, whatever it is set to;
//     only the Hub's PublishingConviction records a spend,
//     and the storage checks the sum, the cap and the epoch itself;
//   - the views: what a service spend may take from the base, and
//     getRemainingAllowance as before;
//   - publishing and services share the window's base, the discount tier
//     applies to the cap, and a use-time account is untouched by it.
//
// The buffer-only suite, v10-conviction-scheduled-services.test.ts, runs with
// the cap at 0, where these accounts pay from their buffer alone. The
// claims that read the pools net of the spends are in v10-service-spending-claims.test.ts,
// and conservation over a whole lock in v10-conviction-conservation.test.ts.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ContractTransactionReceipt } from 'ethers';
import hre from 'hardhat';

import { PublishingConvictionScheduleHarness, ServiceSpendingStorage } from '../typechain';
import { STAKER_SHARD_ID, TREASURY_SHARD_ID, eventsOf, poolCredits } from './helpers/account-stack';
import { CLASS_INFERENCE, TRAC, Terms, budget, subscriptionIdOf } from './helpers/conviction-service';
import { ServiceHelpers, ServiceStack, deployServiceStack, serviceHelpers } from './helpers/conviction-service-stack';
import { deployScheduleHarness, spendCurve, registerServiceSpendingStorage } from './helpers/scheduled-accounts';

// No discount, so a cost equals its value; the window allowance is 1,000 TRAC,
// and window 11 books 5 wei of dust on top.
const SMALL = 12_000n * TRAC + 5n;
// The 75 % tier.
const LARGE = 1_000_000n * TRAC;
// A limit that no test of the spend itself reaches.
const WIDE: Partial<Terms> = { maxCostPerEpoch: 50_000n * TRAC };
const CAP = 100n * TRAC;

/** This suite's own fixture, so loadFixture keeps a snapshot for it alone. */
async function deployFixture() {
  const stack = await deployServiceStack();
  return {
    ...stack,
    Harness: await deployScheduleHarness(stack.Hub),
    Spending: await registerServiceSpendingStorage(stack.Hub),
  };
}

describe('@integration Accounts scheduled in full pay for services from their base up to a cap per window (PublishingConviction 10.4.0)', function () {
  let f: ServiceStack;
  let Harness: PublishingConvictionScheduleHarness;
  let Spending: ServiceSpendingStorage;
  let h: ServiceHelpers;

  let epLen: bigint;
  let lock: bigint;
  let hubOwner: SignerWithAddress;
  let owner: SignerWithAddress;
  let buyer: SignerWithAddress;
  let agent: SignerWithAddress;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    const fixture = await loadFixture(deployFixture);
    f = fixture;
    Harness = fixture.Harness;
    Spending = fixture.Spending;
    epLen = await f.Chronos.epochLength();
    lock = await f.Params.publishingConvictionEpochs();
    hubOwner = f.accounts[0];
    owner = f.accounts[20];
    buyer = f.accounts[21];
    agent = f.accounts[22];
    h = serviceHelpers({ f, owner, buyer, epLen, lock });
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * An account of `owner` scheduled in full, as 10.0.8 or 10.1.0 left it, which
   * the owner then opts in, adding `buyer`. `booking` is the schedule's receipt.
   */
  const openScheduled = async (committed: bigint = SMALL) => {
    const { accountId, createdAt } = await h.createAccountFor(owner, committed);
    const booking = (await (await Harness.scheduleInFull(accountId)).wait())!;
    expect((await f.PCS.getAccount(accountId)).lastSettledWindow).to.equal(lock);
    await f.SS.connect(owner).setServiceSpending(accountId, true);
    await h.addBuyerAs(await h.termsFor(accountId, buyer.address, WIDE), buyer);
    return { accountId, createdAt, booking };
  };

  const setCap = (cap: bigint) => f.Params.connect(hubOwner).setBaseServiceCapPerWindow(cap);

  const curve = (createdAt: bigint, window: bigint, amount: bigint) =>
    spendCurve(f.Chronos, createdAt, window, amount, lock, epLen);

  /** The storage's spends of `count` epochs from `first`. */
  const spendsFrom = async (first: bigint, count: bigint) => {
    const out: bigint[] = [];
    for (let e = first; e < first + count; e++) out.push(await Spending.epochServiceSpend(e));
    return out;
  };

  /** A top-up of the buyer's subscription of `epoch`: another spend. */
  const topUpSub = async (epoch: bigint, value: bigint, plan: string) =>
    (await (
      await f.SS.connect(buyer).topUpFromAccount(
        subscriptionIdOf(buyer.address, epoch),
        [budget(0, CLASS_INFERENCE, value)],
        hre.ethers.id(plan),
      )
    ).wait())!;

  /** The spend a receipt recorded in the storage, if any. */
  const recorded = (receipt: ContractTransactionReceipt) =>
    eventsOf(receipt, Spending, 'BaseServiceSpendRecorded').map((r) => ({
      accountId: r.accountId as bigint,
      window: r.window as bigint,
      amount: r.amount as bigint,
      firstEpoch: r.firstEpoch as bigint,
      perEpoch: [...(r.epochSpends as bigint[])],
    }));

  /** The per-epoch amounts the schedule booked for window `w`, from its receipt: each window books up to three ranges, in window order. */
  const bookedWindow = async (booking: ContractTransactionReceipt, createdAt: bigint, w: bigint, amount: bigint) => {
    const model = await curve(createdAt, w, amount);
    const perEpoch = Array.from({ length: Number(lock) + 1 }, () => 0n);
    for (const [start, end, total] of poolCredits(f.ES, booking)) {
      if (start < model.firstEpoch || end > model.firstEpoch + lock) continue;
      // Window w's own ranges: the anchor alone, the 11 full epochs, the last alone.
      const isFirst = start === model.firstEpoch && end === model.firstEpoch;
      const isFull = start === model.firstEpoch + 1n && end === model.firstEpoch + lock - 1n;
      const isLast = start === model.firstEpoch + lock && end === model.firstEpoch + lock;
      if (!isFirst && !isFull && !isLast) continue;
      for (let e = start; e <= end; e++) perEpoch[Number(e - model.firstEpoch)] = total / (end - start + 1n);
    }
    return { firstEpoch: model.firstEpoch, perEpoch };
  };

  /** Publish through the NFT as KnowledgeAssetsLifecycle does, from `agent`, registered on the account. */
  const publish = async (accountId: bigint, baseCost: bigint) => {
    if ((await f.PCS.agentToAccountId(agent.address)) !== accountId) {
      await f.NFT.connect(owner).registerAgent(accountId, agent.address);
    }
    const kal = await h.impersonate(await f.KAL.getAddress());
    return f.NFT.connect(kal).coverPublishingCost(agent.address, baseCost, await h.epochNow(), lock);
  };

  const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

  // -------------------------------------------------------------------------
  // The spend
  // -------------------------------------------------------------------------

  it("funds from the base up to the cap's room, then from the buffer, and records each base part as moved from the staker pool along the window's curve", async () => {
    const { accountId, createdAt } = await openScheduled();
    await setCap(CAP);
    await h.topUp(accountId, 50n * TRAC);
    const e0 = await h.epochNow();

    const first = await h.fund(await h.inference(accountId, 60n * TRAC));
    const second = await topUpSub(e0, 70n * TRAC, 'plan-two');
    const third = await topUpSub(e0, 10n * TRAC, 'plan-three');

    const spends = [];
    for (const receipt of [first.receipt, second, third]) {
      const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
      spends.push([covered.cost, covered.spentFromWindow, covered.spentFromTopUp]);
      // Nothing is credited to the staker pool, and no window is booked.
      expect(await h.creditedRanges(receipt)).to.deep.equal([]);
      expect(eventsOf(receipt, f.PC, 'EmissionScheduled')).to.have.length(0);
    }
    expect(spends).to.deep.equal([
      [60n * TRAC, 60n * TRAC, 0n],
      [70n * TRAC, 40n * TRAC, 30n * TRAC],
      [10n * TRAC, 0n, 10n * TRAC],
    ]);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(CAP);
    expect(await Spending.windowBaseServiceSpent(accountId, 0n)).to.equal(CAP);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(10n * TRAC);
    // The whole cost of each, base and buffer, in the query/inference pool.
    expect(await f.QIS.accountFunding(e0)).to.equal(140n * TRAC);

    // Each base part along window 0's curve, from the epoch the window closes in.
    const a = await curve(createdAt, 0n, 60n * TRAC);
    const b = await curve(createdAt, 0n, 40n * TRAC);
    expect(recorded(first.receipt)).to.deep.equal([{ accountId, window: 0n, amount: 60n * TRAC, ...a }]);
    expect(recorded(second)).to.deep.equal([{ accountId, window: 0n, amount: 40n * TRAC, ...b }]);
    expect(recorded(third)).to.deep.equal([]);
    expect(a.firstEpoch >= e0).to.equal(true);
    const stored = await spendsFrom(a.firstEpoch, lock + 1n);
    expect(stored).to.deep.equal(a.perEpoch.map((x, i) => x + b.perEpoch[i]));
    expect(sum(stored)).to.equal(CAP);
    // Nothing outside the curve.
    expect(await Spending.epochServiceSpend(a.firstEpoch - 1n)).to.equal(0n);
    expect(await Spending.epochServiceSpend(a.firstEpoch + lock + 1n)).to.equal(0n);
  });

  it("mirrors the 10.0.8 booking epoch by epoch: a window's whole base, spent on services, takes back exactly what the schedule put in each of its epochs, in every window, the last with its dust", async () => {
    const { accountId, createdAt, booking } = await openScheduled();
    const B = SMALL / lock;
    const dust = SMALL - B * lock;
    expect(dust).to.equal(5n);
    await setCap(B);

    for (let w = 0n; w < lock; w++) {
      if (w > 0n) await time.increaseTo(createdAt + w * epLen + 60n);
      const { receipt } = await h.fund(await h.inference(accountId, B));
      const [spend] = recorded(receipt);
      const booked = await bookedWindow(booking, createdAt, w, w === lock - 1n ? B + dust : B);
      expect(spend.window, `window ${w}`).to.equal(w);
      expect(spend.amount).to.equal(B);
      expect(spend.firstEpoch, `window ${w}`).to.equal(booked.firstEpoch);
      expect(spend.firstEpoch >= (await h.epochNow()), `window ${w}`).to.equal(true);
      if (w < lock - 1n) {
        // Exactly what the schedule booked for the window, epoch by epoch.
        expect(spend.perEpoch, `window ${w}`).to.deep.equal(booked.perEpoch);
      } else {
        // The window's base, without the 5 wei of dust the schedule booked on top: the dust stays the stakers'.
        expect(spend.perEpoch.slice(0, Number(lock)), `window ${w}`).to.deep.equal(booked.perEpoch.slice(0, Number(lock)));
        expect(booked.perEpoch[Number(lock)] - spend.perEpoch[Number(lock)]).to.equal(dust);
      }
      // The window's base is spent: publishing from it finds none left.
      expect(await f.PCS.windowSpent(accountId, w)).to.equal(B);
      expect(await f.PC.serviceBaseRemaining(accountId)).to.equal(0n);
    }
    // Over the lock, the spends add up to every window's base: the commitment less its dust.
    const first = (await curve(createdAt, 0n, B)).firstEpoch;
    expect(sum(await spendsFrom(first, 2n * lock + 1n))).to.equal(SMALL - dust);
  });

  it('a schedule books a treasury fee only while a treasury recipient is wired: at 300 bps with none, the whole base is the staker pool\'s, so services spending every window\'s base take no epoch past its pool and leave the treasury nothing to collect', async () => {
    // The fee as Base and Gnosis mainnet hold it, with the recipient unset, as on every chain.
    await f.Params.setProtocolTreasuryFee(300);
    expect(await f.Params.protocolTreasury()).to.equal(hre.ethers.ZeroAddress);
    const { accountId, createdAt, booking } = await openScheduled();
    const [schedule] = eventsOf(booking, Harness, 'EmissionScheduled');
    expect([schedule.scheduled, schedule.treasuryFee]).to.deep.equal([SMALL, 0n]);
    expect(poolCredits(f.ES, booking, TREASURY_SHARD_ID)).to.deep.equal([]);

    const B = SMALL / lock;
    await setCap(B);
    for (let w = 0n; w < lock; w++) {
      if (w > 0n) await time.increaseTo(createdAt + w * epLen + 60n);
      await h.fund(await h.inference(accountId, B));
    }
    const first = (await curve(createdAt, 0n, B)).firstEpoch;
    const last = first + 2n * lock;
    for (let e = first; e <= last; e++) {
      const spent = await Spending.epochServiceSpend(e);
      const pool = await f.ES.getEpochPool(STAKER_SHARD_ID, e);
      expect(spent <= pool, `epoch ${e}: spends ${spent} over its pool ${pool}`).to.equal(true);
    }
    expect(sum(await spendsFrom(first, last - first + 1n))).to.equal(B * lock);
    expect(await f.ES.getEpochRangePool(TREASURY_SHARD_ID, first, last)).to.equal(0n);

    // Only a wired recipient splits a fee off at schedule time: 3 % of each window, 360 TRAC in all, which the base
    // spent on services would then not cover.
    await f.Params.setProtocolTreasury(f.accounts[9].address);
    const { accountId: withFee } = await h.createAccountFor(owner, SMALL);
    const split = eventsOf((await (await Harness.scheduleInFull(withFee)).wait())!, Harness, 'EmissionScheduled');
    expect([split[0].scheduled, split[0].treasuryFee]).to.deep.equal([SMALL - 360n * TRAC, 360n * TRAC]);
  });

  it("an account scheduled while a treasury recipient was wired, in the network's first epoch, spends none of its base on services, whose staker share the schedule booked less the fee: every window's base, spent on services, comes from its buffer and pays the fee on the whole cost, and every TRAC owed stays in the vault", async () => {
    const treasury = f.accounts[9];
    await f.Params.setProtocolTreasuryFee(300);
    await f.Params.setProtocolTreasury(treasury.address);
    const vault = await f.Vault.getAddress();
    const vaultBefore = await f.Token.balanceOf(vault);
    const { accountId, createdAt, booking } = await openScheduled();
    const [schedule] = eventsOf(booking, Harness, 'EmissionScheduled');
    expect([schedule.scheduled, schedule.treasuryFee]).to.deep.equal([SMALL - 360n * TRAC, 360n * TRAC]);
    // The first epoch finalizes no shard, so only what the treasury shard holds shows the fee.
    expect((await f.PCS.getAccount(accountId)).createdAtEpoch).to.equal(1n);
    expect(await f.ES.lastFinalizedEpoch(TREASURY_SHARD_ID)).to.equal(0n);

    const B = SMALL / lock;
    await setCap(B);
    expect(await f.PC.serviceBaseRemaining(accountId)).to.equal(0n);
    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, B)))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, await h.epochNow(), B, 0n);

    // Every window's base, spent on services from the buffer, each spend paying the fee on its whole cost.
    await h.topUp(accountId, B * lock);
    const fee = (B * 300n) / 10_000n;
    const treasuryBefore = await f.Token.balanceOf(treasury.address);
    for (let w = 0n; w < lock; w++) {
      if (w > 0n) await time.increaseTo(createdAt + w * epLen + 60n);
      expect((await f.SS.currentWindowAllowance(accountId))[1], `window ${w}`).to.equal(0n);
      const { receipt, subscriptionId } = await h.fund(await h.inference(accountId, B));
      const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
      expect([covered.spentFromWindow, covered.spentFromTopUp], `window ${w}`).to.deep.equal([0n, B]);
      expect([...eventsOf(receipt, f.SS, 'SubscriptionFeePaid')[0]]).to.deep.equal([subscriptionId, treasury.address, fee]);
      expect(recorded(receipt), `window ${w}`).to.deep.equal([]);
    }
    expect(await f.PCS.topUpBalance(accountId)).to.equal(0n);

    // Nothing moved out of the staker pool, which holds the schedule's net part, the treasury shard its fee.
    const first = (await curve(createdAt, 0n, B)).firstEpoch;
    expect(sum(await spendsFrom(first, 2n * lock + 1n))).to.equal(0n);
    const credited = (shard: bigint) => sum(poolCredits(f.ES, booking, shard).map(([, , amount]) => amount));
    expect([credited(STAKER_SHARD_ID), credited(TREASURY_SHARD_ID)]).to.deep.equal([SMALL - 360n * TRAC, 360n * TRAC]);
    // The query/inference pool owes the spends less their fees, which the treasury received; the vault holds
    // the commitment and the top-up less those fees, what the three pools are owed.
    let due = 0n;
    for (let e = 1n; e <= (await h.epochNow()) + 1n; e++) due += await f.QIS.accountFunding(e);
    const received = (await f.Token.balanceOf(treasury.address)) - treasuryBefore;
    expect([due, received]).to.deep.equal([lock * (B - fee), lock * fee]);
    expect((await f.Token.balanceOf(vault)) - vaultBefore).to.equal(SMALL + lock * B - received);
    expect(credited(STAKER_SHARD_ID) + credited(TREASURY_SHARD_ID) + due + received).to.equal(SMALL + lock * B);
  });

  it("once anything is booked to the treasury shard after the network's first epoch, no account scheduled in full spends its base on services, since no schedule's split can be told: one scheduled with no fee pays from its buffer from then on, the fee on the whole cost", async () => {
    const treasury = f.accounts[9];
    await f.Params.setProtocolTreasuryFee(300);
    await time.increase(epLen);
    const { accountId } = await openScheduled();
    expect((await f.PCS.getAccount(accountId)).createdAtEpoch > 1n).to.equal(true);
    await setCap(CAP);
    // Scheduled with no recipient wired, so its whole base is the staker pool's: services spend it up to the cap.
    const { receipt: before } = await h.fund(await h.inference(accountId, 10n * TRAC));
    expect(recorded(before).map((r) => r.amount)).to.deep.equal([10n * TRAC]);
    // Wiring a recipient books nothing by itself.
    await f.Params.setProtocolTreasury(treasury.address);
    expect(await f.PC.serviceBaseRemaining(accountId)).to.equal(CAP - 10n * TRAC);

    // An account paying at use time books its first window, unspent, once it closes: the net part to the staker
    // shard and the fee to the treasury shard, which that finalizes.
    const { accountId: atUse } = await h.createAccountFor(owner, SMALL);
    await time.increase(epLen + 60n);
    const settled = (await (await f.PC.settle(atUse)).wait())!;
    expect(poolCredits(f.ES, settled, TREASURY_SHARD_ID)).to.not.deep.equal([]);
    expect((await f.ES.lastFinalizedEpoch(TREASURY_SHARD_ID)) > 0n).to.equal(true);

    expect(await f.PC.serviceBaseRemaining(accountId)).to.equal(0n);
    expect((await f.SS.currentWindowAllowance(accountId))[1]).to.equal(0n);
    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, 1n)))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, await h.epochNow(), 1n, 0n);
    await h.topUp(accountId, 20n * TRAC);
    const { receipt, subscriptionId } = await h.fund(await h.inference(accountId, 20n * TRAC));
    const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([0n, 20n * TRAC]);
    expect(recorded(receipt)).to.deep.equal([]);
    expect([...eventsOf(receipt, f.SS, 'SubscriptionFeePaid')[0]]).to.deep.equal([
      subscriptionId,
      treasury.address,
      (20n * TRAC * 300n) / 10_000n,
    ]);
  });

  it('coverServiceCost returns what the treasury fee is taken on: the top-up part for an account scheduled in full, the whole cost for one paying at use time', async () => {
    const { accountId } = await openScheduled();
    await setCap(CAP);
    await h.topUp(accountId, 50n * TRAC);
    const ss = await h.impersonate(await f.SS.getAddress());
    const id = hre.ethers.id('fee-basis');
    const scheduled = await f.PC.connect(ss).coverServiceCost.staticCall(accountId, buyer.address, id, 130n * TRAC);
    expect([scheduled.cost, scheduled.spentFromWindow, scheduled.spentFromTopUp, scheduled.feeBasis]).to.deep.equal([
      130n * TRAC,
      CAP,
      30n * TRAC,
      30n * TRAC,
    ]);
    const { accountId: atUse } = await h.createAccountFor(owner, SMALL);
    const spend = await f.PC.connect(ss).coverServiceCost.staticCall(atUse, buyer.address, id, 130n * TRAC);
    expect([spend.cost, spend.spentFromWindow, spend.spentFromTopUp, spend.feeBasis]).to.deep.equal([
      130n * TRAC,
      130n * TRAC,
      0n,
      130n * TRAC,
    ]);
  });

  it('a window spent in awkward pieces moves no more than it booked in its first and middle epochs, a few wei a spend more at most in its last, and exactly what was spent', async () => {
    const { accountId, createdAt, booking } = await openScheduled();
    const B = SMALL / lock;
    await setCap(B);
    const e0 = await h.epochNow();
    const pieces = [1n, 7n, 11n, 13n, 333_333_333_333_333_333_333n, 12n * TRAC + 11n, 999_999_999_999_999_999n];
    pieces.push(B - sum(pieces));

    await h.fund(await h.inference(accountId, pieces[0]));
    for (let i = 1; i < pieces.length; i++) await topUpSub(e0, pieces[i], `piece-${i}`);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(B);

    const booked = await bookedWindow(booking, createdAt, 0n, B);
    const stored = await spendsFrom(booked.firstEpoch, lock + 1n);
    // The sum of the pieces' own curves, each from the window's close.
    const expected = Array.from({ length: Number(lock) + 1 }, () => 0n);
    for (const p of pieces) (await curve(createdAt, 0n, p)).perEpoch.forEach((x, i) => (expected[i] += x));
    expect(stored).to.deep.equal(expected);
    expect(sum(stored)).to.equal(B);
    for (let i = 0; i < Number(lock); i++) {
      expect(stored[i] <= booked.perEpoch[i], `epoch ${i} of the curve`).to.equal(true);
    }
    const over = stored[Number(lock)] - booked.perEpoch[Number(lock)];
    expect(over <= 13n * BigInt(pieces.length)).to.equal(true);
    // What the first and middle epochs keep back is what the last takes over.
    expect(sum(booked.perEpoch) - sum(stored)).to.equal(0n);
  });

  it('records no spend in an epoch that has ended: each starts in the epoch its window closes in, and the storage refuses an earlier one', async () => {
    const { accountId, createdAt } = await openScheduled();
    await setCap(CAP);
    for (let w = 0n; w < lock; w++) {
      // Late in each window: its close is in this epoch or the next.
      await time.increaseTo(createdAt + (w + 1n) * epLen - 30n);
      const { receipt } = await h.fund(await h.inference(accountId, TRAC));
      const [spend] = recorded(receipt);
      const now = await h.epochNow();
      expect(spend.firstEpoch >= now, `window ${w}`).to.equal(true);
      expect(spend.firstEpoch).to.equal(await f.Chronos.epochAtTimestamp(createdAt + (w + 1n) * epLen));
    }

    // Straight from the Hub's PublishingConviction, one epoch too early.
    const pc = await h.impersonate(await f.PC.getAddress());
    const now = await h.epochNow();
    await expect(Spending.connect(pc).recordBaseServiceSpend(accountId, 0n, 1n, now - 1n, [1n]))
      .to.be.revertedWithCustomError(Spending, 'EpochEnded')
      .withArgs(now - 1n, now);
  });

  // -------------------------------------------------------------------------
  // The cap
  // -------------------------------------------------------------------------

  it('a cap of 0, as deployed, is 10.3.0: the buffer alone pays, with the same refusal, and nothing is recorded', async () => {
    const { accountId } = await openScheduled();
    expect(await f.Params.baseServiceCapPerWindow()).to.equal(0n);
    expect(await Spending.effectiveBaseServiceCap()).to.equal(0n);
    const e0 = await h.epochNow();

    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, 1n)))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, e0, 1n, 0n);
    await h.topUp(accountId, 10n * TRAC);
    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, 10n * TRAC + 1n)))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, e0, 10n * TRAC + 1n, 10n * TRAC);

    const { receipt } = await h.fund(await h.inference(accountId, 6n * TRAC));
    const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([0n, 6n * TRAC]);
    expect(recorded(receipt)).to.deep.equal([]);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(0n);
    expect(await Spending.windowBaseServiceSpent(accountId, 0n)).to.equal(0n);
    expect(await f.SS.currentWindowAllowance(accountId)).to.deep.equal([0n, 0n, 4n * TRAC, false]);
  });

  it("the cap is ParametersStorage's, and takes effect only while the Hub's StakingV10 reads the storage", async () => {
    // As every ParametersStorage setting: the Hub owner, or the Hub through forwardCall, and no one else.
    await expect(f.Params.connect(owner).setBaseServiceCapPerWindow(CAP)).to.be.revertedWith(
      'Only Hub Owner, Hub, or Multisig Owner can call',
    );
    await f.Hub.forwardCall(
      await f.Params.getAddress(),
      f.Params.interface.encodeFunctionData('setBaseServiceCapPerWindow', [CAP / 2n]),
    );
    expect(await f.Params.baseServiceCapPerWindow()).to.equal(CAP / 2n);
    expect(await Spending.effectiveBaseServiceCap()).to.equal(CAP / 2n);
    await expect(setCap(CAP)).to.emit(f.Params, 'ParameterChanged').withArgs('baseServiceCapPerWindow', CAP);
    expect(await f.StakingV10.serviceSpendingStorage()).to.equal(await Spending.getAddress());
    expect(await Spending.effectiveBaseServiceCap()).to.equal(CAP);

    const { accountId } = await openScheduled();
    await h.topUp(accountId, 20n * TRAC);

    // A StakingV10 that does not read the storage, as one before 10.2.0: no base for services, whatever the cap is set
    // to.
    const staking = await f.StakingV10.getAddress();
    const standIn = await (await hre.ethers.getContractFactory('ServiceSpendingStorage')).deploy(await f.Hub.getAddress());
    await f.Hub.setContractAddress('StakingV10', await standIn.getAddress());
    expect(await Spending.effectiveBaseServiceCap()).to.equal(0n);
    expect(await Spending.baseServiceRoom(accountId, 0n)).to.equal(0n);
    expect(await f.PC.serviceBaseRemaining(accountId)).to.equal(0n);
    await setCap(2n * CAP);
    expect(await Spending.effectiveBaseServiceCap()).to.equal(0n);
    const { receipt } = await h.fund(await h.inference(accountId, 5n * TRAC));
    const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([0n, 5n * TRAC]);
    expect(recorded(receipt)).to.deep.equal([]);
    // 0 switches it off whatever StakingV10 reads.
    await expect(setCap(0n)).to.emit(f.Params, 'ParameterChanged').withArgs('baseServiceCapPerWindow', 0n);

    await f.Hub.setContractAddress('StakingV10', staking);
    expect(await Spending.effectiveBaseServiceCap()).to.equal(0n);
    await setCap(CAP);
    expect(await f.PC.serviceBaseRemaining(accountId)).to.equal(CAP);
  });

  it("only the Hub's PublishingConviction records a spend, and the storage checks the amount, the sum, the cap and the epoch itself", async () => {
    const { accountId } = await openScheduled();
    await setCap(CAP);
    const now = await h.epochNow();
    const harness = await h.impersonate(await Harness.getAddress());
    for (const caller of [hubOwner, owner, harness]) {
      await expect(Spending.connect(caller).recordBaseServiceSpend(accountId, 0n, 1n, now, [1n]))
        .to.be.revertedWithCustomError(Spending, 'UnauthorizedAccess')
        .withArgs('Only PublishingConviction');
    }
    const pc = await h.impersonate(await f.PC.getAddress());
    await expect(Spending.connect(pc).recordBaseServiceSpend(accountId, 0n, 0n, now, [])).to.be.revertedWithCustomError(
      Spending,
      'ZeroBaseServiceSpend',
    );
    await expect(Spending.connect(pc).recordBaseServiceSpend(accountId, 0n, 3n, now, [1n, 1n]))
      .to.be.revertedWithCustomError(Spending, 'ServiceSpendNotConserved')
      .withArgs(3n, 2n);
    await Spending.connect(pc).recordBaseServiceSpend(accountId, 0n, CAP - 1n, now, [CAP - 1n]);
    await expect(Spending.connect(pc).recordBaseServiceSpend(accountId, 0n, 2n, now, [2n]))
      .to.be.revertedWithCustomError(Spending, 'BaseServiceCapExceeded')
      .withArgs(accountId, 0n, CAP - 1n, 2n, CAP);
    // Another window has its own room.
    await Spending.connect(pc).recordBaseServiceSpend(accountId, 1n, 2n, now, [0n, 2n]);
    expect(await Spending.epochServiceSpend(now)).to.equal(CAP - 1n);
    expect(await Spending.epochServiceSpend(now + 1n)).to.equal(2n);
    expect(await Spending.name()).to.equal('ServiceSpendingStorage');
    expect(await Spending.version()).to.equal('1.1.0');
  });

  // -------------------------------------------------------------------------
  // Views, publishing, tiers and use-time accounts
  // -------------------------------------------------------------------------

  it('currentWindowAllowance and serviceBaseRemaining report what a service spend may take from the base: the unspent base, at most the cap room; getRemainingAllowance as before', async () => {
    const scheduled = await openScheduled();
    const useTime = await h.openAccount({ committed: SMALL, limits: WIDE });
    const B = SMALL / lock;
    await h.topUp(scheduled.accountId, 7n * TRAC);
    const e0 = await h.epochNow();
    const views = async (id: bigint) => {
      const [window, base, buffer, expired] = await f.SS.currentWindowAllowance(id);
      expect(base).to.equal(await f.PC.serviceBaseRemaining(id));
      return [window, base, buffer, expired];
    };

    expect(await views(scheduled.accountId)).to.deep.equal([0n, 0n, 7n * TRAC, false]);
    await setCap(CAP);
    expect(await views(scheduled.accountId)).to.deep.equal([0n, CAP, 7n * TRAC, false]);
    expect(await views(useTime.accountId)).to.deep.equal([0n, B, 0n, false]);

    await h.fund(await h.inference(scheduled.accountId, 60n * TRAC));
    expect(await views(scheduled.accountId)).to.deep.equal([0n, 40n * TRAC, 7n * TRAC, false]);
    // getRemainingAllowance still reads the whole unspent base, plus the buffer.
    expect(await f.PC.getRemainingAllowance(scheduled.accountId, e0)).to.equal(B - 60n * TRAC + 7n * TRAC);
    expect(await f.NFT.getRemainingAllowance(scheduled.accountId, e0)).to.equal(B - 60n * TRAC + 7n * TRAC);

    // A publish leaves the base 20 TRAC: the room is the smaller.
    await publish(scheduled.accountId, B - 80n * TRAC);
    expect(await views(scheduled.accountId)).to.deep.equal([0n, 20n * TRAC, 7n * TRAC, false]);

    // The next window has its own base and room.
    await time.increaseTo(scheduled.createdAt + epLen + 60n);
    expect(await views(scheduled.accountId)).to.deep.equal([1n, CAP, 7n * TRAC, false]);

    await time.increaseTo((await f.PCS.getAccount(scheduled.accountId)).expiresAtTimestamp);
    expect(await views(scheduled.accountId)).to.deep.equal([lock, 0n, 7n * TRAC, true]);
  });

  it("publishing and services share the window's base: a publish spends what services left, services what publishing left, within the cap", async () => {
    const { accountId } = await openScheduled();
    const B = SMALL / lock;
    await setCap(CAP);
    await h.topUp(accountId, 100n * TRAC);
    const e0 = await h.epochNow();

    // Publishing takes all but 30 TRAC of the base: a gate only, nothing booked.
    const pub = (await (await publish(accountId, B - 30n * TRAC)).wait())!;
    expect(await h.creditedRanges(pub)).to.deep.equal([]);

    // Services find the 30 TRAC, not the cap's 100.
    const { receipt } = await h.fund(await h.inference(accountId, 50n * TRAC));
    const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([30n * TRAC, 20n * TRAC]);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(B);
    expect(await Spending.windowBaseServiceSpent(accountId, 0n)).to.equal(30n * TRAC);

    // And a publish then finds no base: the overflow comes from the buffer and is booked.
    const over = (await (await publish(accountId, 10n * TRAC)).wait())!;
    const [spent] = eventsOf(over, f.PC, 'CostCovered');
    expect([spent.spentFromEpoch, spent.spentFromTopUp]).to.deep.equal([0n, 10n * TRAC]);
    expect(sum((await h.creditedRanges(over)).map((r) => r[2]))).to.equal(10n * TRAC);
    expect(await f.QIS.accountFunding(e0)).to.equal(50n * TRAC);
  });

  it('at the 7,500 bps tier the cap counts the cost: a funding worth 600 TRAC costs 150 TRAC, 100 from the base and 50 from the buffer', async () => {
    const { accountId, createdAt } = await openScheduled(LARGE);
    expect((await f.PCS.getAccount(accountId)).discountBps).to.equal(7_500n);
    await setCap(CAP);
    await h.topUp(accountId, 60n * TRAC);

    const { cost, receipt } = await h.fund(await h.inference(accountId, 600n * TRAC));
    expect(cost).to.equal(150n * TRAC);
    const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.value, covered.cost, covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([
      600n * TRAC,
      150n * TRAC,
      CAP,
      50n * TRAC,
    ]);
    expect(recorded(receipt)).to.deep.equal([{ accountId, window: 0n, amount: CAP, ...(await curve(createdAt, 0n, CAP)) }]);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(10n * TRAC);
  });

  it('a use-time account spends its base as before, past any cap, and records nothing', async () => {
    const { accountId } = await h.openAccount({ committed: SMALL, limits: WIDE });
    const B = SMALL / lock;
    await setCap(CAP);
    const { receipt } = await h.fund(await h.inference(accountId, 500n * TRAC));
    const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([500n * TRAC, 0n]);
    expect(recorded(receipt)).to.deep.equal([]);
    expect(await Spending.windowBaseServiceSpent(accountId, 0n)).to.equal(0n);
    expect(await f.SS.currentWindowAllowance(accountId)).to.deep.equal([0n, B - 500n * TRAC, 0n, false]);
  });
});
