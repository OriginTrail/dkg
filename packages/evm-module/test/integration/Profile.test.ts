/* eslint-disable @typescript-eslint/no-unused-expressions */

import { time } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import hre, { deployments } from 'hardhat';

import {
  Profile,
  ProfileStorage,
  Chronos,
  Hub,
  StakingStorage,
  AskStorage,
  ParametersStorage,
  ConvictionStakingStorage,
  IdentityStorage,
  ShardingTableStorage,
} from '../../typechain';
import { createProfile } from '../helpers/profile-helpers';

/* ───────────────────────────── tests ───────────────────────────── */

describe('Profile Contract', function () {
  // These tests run a full `deployments.fixture` (the whole V10 stack) which,
  // under load, exceeds Mocha's 40s default. `hardhat.node.config.ts` (used by
  // the repo's run-tests.js) has no mocha block to raise it, so set it here.
  this.timeout(600000);

  describe('Edge Case Fee Scenarios', () => {
    describe('When in Epoch 1', () => {
      const fixtureEpoch1 = deployments.createFixture(async () => {
        await hre.deployments.fixture([
          'Chronos',
          'Profile',
          'ParametersStorage',
        ]);
        const signers = await hre.ethers.getSigners();
        const contracts = {
          profile: await hre.ethers.getContract<Profile>('Profile'),
          chronos: await hre.ethers.getContract<Chronos>('Chronos'),
          parametersStorage:
            await hre.ethers.getContract<ParametersStorage>(
              'ParametersStorage',
            ),
        };
        const accounts = {
          node1: { operational: signers[1], admin: signers[2] },
        };

        await contracts.parametersStorage
          .connect(signers[0])
          .setOperatorFeeUpdateDelay(0);

        const { identityId } = await createProfile(
          contracts.profile,
          accounts.node1,
        );

        // Fast-forward to epoch-1 if we are in epoch 0
        if ((await contracts.chronos.getCurrentEpoch()) < 1n) {
          await time.increase(
            (await contracts.chronos.timeUntilNextEpoch()) + 1n,
          );
        }
        return { ...contracts, ...accounts, identityId };
      });

      it('should allow fee update without checking previous epochs', async () => {
        const { profile, chronos, node1, identityId } = await fixtureEpoch1();

        expect(await chronos.getCurrentEpoch()).to.equal(1n);

        // The check for previous epoch claims should not apply in epoch 1
        await expect(
          profile.connect(node1.admin).updateOperatorFee(identityId, 1000), // 10%
        ).to.not.be.reverted;
      });
    });
  });
});

/* ───────── recreate-profile-recovery 0001 — id-keyed state ───────── */

