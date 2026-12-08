// StakingV10 and StakingKPI 10.2.0 read each epoch's publishing pool net of
// what PublishingPoolReductionStorage records for it: the service spends that
// accounts scheduled in full by PublishingConviction 10.0.8 or 10.1.0 make from
// their base (PublishingConviction 10.4.0), which the query/inference pool pays
// instead. End to end on the development deploy of the staking, account and
// subscription stacks, with the storage registered in the Hub.
//
// Covered:
//   - a claim splits the publishing pool less the epoch's reduction by score,
//     with the query/inference share as before and the operator fee on the
//     sum, and StakingKPI previews what it then pays, before the split and
//     once it is recorded;
//   - saturation: a reduction above the pool, here an epoch with a pool of
//     6.5e13 wei, reads as an empty publishing pool: the query/inference share
//     is still paid, and nothing reverts; a reduction equal to the pool, and one
//     a wei short of it, read as 0 and as 1 wei;
//   - a withdrawn position's epoch (claimWithdrawnEpoch) and the reward carry
//     of a redelegation read the same net pool;
//   - no reduction reaches an epoch that has ended, so a split, once recorded,
//     never moves;
//   - with no storage in the Hub, a claim pays the whole pool, as 10.1.0.
//
// The spends themselves, and the curve each takes back out of the pool, are in
// v10-conviction-scheduled-base-services.test.ts.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture, takeSnapshot } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import hre from 'hardhat';

import { PublishingPoolReductionStorage } from '../typechain';
import { BPS, TRAC } from './helpers/conviction-service';
import { SCALE18, hardhatWallet, queryInferenceDomain } from './helpers/query-inference';
import { RewardsHelpers, Seller, deployRewardsStack, rewardsHelpers } from './helpers/query-inference-rewards';
import { registerReductionStorage } from './helpers/scheduled-accounts';

const MAX_UINT96 = (1n << 96n) - 1n;

/** This suite's own fixtures, so loadFixture keeps a snapshot for each alone. */
async function deployFixture() {
  const stack = await deployRewardsStack();
  return { ...stack, Reductions: await registerReductionStorage(stack.Hub) };
}
async function deployWithoutStorage() {
  // The development deploy registers a storage wherever it deploys PublishingConviction, so take it out again.
  const stack = await deployRewardsStack();
  await stack.Hub.removeContractByName('PublishingPoolReductionStorage');
  return stack;
}

type Fixture = Awaited<ReturnType<typeof deployFixture>>;

