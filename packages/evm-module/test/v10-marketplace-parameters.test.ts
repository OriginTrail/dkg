// The marketplace settings in ParametersStorage (10.1.0), on the real account
// and service stacks, with ServiceSubscriptions and ServiceSubscriptionsWallet
// registered in the Hub:
//   - the subscription lead (`subscriptionLeadEpochs`): a subscription is
//     funded, from an account or a wallet, for the current epoch or one at
//     most the lead after it; 1, as deployed, is the current or the next
//     epoch, as before; a longer lead lets a later epoch through, and an
//     ended epoch never;
//   - the most budgets per subscription: a funding and a top-up past it are
//     refused, and a change holds at once;
//   - the views nodes read answer from ParametersStorage:
//     QueryInferenceStorage.batchState and
//     ServiceSubscriptionsStorage.maxBudgetsPerSubscription, with the same
//     signatures as before;
//   - a new ParametersStorage the Hub names: the storages read it at once,
//     as they look it up at each call, and the logic contracts once
//     re-initialized, as the deploy does (998).
//
// ParametersStorage's own setters and bounds are in
// test/unit/ParametersStorage.test.ts; λ and the batch bounds of a receipt
// batch in the query/inference suites.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ethers } from 'ethers';
import hre from 'hardhat';

import { ParametersStorage } from '../typechain';
import { CLASS_INFERENCE, CLASS_QUERY, TRAC, budget, requestOf, subscriptionIdOf, walletRequestOf } from './helpers/conviction-service';
import { FundingHelpers, deployFundingStack, fundingHelpers } from './helpers/query-inference-funding';

async function deployFixture() {
  return deployFundingStack();
}

type Fixture = Awaited<ReturnType<typeof deployFixture>>;