describe('@integration Profile recreate preserves id-keyed state', function () {
  // Full-stack deploy fixture per test; raise above Mocha's 40s default
  // (node config has no mocha block — same reason as the suite above).
  this.timeout(600000);

  const fixtureRecreate = deployments.createFixture(async () => {
    await hre.deployments.fixture(['Profile']);
    const signers = await hre.ethers.getSigners();
    const contracts = {
      hub: await hre.ethers.getContract<Hub>('Hub'),
      profile: await hre.ethers.getContract<Profile>('Profile'),
      profileStorage:
        await hre.ethers.getContract<ProfileStorage>('ProfileStorage'),
      identityStorage:
        await hre.ethers.getContract<IdentityStorage>('IdentityStorage'),
      stakingStorage:
        await hre.ethers.getContract<StakingStorage>('StakingStorage'),
      convictionStakingStorage:
        await hre.ethers.getContract<ConvictionStakingStorage>(
          'ConvictionStakingStorage',
        ),
      askStorage: await hre.ethers.getContract<AskStorage>('AskStorage'),
      shardingTableStorage:
        await hre.ethers.getContract<ShardingTableStorage>(
          'ShardingTableStorage',
        ),
    };
    await contracts.hub.setContractAddress('HubOwner', signers[0].address);
    return { ...contracts, signers };
  });

  it('staking/conviction state pre-seeded under a bricked identityId survives recreate', async () => {
    const {
      profile,
      profileStorage,
      identityStorage,
      convictionStakingStorage,
      signers,
    } = await fixtureRecreate();

    const operational = signers[0];
    const admin = signers[1];
    const nodeId =
      '0x07f38512786964d9e70453371e7c98975d284100d44bd68dab67fe00b525cb66';

    // Mint identity 1 + profile, then wipe ONLY the profile — the testnet
    // ProfileStorage-redeploy state: Identity + id-keyed state survive.
    await profile
      .connect(operational)
      .createProfile(admin.address, [], 'Recover Node', nodeId, 1000);
    const identityId = await identityStorage.getIdentityId(
      operational.address,
    );

    const seededOperatorFee = hre.ethers.parseEther('67');
    // Canonical V10 stake is ConvictionStakingStorage.nodeStakeV10 (read by
    // Ask/ShardingTable/StakingV10). V8 StakingStorage.getNodeStake is
    // unmaintained post-migration. No public nodeStakeV10 setter exists, so
    // assert it is invariant across recreate (recreate writes only
    // ProfileStorage, never CSS) alongside a non-zero operator-fee balance
    // (a real CSS setter) to prove id-keyed CSS state survives.
    await convictionStakingStorage
      .connect(signers[0])
      .setOperatorFeeBalance(identityId, seededOperatorFee);
    const stakeV10Before =
      await convictionStakingStorage.getNodeStakeV10(identityId);

    await profileStorage.connect(signers[0]).deleteProfile(identityId);
    expect(await profileStorage.profileExists(identityId)).to.equal(false);
    expect(
      await convictionStakingStorage.getOperatorFeeBalance(identityId),
    ).to.equal(seededOperatorFee);

    const lastIdBefore = await identityStorage.lastIdentityId();

    await expect(
      profile
        .connect(admin)
        .recreateProfile(operational.address, 'Recover Node', nodeId),
    ).to.not.be.reverted;

    // Profile restored under the SAME id; no new identity minted; the
    // pre-seeded id-keyed state is still addressable and unchanged.
    expect(await profileStorage.profileExists(identityId)).to.equal(true);
    expect(await profileStorage.getNodeId(identityId)).to.equal(nodeId);
    expect(await identityStorage.lastIdentityId()).to.equal(lastIdBefore);
    expect(
      await identityStorage.getIdentityId(operational.address),
    ).to.equal(identityId);
    expect(
      await convictionStakingStorage.getNodeStakeV10(identityId),
    ).to.equal(stakeV10Before);
    expect(
      await convictionStakingStorage.getOperatorFeeBalance(identityId),
    ).to.equal(seededOperatorFee);
  });

  it('recomputes the Ask active set when the recovered node is in the sharding table', async () => {
    const {
      profile,
      profileStorage,
      identityStorage,
      askStorage,
      shardingTableStorage,
      signers,
    } = await fixtureRecreate();
    const operational = signers[0];
    const admin = signers[1];
    const nodeId =
      '0x07f38512786964d9e70453371e7c98975d284100d44bd68dab67fe00b525cb66';

    await profile
      .connect(operational)
      .createProfile(admin.address, [], 'Recover Node', nodeId, 1000);
    const identityId = await identityStorage.getIdentityId(
      operational.address,
    );
    await profileStorage.connect(signers[0]).deleteProfile(identityId);

    // Node still in the ring; AskStorage carries a stale aggregate.
    await shardingTableStorage
      .connect(signers[0])
      .createNodeObject(1, nodeId, identityId, 1);
    await askStorage.connect(signers[0]).setTotalActiveStake(777n);
    expect(await askStorage.prevTotalActiveStake()).to.equal(0n);

    await profile
      .connect(admin)
      .recreateProfile(operational.address, 'Recover Node', nodeId);

    // recalculateActiveSet ran: it copies totalActiveStake -> prev first.
    expect(await askStorage.prevTotalActiveStake()).to.equal(777n);
  });

  it('does not recompute the Ask active set when the recovered node is not in the sharding table', async () => {
    const {
      profile,
      profileStorage,
      identityStorage,
      askStorage,
      signers,
    } = await fixtureRecreate();
    const operational = signers[0];
    const admin = signers[1];
    const nodeId =
      '0x07f38512786964d9e70453371e7c98975d284100d44bd68dab67fe00b525cb66';

    await profile
      .connect(operational)
      .createProfile(admin.address, [], 'Recover Node', nodeId, 1000);
    const identityId = await identityStorage.getIdentityId(
      operational.address,
    );
    await profileStorage.connect(signers[0]).deleteProfile(identityId);

    await askStorage.connect(signers[0]).setTotalActiveStake(777n);

    await profile
      .connect(admin)
      .recreateProfile(operational.address, 'Recover Node', nodeId);

    // Node not in the ring → guard skips recalc → prev stays 0.
    expect(await askStorage.prevTotalActiveStake()).to.equal(0n);
  });
});