describe('@integration StakingV10 and StakingKPI 10.2.0 read the publishing pool net of the reductions', function () {
  let f: Fixture;
  let h: RewardsHelpers;
  let Reductions: PublishingPoolReductionStorage;
  let window: bigint;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    f = await loadFixture(deployFixture);
    Reductions = f.Reductions;
    h = rewardsHelpers({ f, domain: await queryInferenceDomain(f.QIS), firstAccount: 30, key: hardhatWallet(60) });
    window = 0n;
    await Reductions.connect(f.accounts[0]).setBaseServiceCapPerWindow(MAX_UINT96);
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  const impersonate = async (address: string): Promise<SignerWithAddress> => {
    await hre.network.provider.send('hardhat_setBalance', [address, '0x1000000000000000000']);
    return hre.ethers.getImpersonatedSigner(address);
  };

  /** A reduction of `amount` in `epoch`, recorded as the Hub's PublishingConviction records a base spend. */
  const reduce = async (epoch: bigint, amount: bigint) => {
    const pc = await impersonate(await f.Hub.getContractAddress('PublishingConviction'));
    return Reductions.connect(pc).recordBaseServiceSpend(1n, window++, amount, epoch, [amount]);
  };

  /** What StakingV10 10.2.0 splits for `node` in an ended `epoch`: the publishing pool net of its reduction, and the rest as before. */
  const netSplit = async (node: Seller, epoch: bigint) => {
    const nodeScore = await f.RSS.getNodeEpochScore(epoch, node.identityId);
    const allScore = await f.RSS.getAllNodesEpochScore(epoch);
    const pool = await f.EpochStorage.getEpochPool(1, epoch);
    const reduction = await Reductions.epochReduction(epoch);
    const netPool = pool > reduction ? pool - reduction : 0n;
    const publishing = allScore === 0n ? 0n : (netPool * nodeScore) / allScore;
    const queryInference = await f.QS.queryInferenceGross(epoch, node.identityId);
    const gross = publishing + queryInference;
    const fee = (gross * node.feeBps) / BPS;
    return { nodeScore, pool, reduction, netPool, publishing, queryInference, gross, fee, net: gross - fee };
  };

  // -------------------------------------------------------------------------

  it('is wired by the development deploy and the storage: StakingV10 and StakingKPI 10.2.0 name it', async () => {
    expect(await f.StakingV10.version()).to.equal('10.2.0');
    expect(await f.KPI.version()).to.equal('10.2.0');
    expect(await f.StakingV10.publishingPoolReductionStorage()).to.equal(await Reductions.getAddress());
    expect(await f.KPI.publishingPoolReductionStorage()).to.equal(await Reductions.getAddress());
    expect(await Reductions.effectiveBaseServiceCap()).to.equal(MAX_UINT96);
  });

  it('a claim splits the publishing pool less the reduction, by score, with the query/inference share and the fee as before; StakingKPI previews it', async () => {
    const e = await h.epochNow();
    const n1 = await h.createSeller(1_250_000n * TRAC, 1_000n); // 10% fee
    const n2 = await h.createSeller(2_000_000n * TRAC, 2_000n); // 20% fee
    const d1 = f.accounts[10];
    const t1 = await h.delegate(d1, n1.identityId, 200_000n * TRAC);

    const p = await h.walletFund(f.accounts[20], e, 100n * TRAC);
    await h.scoreEpoch(e, n1, 300n * TRAC);
    await h.scoreEpoch(e, n2, 100n * TRAC);
    await h.claimReceipts(n1, p, 30n * TRAC);
    await h.claimReceipts(n2, p, 50n * TRAC);
    await h.publishingPool(e, 1_000n * TRAC);
    await reduce(e, 120n * TRAC);
    await reduce(e, 80n * TRAC);
    await h.toEpoch(e + 1n);

    const previewed = [await f.KPI.getNetNodeRewards(n1.identityId, e), await f.KPI.getNetNodeRewards(n2.identityId, e)];
    const score1 = await h.positionScore(t1, n1, e);
    const paid1 = await h.claim(d1, t1);
    const s1 = await netSplit(n1, e);
    const s2 = await netSplit(n2, e);
    expect([s1.pool, s1.reduction, s1.netPool]).to.deep.equal([1_000n * TRAC, 200n * TRAC, 800n * TRAC]);
    expect(s1.publishing).to.equal(600n * TRAC); // 300 of 400 score, of 800
    expect(s1.queryInference).to.be.greaterThan(0n);
    expect(await f.Vault.getNetNodeEpochRewards(n1.identityId, e)).to.equal(s1.net);
    expect(paid1).to.equal((score1 * s1.net) / s1.nodeScore);
    expect(previewed[0]).to.equal(s1.net);
    expect(await f.KPI.getNetNodeRewards(n1.identityId, e)).to.equal(s1.net);

    await h.claim(n2.operational, n2.tokenId);
    expect(s2.publishing).to.equal(200n * TRAC);
    expect(await f.Vault.getNetNodeEpochRewards(n2.identityId, e)).to.equal(s2.net);
    expect(previewed[1]).to.equal(s2.net);
    // The two nodes' publishing shares are the net pool: the reduction is paid by neither.
    expect(s1.publishing + s2.publishing).to.equal(800n * TRAC);
  });

  it('saturates: a reduction above the pool reads as an empty publishing pool, the query/inference share is still paid, and nothing reverts', async () => {
    // A pool far below a spend's reduction, 6.5e13 wei.
    const POOL = 65_000_000_000_000n;
    const cases: Array<[string, bigint, bigint]> = [
      ['above the pool', 2n * TRAC, 0n],
      ['equal to the pool', POOL, 0n],
      ['a wei short of it', POOL - 1n, 1n],
    ];
    const n1 = await h.createSeller(1_250_000n * TRAC, 1_000n);
    for (const [what, reduction, netPool] of cases) {
      const e = await h.epochNow();
      const p = await h.walletFund(f.accounts[20], e, 100n * TRAC);
      await h.scoreEpoch(e, n1, 300n * TRAC);
      await h.claimReceipts(n1, p, 30n * TRAC);
      await h.publishingPool(e, POOL);
      await reduce(e, reduction);
      await h.toEpoch(e + 1n);

      const previewed = await f.KPI.getNetNodeRewards(n1.identityId, e);
      const paid = await h.claim(n1.operational, n1.tokenId);
      const s = await netSplit(n1, e);
      expect(s.netPool, what).to.equal(netPool);
      expect(s.publishing, what).to.equal(netPool); // the node's score is the epoch's whole score
      expect(s.queryInference, what).to.be.greaterThan(0n);
      expect(await f.Vault.getNetNodeEpochRewards(n1.identityId, e), what).to.equal(s.net);
      expect(previewed, what).to.equal(s.net);
      expect(paid, what).to.be.greaterThan(0n);
    }
  });

  it("a withdrawn position's epoch and the reward carry of a redelegation read the same net pool", async () => {
    const a = await h.epochNow();
    const n1 = await h.createSeller(1_250_000n * TRAC, 1_000n);
    const n2 = await h.createSeller(900_000n * TRAC, 500n);
    const d1 = f.accounts[10];
    const t1 = await h.delegate(d1, n1.identityId, 300_000n * TRAC);
    const e = await h.valueIn(
      a,
      [
        [n1, 30n * TRAC, 300n * TRAC],
        [n2, 20n * TRAC, 200n * TRAC],
      ],
      1_000n * TRAC,
    );
    await reduce(e, 400n * TRAC);
    await h.claim(d1, t1);
    // Mid-epoch the position moves to n2, which then proves again.
    await f.StakingNFT.connect(d1).redelegate(t1, n2.identityId);
    const index = await f.RSS.getEpochLastScorePerStake(n2.identityId, e);
    const effective = await f.Vault.getNodeEffectiveStake(n2.identityId);
    await f.RSS.setNodeEpochScorePerStake(e, n2.identityId, 2n * index);
    await f.RSS.addToNodeEpochScore(e, n2.identityId, (effective * index) / SCALE18);
    await f.RSS.addToAllNodesEpochScore(e, (effective * index) / SCALE18);
    const snapshot = await takeSnapshot();

    // Staying to the end of the epoch and claiming: the carry on n1, the position on n2.
    await h.toEpoch(e + 1n);
    const stayed = await h.claim(d1, t1);

    // Withdrawing instead, and claiming the epoch once it has ended.
    await snapshot.restore();
    await f.StakingNFT.connect(d1).withdraw(t1);
    await h.toEpoch(e + 1n);
    const before = await h.balanceOf(d1.address);
    await f.StakingV10.connect(f.accounts[25]).claimWithdrawnEpoch(t1);
    const paid = (await h.balanceOf(d1.address)) - before;
    expect(paid).to.equal(stayed);

    const key = hre.ethers.toBeHex(t1, 32);
    const [s1, s2] = [await netSplit(n1, e), await netSplit(n2, e)];
    expect(s1.netPool).to.equal(600n * TRAC);
    const onN1 = ((await f.RSS.getEpochNodeDelegatorScore(e, n1.identityId, key)) * s1.net) / s1.nodeScore;
    const onN2 = ((await f.RSS.getEpochNodeDelegatorScore(e, n2.identityId, key)) * s2.net) / s2.nodeScore;
    expect([onN1 > 0n, onN2 > 0n]).to.deep.equal([true, true]);
    expect(paid).to.equal(onN1 + onN2);
    expect(await f.Vault.getNetNodeEpochRewards(n1.identityId, e)).to.equal(s1.net);
    expect(await f.Vault.getNetNodeEpochRewards(n2.identityId, e)).to.equal(s2.net);
  });

  it('no reduction reaches an epoch that has ended, so a split once recorded never moves; a later epoch takes its own', async () => {
    const n1 = await h.createSeller(1_250_000n * TRAC, 1_000n);
    const e = await h.valueIn(await h.epochNow(), [[n1, 30n * TRAC, 300n * TRAC]], 1_000n * TRAC);
    await reduce(e, 100n * TRAC);
    await h.toEpoch(e + 1n);
    await expect(reduce(e, 1n)).to.be.revertedWithCustomError(Reductions, 'EpochEnded').withArgs(e, e + 1n);

    await h.claim(n1.operational, n1.tokenId);
    const split = await f.Vault.getNetNodeEpochRewards(n1.identityId, e);
    expect(split).to.equal((await netSplit(n1, e)).net);
    // The current epoch and later ones take reductions; the recorded split stays.
    await reduce(e + 1n, 50n * TRAC);
    await reduce(e + 5n, 50n * TRAC);
    expect(await f.Vault.getNetNodeEpochRewards(n1.identityId, e)).to.equal(split);
    expect(await f.KPI.getNetNodeRewards(n1.identityId, e)).to.equal(split);
    expect(await Reductions.epochReduction(e)).to.equal(100n * TRAC);
  });

  it('with no storage in the Hub, a claim pays the whole pool, as 10.1.0', async () => {
    const bare = await loadFixture(deployWithoutStorage);
    const b = rewardsHelpers({ f: bare, domain: await queryInferenceDomain(bare.QIS), firstAccount: 30, key: hardhatWallet(60) });
    expect(await bare.StakingV10.publishingPoolReductionStorage()).to.equal(hre.ethers.ZeroAddress);
    expect(await bare.KPI.publishingPoolReductionStorage()).to.equal(hre.ethers.ZeroAddress);
    const n1 = await b.createSeller(1_250_000n * TRAC, 1_000n);
    const e = await b.valueIn(await b.epochNow(), [[n1, 30n * TRAC, 300n * TRAC]], 1_000n * TRAC);
    await b.toEpoch(e + 1n);
    const previewed = await bare.KPI.getNetNodeRewards(n1.identityId, e);
    await b.claim(n1.operational, n1.tokenId);
    const s = await b.split(n1, e);
    expect(s.publishing).to.equal(1_000n * TRAC);
    expect(await bare.Vault.getNetNodeEpochRewards(n1.identityId, e)).to.equal(s.net);
    expect(previewed).to.equal(s.net);
  });
});
