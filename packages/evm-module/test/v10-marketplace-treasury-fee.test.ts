// The protocol treasury fee on marketplace purchases (OT-RFC-27):
// ServiceSubscriptions 1.5.0 and ServiceSubscriptionsWallet 1.1.0, with
// PublishingConviction 10.5.0, on the real account stack.
//
// Each funding and top-up, from a Conviction Account or a wallet, pays
// `protocolTreasuryFee` of its cost to `protocolTreasury` out of the vault, as
// a publishing spend does, and QueryInferenceStorage books the rest. While no
// treasury is set the fee is 0 and nothing moves, as before.
//
// Groups:
//   - no treasury set: the fee is 0 on both paths, whatever
//     `protocolTreasuryFee` holds, with no fee event and no vault outflow;
//   - a treasury set: the fee on an account funding and top-up, and on a
//     wallet funding and top-up; the opt-in runs; an account scheduled in
//     full pays it only on its top-up part, as a publish does; the fee's
//     rounding, a fee of 0 bps and the 1,000 bps cap.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ContractTransactionReceipt, ethers } from 'ethers';
import hre from 'hardhat';

import { eventsOf } from './helpers/account-stack';
import {
  BPS,
  CLASS_INFERENCE,
  CLASS_QUERY,
  DAY,
  ServiceBudget,
  TRAC,
  Terms,
  budget,
  costOf,
  requestOf,
  signTerms,
  subscriptionIdOf,
  walletRequestOf,
} from './helpers/conviction-service';
import { deploySettlementStack, openConvictionAccount } from './helpers/query-inference';
import { deployScheduleHarness } from './helpers/scheduled-accounts';

/** This suite's own fixture, so loadFixture keeps a snapshot for it alone. */
async function deployFixture() {
  return deploySettlementStack();
}

type Fixture = Awaited<ReturnType<typeof deployFixture>>;

// The 30 % tier.
const COMMITTED = 100_000n * TRAC;
const DISCOUNT = 3_000n;
const LIMIT = 10_000n * TRAC;

