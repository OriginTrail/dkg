// The development deploy of the subscription contracts (OT-RFC-27), run through
// the real deploy steps 052c to 052g on the in-process network:
//   - every contract is registered in the Hub and wired, in an order that lets
//     each initialize as it is deployed;
//   - the marketplace settings of deployments/parameters.json are
//     ParametersStorage's (10.1.0), λ among them, and the storages nodes read
//     report them; a later run forwards a λ only if it differs from the one
//     set, which then applies at once;
//   - the activation epoch is the deployment epoch, so a subscription can be funded
//     right after the deploy, as the suites and the local devnet do;
//   - ServiceSpendingStorage is registered, and the cap it applies,
//     ParametersStorage's, is 0, so an account scheduled in full pays for
//     services from its top-up buffer alone until the cap is raised there,
//     which holds at once, as the Hub's StakingV10 and StakingKPI read the
//     storage.

import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { Contract } from 'ethers';
import hre from 'hardhat';

import {
  ServiceSpendingStorage,
  ServiceSubscriptionsStorage,
  QueryInferenceSettlement,
  QueryInferenceStorage,
  ServiceSubscriptions,
  ServiceSubscriptionsWallet,
  StakingKPI,
} from '../typechain';
import { deployAccountStack } from './helpers/account-stack';
import { ACCOUNT_STACK_TAGS, TRAC, subscriptionIdOf, walletRequestOf } from './helpers/conviction-service';

async function deployFixture() {
  const stack = await deployAccountStack([
    ...ACCOUNT_STACK_TAGS,
    'ServiceSubscriptions',
    'QueryInferenceSettlement',
    'QueryInferenceActivation',
    'StakingKPI',
    'ServiceSpendingStorage',
  ]);
  const at = async <T>(name: string) =>
    (await hre.ethers.getContractAt(name, await stack.Hub.getContractAddress(name))) as T;
  return {
    ...stack,
    QIS: await at<QueryInferenceStorage>('QueryInferenceStorage'),
    SSS: await at<ServiceSubscriptionsStorage>('ServiceSubscriptionsStorage'),
    SS: await at<ServiceSubscriptions>('ServiceSubscriptions'),
    SSW: await at<ServiceSubscriptionsWallet>('ServiceSubscriptionsWallet'),
    QS: await at<QueryInferenceSettlement>('QueryInferenceSettlement'),
    KPI: await at<StakingKPI>('StakingKPI'),
    Spending: await at<ServiceSpendingStorage>('ServiceSpendingStorage'),
  };
}

