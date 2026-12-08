// Accounts that PublishingConviction 10.0.8 or 10.1.0 scheduled in full pay for
// services from their top-up buffer alone while the cap on base service
// spending is 0, as PublishingPoolReductionStorage deploys (OT-RFC-27,
// PublishingConviction 10.4.0, ServiceSubscriptions 1.4.0), end to end on
// ServiceSubscriptions and ServiceSubscriptionsStorage registered in the Hub, on
// the real account stack. Such an account's base is already the staker pool's,
// so a service spend from it has to be taken back out of the publishing pool,
// which only a cap above 0 allows (v10-conviction-scheduled-base-services.test.ts);
// its buffer was never scheduled.
//
// Covered:
//   - the opt-in of an account scheduled first, and a funding, one ahead and a
//     top-up from the buffer alone: the window not written, each cost under its
//     subscription's epoch, nothing in the staker pool;
//   - a funding or a top-up that its buffer cannot pay reverts
//     InsufficientAllowance, though the window has base left, with no partial
//     effect;
//   - the 7,500 bps tier on a buffer draw;
//   - publishing from the same account as before: the base is its gate, and a
//     service draw never takes from it;
//   - the views: currentWindowAllowance reports no base for it, and the window's
//     base for a use-time account; getRemainingAllowance, through
//     PublishingConviction and the NFT, still reports the base plus the buffer,
//     and a service draw moves it by the buffer alone;
//   - at its expiry the final sweep takes what is left of the buffer;
//   - a use-time account spends as before, the window's base first.
//
// Conservation over a whole lock, with publishes and service draws mixed, is in
// v10-conviction-conservation.test.ts.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import hre from 'hardhat';

import { PublishingConvictionScheduleHarness } from '../typechain';
import { eventsOf } from './helpers/account-stack';
import { CLASS_INFERENCE, TRAC, Terms, budget, subscriptionIdOf } from './helpers/conviction-service';
import { ServiceHelpers, ServiceStack, deployServiceStack, serviceHelpers } from './helpers/conviction-service-stack';
import { deployScheduleHarness } from './helpers/scheduled-accounts';

// No discount, so a cost equals its value; the window allowance is 1,000 TRAC.
const SMALL = 12_000n * TRAC + 5n;
// The 75 % tier.
const LARGE = 1_000_000n * TRAC;
// A limit that no test of the spend itself reaches.
const WIDE: Partial<Terms> = { maxCostPerEpoch: 50_000n * TRAC };

/** This suite's own fixture, so loadFixture keeps a snapshot for it alone. */
async function deployFixture() {
  const stack = await deployServiceStack();
  return { ...stack, Harness: await deployScheduleHarness(stack.Hub) };
}