describe('@integration The protocol treasury fee on marketplace purchases', function () {
  let f: Fixture;
  let owner: SignerWithAddress;
  let buyer: SignerWithAddress;
  let buyer2: SignerWithAddress;
  let treasury: SignerWithAddress;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    f = await loadFixture(deployFixture);
    owner = f.accounts[20];
    buyer = f.accounts[21];
    buyer2 = f.accounts[22];
    treasury = f.accounts[28];
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  const epochNow = () => f.Chronos.getCurrentEpoch();
  const feeOf = (cost: bigint, bps: bigint) => (cost * bps) / BPS;
  const vault = async () => f.Token.balanceOf(await f.Vault.getAddress());
  /** An opted-in account of `owner` at the 30 % tier, with `who` added. */
  const openAccount = (who: SignerWithAddress = buyer) =>
    openConvictionAccount({ ...f, owner, buyer: who, committed: COMMITTED, limit: LIMIT });

  /** The Token transfers of a receipt, as [from, to, value]. */
  const transfersOf = async (receipt: ContractTransactionReceipt) => {
    const token = (await f.Token.getAddress()).toLowerCase();
    return receipt.logs
      .filter((l) => l.address.toLowerCase() === token)
      .map((l) => f.Token.interface.parseLog({ topics: [...l.topics], data: l.data }))
      .filter((l) => l?.name === 'Transfer')
      .map((l) => [l!.args.from, l!.args.to, l!.args.value]);
  };

  /** `who` funds the current epoch's subscription from `accountId`, one budget of `value`. */
  const fundAccount = async (accountId: bigint, value: bigint, who: SignerWithAddress = buyer) => {
    const r = requestOf(accountId, await epochNow(), { budgets: [budget(0, CLASS_INFERENCE, value)] });
    const receipt = (await (await f.SS.connect(who).fundFromAccount(r)).wait())!;
    return { r, receipt, subscriptionId: subscriptionIdOf(who.address, r.epoch) };
  };

  const fundWallet = async (budgets: ServiceBudget[]) => {
    const value = budgets.reduce((a, b) => a + b.value, 0n);
    await f.Token.mint(buyer.address, value);
    await f.Token.connect(buyer).approve(await f.SSW.getAddress(), value);
    const r = walletRequestOf(await epochNow(), { budgets });
    const receipt = (await (await f.SSW.connect(buyer).fundFromWallet(r)).wait())!;
    return { r, value, receipt, subscriptionId: subscriptionIdOf(buyer.address, r.epoch) };
  };

  // -------------------------------------------------------------------------
  // No treasury set
  // -------------------------------------------------------------------------

  describe('no treasury set', () => {
    it('an account funding and top-up pay no fee, with protocolTreasuryFee at 300 bps: the whole cost is booked, and no TRAC moves', async () => {
      expect(await f.Params.protocolTreasury()).to.equal(ethers.ZeroAddress);
      expect(await f.Params.protocolTreasuryFee()).to.equal(300n);
      const { accountId } = await openAccount();
      const vaultBefore = await vault();

      const value = 100n * TRAC + 7n;
      const cost = costOf(value, DISCOUNT);
      const { r, receipt, subscriptionId } = await fundAccount(accountId, value);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(cost);
      expect(eventsOf(receipt, f.SS, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await transfersOf(receipt)).to.deep.equal([]);

      const added = 30n * TRAC + 1n;
      const topUp = (await (
        await f.SS.connect(buyer).topUpFromAccount(subscriptionId, [budget(0, CLASS_INFERENCE, added)], ethers.id('plan-2'))
      ).wait())!;
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(cost + costOf(added, DISCOUNT));
      expect(eventsOf(topUp, f.SS, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await transfersOf(topUp)).to.deep.equal([]);
      expect(await vault()).to.equal(vaultBefore);
    });

    it('a wallet funding and top-up pay no fee: the whole value reaches the vault and is booked', async () => {
      const vaultBefore = await vault();
      const { r, value, receipt, subscriptionId } = await fundWallet([budget(0, CLASS_INFERENCE, 50n * TRAC + 3n)]);
      expect(await f.QIS.walletFunding(r.epoch)).to.equal(value);
      expect(eventsOf(receipt, f.SSW, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await transfersOf(receipt)).to.deep.equal([[buyer.address, await f.Vault.getAddress(), value]]);

      const added = 20n * TRAC;
      await f.Token.mint(buyer.address, added);
      await f.Token.connect(buyer).approve(await f.SSW.getAddress(), added);
      const topUp = (await (
        await f.SSW.connect(buyer).topUpFromWallet(subscriptionId, [budget(0, CLASS_INFERENCE, added)], ethers.id('plan-2'))
      ).wait())!;
      expect(eventsOf(topUp, f.SSW, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await f.QIS.walletFunding(r.epoch)).to.equal(value + added);
      expect(await vault()).to.equal(vaultBefore + value + added);
    });
  });

  // -------------------------------------------------------------------------
  // A treasury set
  // -------------------------------------------------------------------------

  describe('a treasury set', () => {
    beforeEach(async () => {
      await f.Params.setProtocolTreasury(treasury.address);
    });

    it('an account opts in while a treasury is set', async () => {
      await f.Token.mint(owner.address, COMMITTED);
      await f.Token.connect(owner).approve(await f.NFT.getAddress(), COMMITTED);
      await f.NFT.connect(owner).createAccount(COMMITTED, 0);
      const accountId = await f.NFT.totalSupply();
      await expect(f.SS.connect(owner).setServiceSpending(accountId, true))
        .to.emit(f.SS, 'ServiceSpendingSet')
        .withArgs(accountId, true);
    });

    it('an account funding pays the fee out of the vault, and the pool books the cost less it', async () => {
      const { accountId } = await openAccount();
      const vaultBefore = await vault();
      const treasuryBefore = await f.Token.balanceOf(treasury.address);
      const bps = await f.Params.protocolTreasuryFee();

      const value = 100n * TRAC + 7n;
      const cost = costOf(value, DISCOUNT);
      const fee = feeOf(cost, bps);
      expect(fee).to.be.greaterThan(0n);
      const { r, receipt, subscriptionId } = await fundAccount(accountId, value);

      // The record and the funding event keep the whole cost; the pool books the cost less the fee.
      expect((await f.SSS.getSubscription(subscriptionId)).cost).to.equal(cost);
      const [funded] = eventsOf(receipt, f.SS, 'SubscriptionFunded');
      expect(funded.cost).to.equal(cost);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(cost - fee);

      const [paid] = eventsOf(receipt, f.SS, 'SubscriptionFeePaid');
      expect([...paid]).to.deep.equal([subscriptionId, treasury.address, fee]);
      expect(await transfersOf(receipt)).to.deep.equal([[await f.Vault.getAddress(), treasury.address, fee]]);
      expect(await f.Token.balanceOf(treasury.address)).to.equal(treasuryBefore + fee);
      expect(await vault()).to.equal(vaultBefore - fee);

      // The allowance pays the whole cost, as without a fee.
      const covered = eventsOf(receipt, f.PC, 'ServiceCostCovered')[0];
      expect(covered.cost).to.equal(cost);
      expect(covered.spentFromWindow + covered.spentFromTopUp).to.equal(cost);
    });

    it('an account top-up pays the fee of its own cost', async () => {
      const { accountId } = await openAccount();
      const bps = await f.Params.protocolTreasuryFee();
      const value = 40n * TRAC;
      const { r, subscriptionId } = await fundAccount(accountId, value);
      const booked = await f.QIS.accountFunding(r.epoch);
      const treasuryBefore = await f.Token.balanceOf(treasury.address);

      const added = 13n * TRAC + 9n;
      const cost = costOf(added, DISCOUNT);
      const fee = feeOf(cost, bps);
      const receipt = (await (
        await f.SS.connect(buyer).topUpFromAccount(subscriptionId, [budget(0, CLASS_INFERENCE, added)], ethers.id('plan-2'))
      ).wait())!;
      const [toppedUp] = eventsOf(receipt, f.SS, 'SubscriptionToppedUp');
      expect(toppedUp.cost).to.equal(cost);
      expect([...eventsOf(receipt, f.SS, 'SubscriptionFeePaid')[0]]).to.deep.equal([subscriptionId, treasury.address, fee]);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(booked + cost - fee);
      expect(await f.Token.balanceOf(treasury.address)).to.equal(treasuryBefore + fee);
      expect((await f.SSS.getSubscription(subscriptionId)).cost).to.equal(costOf(value, DISCOUNT) + cost);
    });

    it('a wallet funding pays the whole value into the vault, which pays the fee, and the pool books the rest', async () => {
      const vaultBefore = await vault();
      const treasuryBefore = await f.Token.balanceOf(treasury.address);
      const bps = await f.Params.protocolTreasuryFee();
      const { r, value, receipt, subscriptionId } = await fundWallet([
        budget(0, CLASS_INFERENCE, 50n * TRAC + 3n),
        budget(1, CLASS_QUERY, 7n * TRAC),
      ]);
      const fee = feeOf(value, bps);
      expect(fee).to.be.greaterThan(0n);

      const [funded] = eventsOf(receipt, f.SSW, 'SubscriptionFunded');
      expect([funded.value, funded.cost]).to.deep.equal([value, value]);
      expect((await f.SSS.getSubscription(subscriptionId)).cost).to.equal(value);
      expect(await f.QIS.walletFunding(r.epoch)).to.equal(value - fee);
      expect([...eventsOf(receipt, f.SSW, 'SubscriptionFeePaid')[0]]).to.deep.equal([subscriptionId, treasury.address, fee]);
      const vaultAddress = await f.Vault.getAddress();
      expect(await transfersOf(receipt)).to.deep.equal([
        [buyer.address, vaultAddress, value],
        [vaultAddress, treasury.address, fee],
      ]);
      expect(await vault()).to.equal(vaultBefore + value - fee);
      expect(await f.Token.balanceOf(treasury.address)).to.equal(treasuryBefore + fee);
    });

    it('a wallet top-up pays the fee of the value it adds', async () => {
      const bps = await f.Params.protocolTreasuryFee();
      const treasuryBefore = await f.Token.balanceOf(treasury.address);
      const { r, value, subscriptionId } = await fundWallet([budget(0, CLASS_INFERENCE, 50n * TRAC)]);
      const added = 21n * TRAC + 5n;
      await f.Token.mint(buyer.address, added);
      await f.Token.connect(buyer).approve(await f.SSW.getAddress(), added);
      const receipt = (await (
        await f.SSW.connect(buyer).topUpFromWallet(subscriptionId, [budget(0, CLASS_INFERENCE, added)], ethers.id('plan-2'))
      ).wait())!;
      const fee = feeOf(added, bps);
      expect([...eventsOf(receipt, f.SSW, 'SubscriptionFeePaid')[0]]).to.deep.equal([subscriptionId, treasury.address, fee]);
      expect(await f.QIS.walletFunding(r.epoch)).to.equal(value - feeOf(value, bps) + added - fee);
      expect(await f.Token.balanceOf(treasury.address)).to.equal(treasuryBefore + feeOf(value, bps) + fee);
    });

    it('an account scheduled in full pays it only on the part its top-up buffer pays, as a publish does: its base pays none', async () => {
      // Scheduled as 10.0.8 left it, while no treasury was set: its whole base went to the staker pool, fee-free.
      await f.Params.setProtocolTreasury(ethers.ZeroAddress);
      await f.Token.mint(owner.address, COMMITTED + 100n * TRAC);
      await f.Token.connect(owner).approve(await f.NFT.getAddress(), COMMITTED + 100n * TRAC);
      await f.NFT.connect(owner).createAccount(COMMITTED, 0);
      const accountId = await f.NFT.totalSupply();
      await (await deployScheduleHarness(f.Hub)).scheduleInFull(accountId);
      expect((await f.PCS.getAccount(accountId)).lastSettledWindow).to.equal(await f.Params.publishingConvictionEpochs());
      await f.NFT.connect(owner).topUp(accountId, 100n * TRAC);
      await f.SS.connect(owner).setServiceSpending(accountId, true);
      const terms: Terms = {
        accountId,
        buyer: buyer.address,
        maxCostPerEpoch: LIMIT,
        expiresAt: BigInt((await hre.ethers.provider.getBlock('latest'))!.timestamp) + 400n * DAY,
        nonce: await f.SSS.grantNonce(accountId),
      };
      await f.SS.connect(owner).addBuyer(terms, '0x', await signTerms(buyer, f.SS, terms));
      // Its services may take up to 100 TRAC of a window's base (ServiceSpendingStorage, 10.4.0).
      const spending = await hre.ethers.getContractAt('ServiceSpendingStorage', await f.Hub.getContractAddress('ServiceSpendingStorage'));
      await spending.setBaseServiceCapPerWindow(100n * TRAC);
      await f.Params.setProtocolTreasury(treasury.address);
      const bps = await f.Params.protocolTreasuryFee();

      // All from the base: no fee, and the pool books the whole cost.
      const value = 50n * TRAC;
      const cost = costOf(value, DISCOUNT);
      const { r, receipt, subscriptionId } = await fundAccount(accountId, value);
      const [covered] = eventsOf(receipt, f.PC, 'ServiceCostCovered');
      expect([covered.spentFromWindow, covered.spentFromTopUp]).to.deep.equal([cost, 0n]);
      expect(eventsOf(receipt, f.SS, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await transfersOf(receipt)).to.deep.equal([]);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(cost);

      // Across the cap: the rest of the room from the base, fee-free, and the fee on what the buffer pays.
      const added = 200n * TRAC;
      const addedCost = costOf(added, DISCOUNT);
      const fromBase = 100n * TRAC - cost;
      const topUp = (await (
        await f.SS.connect(buyer).topUpFromAccount(subscriptionId, [budget(0, CLASS_INFERENCE, added)], ethers.id('plan-2'))
      ).wait())!;
      const [split] = eventsOf(topUp, f.PC, 'ServiceCostCovered');
      expect([split.spentFromWindow, split.spentFromTopUp]).to.deep.equal([fromBase, addedCost - fromBase]);
      const fee = feeOf(addedCost - fromBase, bps);
      expect(fee).to.be.greaterThan(0n);
      expect(fee).to.be.lessThan(feeOf(addedCost, bps));
      expect([...eventsOf(topUp, f.SS, 'SubscriptionFeePaid')[0]]).to.deep.equal([subscriptionId, treasury.address, fee]);
      expect(await transfersOf(topUp)).to.deep.equal([[await f.Vault.getAddress(), treasury.address, fee]]);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(cost + addedCost - fee);
      expect((await f.SSS.getSubscription(subscriptionId)).cost).to.equal(cost + addedCost);
    });

    it('rounds the fee down: a cost whose fee is below 1 wei pays none and emits nothing', async () => {
      const bps = await f.Params.protocolTreasuryFee();
      // The largest cost whose fee floors to 0.
      const tiny = (BPS - 1n) / bps;
      expect(feeOf(tiny, bps)).to.equal(0n);
      expect(feeOf(tiny + 1n, bps)).to.equal(1n);
      const { r, receipt } = await fundWallet([budget(0, CLASS_INFERENCE, tiny)]);
      expect(eventsOf(receipt, f.SSW, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await f.QIS.walletFunding(r.epoch)).to.equal(tiny);

      // Another buyer, whose subscription of this epoch is free: the smallest
      // value whose discounted cost is tiny + 1, so its fee is 1 wei.
      const { accountId } = await openAccount(buyer2);
      const value = ((tiny + 1n) * BPS + (BPS - DISCOUNT) - 1n) / (BPS - DISCOUNT);
      expect(costOf(value, DISCOUNT)).to.equal(tiny + 1n);
      const account = await fundAccount(accountId, value, buyer2);
      expect([...eventsOf(account.receipt, f.SS, 'SubscriptionFeePaid')[0]]).to.deep.equal([
        account.subscriptionId,
        treasury.address,
        1n,
      ]);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(tiny);
    });

    it('takes no fee at 0 bps, and at most 10 % at the cap', async () => {
      await f.Params.setProtocolTreasuryFee(0);
      const zero = await fundWallet([budget(0, CLASS_INFERENCE, 10n * TRAC)]);
      expect(eventsOf(zero.receipt, f.SSW, 'SubscriptionFeePaid')).to.deep.equal([]);
      expect(await f.QIS.walletFunding(zero.r.epoch)).to.equal(10n * TRAC);

      await f.Params.setProtocolTreasuryFee(1_000);
      const { accountId } = await openAccount(buyer2);
      const value = 70n * TRAC;
      const cost = costOf(value, DISCOUNT);
      const { r, receipt } = await fundAccount(accountId, value, buyer2);
      expect(eventsOf(receipt, f.SS, 'SubscriptionFeePaid')[0].fee).to.equal(cost / 10n);
      expect(await f.QIS.accountFunding(r.epoch)).to.equal(cost - cost / 10n);
    });
  });
});