describe('@integration The development deploy of the subscription contracts', () => {
  beforeEach(() => {
    hre.helpers.resetDeploymentsJson();
  });

  it('registers and wires every contract, at the versions of this release', async () => {
    const { Hub, Token, QIS, SSS, SS, SSW, QS, PC, StakingV10, KPI, Spending, Params } = await loadFixture(deployFixture);
    expect(await Params.version()).to.equal('10.1.0');
    expect(await QIS.version()).to.equal('1.1.0');
    expect(await SSS.version()).to.equal('1.3.0');
    expect(await SS.version()).to.equal('1.6.0');
    expect(await PC.version()).to.equal('10.5.0');
    expect(await StakingV10.version()).to.equal('10.2.0');
    expect(await KPI.version()).to.equal('10.2.0');
    expect(await Spending.version()).to.equal('1.1.0');
    expect(await Spending.name()).to.equal('ServiceSpendingStorage');
    expect(await Hub['isContract(address)'](await Spending.getAddress())).to.equal(true);
    expect(await StakingV10.serviceSpendingStorage()).to.equal(await Spending.getAddress());
    expect(await KPI.serviceSpendingStorage()).to.equal(await Spending.getAddress());
    // The cap is 0 as deployed: an account scheduled in full spends no base on services, as under 10.3.0.
    expect(await Params.baseServiceCapPerWindow()).to.equal(0n);
    expect(await Spending.effectiveBaseServiceCap()).to.equal(0n);
    expect(await SSW.version()).to.equal('1.1.0');
    expect(await QS.version()).to.equal('1.1.0');
    expect(await QS.name()).to.equal('QueryInferenceSettlement');
    expect(await Hub['isContract(address)'](await QS.getAddress())).to.equal(true);
    for (const [getter, name] of [
      ['queryInferenceStorage', 'QueryInferenceStorage'],
      ['serviceSubscriptionsStorage', 'ServiceSubscriptionsStorage'],
      ['chronos', 'Chronos'],
      ['identityStorage', 'IdentityStorage'],
      ['profileStorage', 'ProfileStorage'],
      ['shardingTableStorage', 'ShardingTableStorage'],
      ['randomSamplingStorage', 'RandomSamplingStorage'],
      ['convictionStakingStorage', 'ConvictionStakingStorage'],
      ['parametersStorage', 'ParametersStorage'],
    ] as const) {
      expect(await (QS as unknown as Record<string, () => Promise<string>>)[getter](), getter).to.equal(
        await Hub.getContractAddress(name),
      );
    }

    expect(await SS.queryInferenceStorage()).to.equal(await QIS.getAddress());
    expect(await SS.serviceSubscriptionsStorage()).to.equal(await SSS.getAddress());
    expect(await SS.convictionStakingStorage()).to.equal(await Hub.getContractAddress('ConvictionStakingStorage'));
    expect(await SSW.queryInferenceStorage()).to.equal(await QIS.getAddress());
    expect(await SSW.serviceSubscriptionsStorage()).to.equal(await SSS.getAddress());
    expect(await SSW.tokenContract()).to.equal(await Token.getAddress());
    expect(await SSW.stakingStorageAddress()).to.equal(await Hub.getContractAddress('ConvictionStakingStorage'));
    expect(await SSW.chronos()).to.equal(await Hub.getContractAddress('Chronos'));
    expect(await SSW.parametersStorage()).to.equal(await Hub.getContractAddress('ParametersStorage'));
    expect(await SSW.status()).to.equal(true);
  });

  it("lets the Hub owner set the cap on base service spending in ParametersStorage, which holds at once, as the Hub's StakingV10 reads the storage", async () => {
    const { Hub, Spending, Params, accounts } = await loadFixture(deployFixture);
    const owner = await hre.ethers.getSigner(await Hub.owner());
    const other = accounts.find((a) => a.address !== owner.address)!;
    await expect(Params.connect(other).setBaseServiceCapPerWindow(100n * TRAC)).to.be.revertedWith(
      'Only Hub Owner, Hub, or Multisig Owner can call',
    );
    await expect(Params.connect(owner).setBaseServiceCapPerWindow(100n * TRAC))
      .to.emit(Params, 'ParameterChanged')
      .withArgs('baseServiceCapPerWindow', 100n * TRAC);
    expect(await Spending.effectiveBaseServiceCap()).to.equal(100n * TRAC);
  });

  it('sets the marketplace settings of the development environment in ParametersStorage, λ included, and the storages report them', async () => {
    const { QIS, SSS, Params } = await loadFixture(deployFixture);
    expect(await Params.lambdaBps()).to.equal(5_000n);
    expect(await Params.maxItemsPerBatch()).to.equal(256n);
    expect(await Params.maxGroupsPerBatch()).to.equal(32n);
    expect(await Params.maxBudgetsPerSubscription()).to.equal(16n);
    expect(await Params.subscriptionLeadEpochs()).to.equal(1n);
    expect(await Params.baseServiceCapPerWindow()).to.equal(0n);
    // Not listed for development: the constructor default.
    expect(await Params.minimumRequiredSignatures()).to.equal(2n);
    expect(await QIS.paused()).to.equal(false);
    const [activation, paused, maxGroups, maxItems] = await QIS.batchState();
    expect([activation, paused, maxGroups, maxItems]).to.deep.equal([await QIS.activationEpoch(), false, 32n, 256n]);
    expect(await SSS.maxBudgetsPerSubscription()).to.equal(16n);
  });

  it('a later run forwards no λ equal to the one set, before an epoch boundary or after it, and a λ that differs applies at once', async () => {
    const { Hub, Chronos, Params } = await loadFixture(deployFixture);
    const forward = async (fn: string, args: unknown[]) =>
      Hub.forwardCall(await Params.getAddress(), Params.interface.encodeFunctionData(fn, args));
    const helpers = hre.helpers as unknown as {
      parametersConfig: Record<string, Record<string, Record<string, unknown>>>;
      contractDeployments: { contracts: Record<string, { evmAddress: string }> };
    };
    const config = helpers.parametersConfig.development.ParametersStorage;
    const saved = { ...config };
    const deployments = helpers.contractDeployments;
    helpers.contractDeployments = {
      contracts: { Hub: { evmAddress: await Hub.getAddress() }, ParametersStorage: { evmAddress: await Params.getAddress() } },
    };
    /** A run's parameter step for the storage, and what it logged of the setters it forwarded. */
    const rerun = async () => {
      const lines: string[] = [];
      const original = console.log;
      console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
      try {
        await hre.helpers.updateContractParameters('ParametersStorage', Params as unknown as Contract);
      } finally {
        console.log = original;
      }
      return lines.filter((l) => l.includes('Setting parameter'));
    };
    try {
      // The deploy's own values: nothing to forward.
      expect(await rerun()).to.deep.equal([]);

      // Governance sets λ 3,000, and the configuration follows.
      const c = await Chronos.getCurrentEpoch();
      await forward('setLambdaBps', [3_000n]);
      config.lambdaBps = '3000';
      expect(await rerun()).to.deep.equal([]);
      await time.increaseTo(await Chronos.timestampForEpoch(c + 1n));
      expect(await rerun()).to.deep.equal([]);
      expect(await Params.lambdaBps()).to.equal(3_000n);

      // A configuration that differs is forwarded, and reads at once.
      config.lambdaBps = '2500';
      expect(await rerun()).to.deep.equal(["[ParametersStorage] Setting parameter 'lambdaBps' value to be 2500."]);
      expect(await Params.lambdaBps()).to.equal(2_500n);
      expect(await rerun()).to.deep.equal([]);
    } finally {
      for (const key of Object.keys(config)) delete config[key];
      Object.assign(config, saved);
      helpers.contractDeployments = deployments;
    }
  });

  it('activates in the deployment epoch, so a wallet subscription is funded right after the deploy', async () => {
    const { Chronos, Token, QIS, SSS, SSW, Params, accounts } = await loadFixture(deployFixture);
    const epoch = await Chronos.getCurrentEpoch();
    expect(await QIS.activationEpoch()).to.equal(epoch);
    // The epoch takes λ when its first value counts.
    expect(await Params.lambdaBps()).to.equal(5_000n);
    expect(await QIS.getEpochTotals(epoch)).to.deep.equal([0n, 0n, 0n]);

    const buyer = accounts[21];
    await Token.connect(buyer).approve(await SSW.getAddress(), 10n * TRAC);
    await SSW.connect(buyer).fundFromWallet(walletRequestOf(epoch));
    expect(await SSS.subscriptionExists(subscriptionIdOf(buyer.address, epoch))).to.equal(true);
    expect(await QIS.walletFunding(epoch)).to.equal(10n * TRAC);
    expect(await QIS.walletFunding(epoch + 1n)).to.equal(0n);
  });
});