describe('@integration Accounts scheduled in full pay for services from their top-up buffer alone while the cap is 0 (ServiceSubscriptions 1.4.0)', function () {
  let f: ServiceStack;
  let Harness: PublishingConvictionScheduleHarness;
  let h: ServiceHelpers;

  let epLen: bigint;
  let lock: bigint;
  let owner: SignerWithAddress;
  let buyer: SignerWithAddress;
  let agent: SignerWithAddress;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    const fixture = await loadFixture(deployFixture);
    f = fixture;
    Harness = fixture.Harness;
    epLen = await f.Chronos.epochLength();
    lock = await f.Params.publishingConvictionEpochs();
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
   * the owner then opts in, adding `buyer`.
   */
  const openScheduled = async (committed: bigint = SMALL) => {
    const { accountId, createdAt } = await h.createAccountFor(owner, committed);
    await Harness.scheduleInFull(accountId);
    expect((await f.PCS.getAccount(accountId)).lastSettledWindow).to.equal(lock);
    await f.SS.connect(owner).setServiceSpending(accountId, true);
    await h.addBuyerAs(await h.termsFor(accountId, buyer.address, WIDE), buyer);
    return { accountId, createdAt };
  };

  /** Publish through the NFT as KnowledgeAssetsLifecycle does, from `agent`, registered on the account. */
  const publish = async (accountId: bigint, baseCost: bigint) => {
    if ((await f.PCS.agentToAccountId(agent.address)) !== accountId) {
      await f.NFT.connect(owner).registerAgent(accountId, agent.address);
    }
    const kal = await h.impersonate(await f.KAL.getAddress());
    return f.NFT.connect(kal).coverPublishingCost(agent.address, baseCost, await h.epochNow(), lock);
  };

  const credited = async (receipt: Parameters<ServiceHelpers['creditedRanges']>[0]) =>
    (await h.creditedRanges(receipt)).reduce((sum, r) => sum + r[2], 0n);

  // -------------------------------------------------------------------------
  // Services
  // -------------------------------------------------------------------------

  it('opts in, and funds, funds ahead and tops up from its buffer alone: the window not written, each cost under its subscription epoch, nothing in the staker pool', async () => {
    const { accountId } = await openScheduled();
    await h.topUp(accountId, 50n * TRAC);
    const e0 = await h.epochNow();

    const now = await h.fund(await h.inference(accountId, 20n * TRAC));
    const ahead = await h.fund(await h.inference(accountId, 10n * TRAC, { epoch: e0 + 1n }));
    const topUp = (await (
      await f.SS.connect(buyer).topUpFromAccount(
        subscriptionIdOf(buyer.address, e0),
        [budget(0, CLASS_INFERENCE, 5n * TRAC)],
        hre.ethers.id('plan-top-up'),
      )
    ).wait())!;

    const spends = [];
    for (const receipt of [now.receipt, ahead.receipt, topUp]) {
      const [covered] = await eventsOf(receipt, f.PC, 'ServiceCostCovered');
      spends.push([covered.cost, covered.spentFromWindow, covered.spentFromTopUp]);
      expect(await h.creditedRanges(receipt)).to.deep.equal([]);
      expect(await eventsOf(receipt, f.PC, 'EmissionScheduled')).to.have.length(0);
    }
    expect(spends).to.deep.equal([
      [20n * TRAC, 0n, 20n * TRAC],
      [10n * TRAC, 0n, 10n * TRAC],
      [5n * TRAC, 0n, 5n * TRAC],
    ]);
    expect(await f.QIS.accountFunding(e0)).to.equal(25n * TRAC);
    expect(await f.QIS.accountFunding(e0 + 1n)).to.equal(10n * TRAC);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(0n);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(15n * TRAC);
    expect((await f.PCS.getAccount(accountId)).lastSettledWindow).to.equal(lock);
  });

  it('a funding or a top-up that its buffer cannot pay reverts InsufficientAllowance, though the window has base left, with no partial effect', async () => {
    const { accountId } = await openScheduled();
    const B = SMALL / lock;
    const e0 = await h.epochNow();

    // No buffer: the window's 1,000 TRAC base pays not even 1 wei.
    const empty = await h.fundingState(accountId, buyer.address, 0n);
    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, 1n)))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, e0, 1n, 0n);
    expect(await h.fundingState(accountId, buyer.address, 0n)).to.deep.equal(empty);

    // A buffer of 10 TRAC: a wei more is refused, though the base would cover it.
    await h.topUp(accountId, 10n * TRAC);
    expect(10n * TRAC + 1n).to.be.lessThan(B);
    const ten = await h.fundingState(accountId, buyer.address, 0n);
    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, 10n * TRAC + 1n)))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, e0, 10n * TRAC + 1n, 10n * TRAC);
    expect(await h.fundingState(accountId, buyer.address, 0n)).to.deep.equal(ten);

    // 6 TRAC funds; a top-up a wei beyond the 4 TRAC left is refused, and exactly 4 TRAC goes through.
    await h.fund(await h.inference(accountId, 6n * TRAC));
    const subscriptionId = subscriptionIdOf(buyer.address, e0);
    const left = await h.fundingState(accountId, buyer.address, 0n);
    await expect(
      f.SS.connect(buyer).topUpFromAccount(subscriptionId, [budget(0, CLASS_INFERENCE, 4n * TRAC + 1n)], hre.ethers.id('plan-over')),
    )
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, e0, 4n * TRAC + 1n, 4n * TRAC);
    expect(await h.fundingState(accountId, buyer.address, 0n)).to.deep.equal(left);
    await f.SS.connect(buyer).topUpFromAccount(subscriptionId, [budget(0, CLASS_INFERENCE, 4n * TRAC)], hre.ethers.id('plan-exact'));
    expect(await f.PCS.topUpBalance(accountId)).to.equal(0n);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(0n);
    expect(await f.QIS.accountFunding(e0)).to.equal(10n * TRAC);
  });

  it('at the 7,500 bps tier a funding worth 17 TRAC costs 4.25 TRAC, all from the buffer; one the buffer left cannot pay is refused', async () => {
    const { accountId } = await openScheduled(LARGE);
    expect((await f.PCS.getAccount(accountId)).discountBps).to.equal(7_500n);
    await h.topUp(accountId, 6n * TRAC);
    const e0 = await h.epochNow();

    const { cost, receipt } = await h.fund(await h.inference(accountId, 17n * TRAC));
    expect(cost).to.equal((425n * TRAC) / 100n);
    const [covered] = await eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.value, covered.cost, covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([
      17n * TRAC,
      cost,
      0n,
      cost,
    ]);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(6n * TRAC - cost);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(0n);
    expect(await f.QIS.accountFunding(e0)).to.equal(cost);

    // The next epoch's subscription, of the same worth, finds 1.75 TRAC.
    await expect(f.SS.connect(buyer).fundFromAccount(await h.inference(accountId, 17n * TRAC, { epoch: e0 + 1n })))
      .to.be.revertedWithCustomError(f.SS, 'InsufficientAllowance')
      .withArgs(accountId, e0, cost, 6n * TRAC - cost);
  });

  // -------------------------------------------------------------------------
  // Publishing
  // -------------------------------------------------------------------------

  it('publishes as before: the base is its gate, booked by its schedule, and a service draw never takes from it', async () => {
    const { accountId } = await openScheduled();
    const B = SMALL / lock;
    await h.topUp(accountId, 100n * TRAC);
    await h.fund(await h.inference(accountId, 60n * TRAC));
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(0n);

    // The whole base: a gate only, nothing booked.
    const base = (await (await publish(accountId, B)).wait())!;
    const [first] = await eventsOf(base, f.PC, 'CostCovered');
    expect([first.discountedCost, first.spentFromEpoch, first.spentFromTopUp]).to.deep.equal([B, B, 0n]);
    expect(await h.creditedRanges(base)).to.deep.equal([]);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(B);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(40n * TRAC);

    // Beyond it: the overflow, from the buffer, booked forward over the lock.
    const over = (await (await publish(accountId, 30n * TRAC)).wait())!;
    const [second] = await eventsOf(over, f.PC, 'CostCovered');
    expect([second.spentFromEpoch, second.spentFromTopUp]).to.deep.equal([0n, 30n * TRAC]);
    expect(await credited(over)).to.equal(30n * TRAC);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(10n * TRAC);

    // And beyond what is left it reverts as before.
    const e0 = await h.epochNow();
    await expect(publish(accountId, 10n * TRAC + 1n))
      .to.be.revertedWithCustomError(f.PC, 'InsufficientAllowance')
      .withArgs(accountId, e0, 10n * TRAC + 1n, 10n * TRAC);
  });

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------

  it('currentWindowAllowance reports no base for it, window after window, and the window base for a use-time account', async () => {
    const scheduled = await openScheduled();
    const useTime = await h.openAccount({ committed: SMALL, limits: WIDE });
    const B = SMALL / lock;
    await h.topUp(scheduled.accountId, 7n * TRAC);
    await h.topUp(useTime.accountId, 7n * TRAC);
    expect(await f.SS.currentWindowAllowance(scheduled.accountId)).to.deep.equal([0n, 0n, 7n * TRAC, false]);
    expect(await f.SS.currentWindowAllowance(useTime.accountId)).to.deep.equal([0n, B, 7n * TRAC, false]);

    // Two windows on, after a publish from its base.
    await time.increaseTo(scheduled.createdAt + 2n * epLen + 60n);
    await publish(scheduled.accountId, 100n * TRAC);
    expect(await f.PCS.windowSpent(scheduled.accountId, 2n)).to.equal(100n * TRAC);
    expect(await f.SS.currentWindowAllowance(scheduled.accountId)).to.deep.equal([2n, 0n, 7n * TRAC, false]);

    await time.increaseTo((await f.PCS.getAccount(scheduled.accountId)).expiresAtTimestamp);
    expect(await f.SS.currentWindowAllowance(scheduled.accountId)).to.deep.equal([lock, 0n, 7n * TRAC, true]);
  });

  it('getRemainingAllowance, through PublishingConviction and the NFT, still reports the base plus the buffer; a service draw moves it by the buffer alone', async () => {
    const { accountId } = await openScheduled();
    const B = SMALL / lock;
    const e0 = await h.epochNow();
    const remaining = async () => {
      const viaLogic = await f.PC.getRemainingAllowance(accountId, e0);
      expect(await f.NFT.getRemainingAllowance(accountId, e0)).to.equal(viaLogic);
      // As it has always read: the window's unspent base, plus the buffer.
      expect(viaLogic).to.equal(B - (await f.PCS.windowSpent(accountId, 0n)) + (await f.PCS.topUpBalance(accountId)));
      return viaLogic;
    };

    expect(await remaining()).to.equal(B);
    await h.topUp(accountId, 6n * TRAC);
    expect(await remaining()).to.equal(B + 6n * TRAC);

    const { cost } = await h.fund(await h.inference(accountId, 4n * TRAC));
    expect(await remaining()).to.equal(B + 6n * TRAC - cost);
    expect((await remaining()) - (await f.PCS.topUpBalance(accountId))).to.equal(B);

    // A publish from the base moves the base part alone.
    await publish(accountId, 100n * TRAC);
    expect(await remaining()).to.equal(B - 100n * TRAC + 6n * TRAC - cost);
  });

  // -------------------------------------------------------------------------
  // Expiry, and a use-time account
  // -------------------------------------------------------------------------

  it('at its expiry the final sweep takes what is left of its buffer to the staker pool, after the service draws', async () => {
    const { accountId } = await openScheduled();
    await h.topUp(accountId, 50n * TRAC);
    const { cost } = await h.fund(await h.inference(accountId, 20n * TRAC));
    await time.increaseTo((await f.PCS.getAccount(accountId)).expiresAtTimestamp);

    const receipt = (await (await f.PC.settle(accountId)).wait())!;
    const epoch = await h.epochNow();
    const [swept] = await eventsOf(receipt, f.PC, 'AccountFinalSwept');
    expect(swept.topUpSwept).to.equal(50n * TRAC - cost);
    expect(await h.creditedRanges(receipt)).to.deep.equal([[epoch, epoch, 50n * TRAC - cost]]);
    expect(await eventsOf(receipt, f.PC, 'EmissionScheduled')).to.have.length(0);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(0n);
    expect((await f.PCS.getAccount(accountId)).fullySwept).to.equal(true);
  });

  it('a use-time account spends as before: the window base first, then the buffer', async () => {
    const { accountId } = await h.openAccount({ committed: SMALL, limits: WIDE });
    const B = SMALL / lock;
    await h.topUp(accountId, 50n * TRAC);

    const { receipt } = await h.fund(await h.inference(accountId, B + 20n * TRAC));
    const [covered] = await eventsOf(receipt, f.PC, 'ServiceCostCovered');
    expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([B, 20n * TRAC]);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.equal(B);
    expect(await f.PCS.topUpBalance(accountId)).to.equal(30n * TRAC);
    expect(await f.SS.currentWindowAllowance(accountId)).to.deep.equal([0n, 0n, 30n * TRAC, false]);
  });
});