describe('@integration The marketplace settings in ParametersStorage', function () {
  let f: Fixture;
  let h: FundingHelpers;

  let epLen: bigint;
  let hubOwner: SignerWithAddress;
  let owner: SignerWithAddress;
  let buyer: SignerWithAddress;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    f = await loadFixture(deployFixture);
    epLen = await f.Chronos.epochLength();
    hubOwner = f.accounts[0];
    owner = f.accounts[20];
    buyer = f.accounts[21];
    h = fundingHelpers({ f, owner, buyer });
  });

  /** Mint `amount` to `who` and approve the wallet contract for it. */
  const allow = async (who: SignerWithAddress, amount: bigint) => {
    await f.Token.mint(who.address, amount);
    await f.Token.connect(who).approve(await f.SSW.getAddress(), amount);
  };

  /** A wallet funding of the default 10 TRAC request for `epoch`. */
  const walletFund = async (epoch: bigint, overrides: Parameters<typeof walletRequestOf>[1] = {}) => {
    const r = walletRequestOf(epoch, overrides);
    await allow(buyer, r.budgets.reduce((a, b) => a + b.value, 0n));
    return f.SSW.connect(buyer).fundFromWallet(r);
  };

  /** Expect an account funding and a wallet funding for `epoch` both refused on the epoch. */
  const expectEpochRefused = async (accountId: bigint, epoch: bigint) => {
    await expect(f.SS.connect(buyer).fundFromAccount(requestOf(accountId, epoch)), `account, epoch ${epoch}`)
      .to.be.revertedWithCustomError(f.SS, 'InvalidFundingRequest')
      .withArgs('epoch');
    await expect(f.SSW.connect(buyer).fundFromWallet(walletRequestOf(epoch)), `wallet, epoch ${epoch}`)
      .to.be.revertedWithCustomError(f.SSW, 'InvalidFundingRequest')
      .withArgs('epoch');
  };

  // -------------------------------------------------------------------------
  // The subscription lead
  // -------------------------------------------------------------------------

  describe('the subscription lead', () => {
    it('is 1 as deployed: the current epoch or the next one, from an account or a wallet, as before', async () => {
      expect(await f.Params.subscriptionLeadEpochs()).to.equal(1n);
      const accountId = await h.openAccount();
      await time.increase(2n * epLen);
      const now = await h.epochNow();
      for (const epoch of [now - 1n, now + 2n]) await expectEpochRefused(accountId, epoch);

      await h.caFund(accountId, now, TRAC);
      await h.caFund(accountId, now + 1n, TRAC);
      // The wallet funds under another buyer, as a buyer funds one subscription per epoch.
      const walletBuyer = f.accounts[22];
      for (const epoch of [now, now + 1n]) {
        const r = walletRequestOf(epoch);
        await allow(walletBuyer, 10n * TRAC);
        await f.SSW.connect(walletBuyer).fundFromWallet(r);
        expect(await f.SSS.subscriptionExists(subscriptionIdOf(walletBuyer.address, epoch))).to.equal(true);
      }
    });

    it('a longer lead lets a later epoch through, and no ended one, and a shorter one holds at once', async () => {
      const accountId = await h.openAccount();
      await time.increase(2n * epLen);
      const now = await h.epochNow();

      await expect(f.Params.connect(hubOwner).setSubscriptionLeadEpochs(3))
        .to.emit(f.Params, 'ParameterChanged')
        .withArgs('subscriptionLeadEpochs', 3n);
      await expectEpochRefused(accountId, now + 4n);
      await expectEpochRefused(accountId, now - 1n);
      await h.caFund(accountId, now + 3n, TRAC);
      await walletFund(now + 2n);
      expect(await f.SSS.subscriptionExists(subscriptionIdOf(buyer.address, now + 3n))).to.equal(true);
      expect(await f.SSS.subscriptionExists(subscriptionIdOf(buyer.address, now + 2n))).to.equal(true);
      expect(await f.QIS.walletFunding(now + 2n)).to.equal(10n * TRAC);

      // Back to 1: the epoch after next is refused again.
      await f.Params.connect(hubOwner).setSubscriptionLeadEpochs(1);
      const other = f.accounts[23];
      await allow(other, 10n * TRAC);
      await expect(f.SSW.connect(other).fundFromWallet(walletRequestOf(now + 2n)))
        .to.be.revertedWithCustomError(f.SSW, 'InvalidFundingRequest')
        .withArgs('epoch');
      await f.SSW.connect(other).fundFromWallet(walletRequestOf(now + 1n));
    });
  });

  // -------------------------------------------------------------------------
  // The most budgets per subscription
  // -------------------------------------------------------------------------

  describe('the most budgets per subscription', () => {
    const three = () => [budget(0, CLASS_INFERENCE, TRAC), budget(1, CLASS_QUERY, TRAC), budget(2, CLASS_INFERENCE, TRAC)];

    it("refuses a funding past ParametersStorage's value, and a change holds at once, as the view nodes read reports", async () => {
      const now = await h.epochNow();
      await f.Params.connect(hubOwner).setMaxBudgetsPerSubscription(2);
      expect(await f.SSS.maxBudgetsPerSubscription()).to.equal(2n);
      await allow(buyer, 3n * TRAC);
      await expect(f.SSW.connect(buyer).fundFromWallet(walletRequestOf(now, { budgets: three() })))
        .to.be.revertedWithCustomError(f.SSW, 'InvalidFundingRequest')
        .withArgs('budgetCount');
      const accountId = await h.openAccount();
      await expect(f.SS.connect(buyer).fundFromAccount(requestOf(accountId, now, { budgets: three() })))
        .to.be.revertedWithCustomError(f.SS, 'InvalidFundingRequest')
        .withArgs('budgetCount');

      await f.Params.connect(hubOwner).setMaxBudgetsPerSubscription(3);
      expect(await f.SSS.maxBudgetsPerSubscription()).to.equal(3n);
      await f.SSW.connect(buyer).fundFromWallet(walletRequestOf(now, { budgets: three() }));
      expect(await f.SSS.storedBudgetCount(subscriptionIdOf(buyer.address, now))).to.equal(3n);
    });

    it('refuses a top-up whose budgets, with those it adds, are more than the value, and lets it through once raised', async () => {
      const now = await h.epochNow();
      await f.Params.connect(hubOwner).setMaxBudgetsPerSubscription(2);
      await walletFund(now, { budgets: [budget(0, CLASS_INFERENCE, TRAC), budget(1, CLASS_QUERY, TRAC)] });
      const subscriptionId = subscriptionIdOf(buyer.address, now);
      const additions = [budget(2, CLASS_INFERENCE, TRAC)];
      await allow(buyer, TRAC);
      await expect(f.SSW.connect(buyer).topUpFromWallet(subscriptionId, additions, ethers.id('three budgets')))
        .to.be.revertedWithCustomError(f.SSW, 'InvalidFundingRequest')
        .withArgs('budgetCount');
      // An addition to a stored budget adds none.
      await allow(buyer, TRAC);
      await f.SSW.connect(buyer).topUpFromWallet(subscriptionId, [budget(1, CLASS_QUERY, TRAC)], ethers.id('more of one'));

      await f.Params.connect(hubOwner).setMaxBudgetsPerSubscription(3);
      await allow(buyer, TRAC);
      await f.SSW.connect(buyer).topUpFromWallet(subscriptionId, additions, ethers.id('three budgets'));
      expect(await f.SSS.storedBudgetCount(subscriptionId)).to.equal(3n);
    });
  });

  // -------------------------------------------------------------------------
  // The views nodes read
  // -------------------------------------------------------------------------

  describe('the views nodes read', () => {
    it("batchState and maxBudgetsPerSubscription report ParametersStorage's values, with the storages' own activation and pause", async () => {
      const activation = await f.QIS.activationEpoch();
      expect(await f.QIS.batchState()).to.deep.equal([activation, false, 32n, 256n]);
      expect(await f.SSS.maxBudgetsPerSubscription()).to.equal(16n);

      await f.Params.connect(hubOwner).setMaxGroupsPerBatch(5);
      await f.Params.connect(hubOwner).setMaxItemsPerBatch(1_024);
      await f.Params.connect(hubOwner).setMaxBudgetsPerSubscription(32);
      expect(await f.QIS.batchState()).to.deep.equal([activation, false, 5n, 1_024n]);
      expect(await f.SSS.maxBudgetsPerSubscription()).to.equal(32n);

      await f.Hub.forwardCall(await f.QIS.getAddress(), f.QIS.interface.encodeFunctionData('setPaused', [true]));
      expect(await f.QIS.batchState()).to.deep.equal([activation, true, 5n, 1_024n]);
    });
  });

  // -------------------------------------------------------------------------
  // A new ParametersStorage
  // -------------------------------------------------------------------------

  describe('a new ParametersStorage the Hub names', () => {
    it('the storages read it at once; ServiceSubscriptions and ServiceSubscriptionsWallet once re-initialized, as the deploy does', async () => {
      const accountId = await h.openAccount();
      await time.increase(2n * epLen);
      const now = await h.epochNow();
      const old = f.Params;
      await old.connect(hubOwner).setMaxBudgetsPerSubscription(4);
      await old.connect(hubOwner).setMaxGroupsPerBatch(8);

      const next = (await (
        await hre.ethers.getContractFactory('ParametersStorage')
      ).deploy(await f.Hub.getAddress(), await old.v81ReleaseEpoch())) as unknown as ParametersStorage;
      await next.waitForDeployment();
      await next.connect(hubOwner).setSubscriptionLeadEpochs(2);
      await f.Hub.setContractAddress('ParametersStorage', await next.getAddress());

      // The storages look ParametersStorage up through the Hub at each call.
      expect(await f.SSS.maxBudgetsPerSubscription()).to.equal(16n);
      expect((await f.QIS.batchState())[2]).to.equal(32n);

      // The logic contracts read the one they were initialized with, until re-initialized.
      expect(await f.SS.parametersStorage()).to.equal(await old.getAddress());
      expect(await f.SSW.parametersStorage()).to.equal(await old.getAddress());
      await expectEpochRefused(accountId, now + 2n);

      for (const contract of [f.SS, f.SSW]) {
        await f.Hub.forwardCall(await contract.getAddress(), contract.interface.encodeFunctionData('initialize'));
        expect(await contract.parametersStorage()).to.equal(await next.getAddress());
      }
      await h.caFund(accountId, now + 2n, TRAC);
      const walletBuyer = f.accounts[22];
      await allow(walletBuyer, 10n * TRAC);
      await f.SSW.connect(walletBuyer).fundFromWallet(walletRequestOf(now + 2n));
      expect(await f.SSS.subscriptionExists(subscriptionIdOf(walletBuyer.address, now + 2n))).to.equal(true);
    });
  });
});
