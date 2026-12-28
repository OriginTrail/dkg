import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { Contract, Interface } from 'ethers';
import hre from 'hardhat';

import parameters from '../../deployments/parameters.json';
import { ParametersStorage, Hub } from '../../typechain';
import { Helpers } from '../../utils/helpers';

type ParametersStorageFixture = {
  accounts: SignerWithAddress[];
  Hub: Hub;
  ParametersStorageInterface: Interface;
  ParametersStorage: ParametersStorage;
};

describe('@unit ParametersStorage contract', function () {
  let accounts: SignerWithAddress[];
  let Hub: Hub;
  let ParametersStorageInterface: Interface;
  let ParametersStorage: ParametersStorage;
  let minimumStake;
  let stakeWithdrawalDelay;

  async function deployParametersStorageFixture(): Promise<ParametersStorageFixture> {
    await hre.deployments.fixture(['ParametersStorage']);
    Hub = await hre.ethers.getContract<Hub>('Hub');
    ParametersStorageInterface = new hre.ethers.Interface(
      hre.helpers.getAbi('ParametersStorage'),
    );
    ParametersStorage =
      await hre.ethers.getContract<ParametersStorage>('ParametersStorage');
    accounts = await hre.ethers.getSigners();
    await Hub.setContractAddress('HubOwner', accounts[0].address);

    return { accounts, Hub, ParametersStorageInterface, ParametersStorage };
  }

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    ({ accounts, Hub, ParametersStorageInterface, ParametersStorage } =
      await loadFixture(deployParametersStorageFixture));
  });

  it('validate minimum stake for owner, expect to pass', async () => {
    const minStakeInContract = '50000000000000000000000';
    const newMinSakeValue = '40000000000000000000000';
    minimumStake = await ParametersStorage.minimumStake();

    expect(minimumStake.toString()).be.eql(minStakeInContract);

    // set a new value for min stake and validate is correct
    await Hub.forwardCall(
      await ParametersStorage.getAddress(),
      ParametersStorageInterface.encodeFunctionData('setMinimumStake', [
        newMinSakeValue,
      ]),
    );
    minimumStake = await ParametersStorage.minimumStake();

    expect(minimumStake.toString()).be.eql(newMinSakeValue);
  });

  it('validate minimum stake for non owner, expect to fail', async () => {
    minimumStake = await ParametersStorage.minimumStake();

    await expect(
      ParametersStorage.connect(accounts[1]).setMinimumStake(
        minimumStake.toString(),
      ),
    ).to.be.revertedWith('Only Hub Owner, Hub, or Multisig Owner can call');
  });

  it('validate stake withdrawal delay for owner, expect to pass', async () => {
    const valueInContract = 1;
    const newValue = '7';
    stakeWithdrawalDelay = await ParametersStorage.stakeWithdrawalDelay();
    expect(Number(stakeWithdrawalDelay) / 60).to.eql(valueInContract);

    // set new value for stake withdrawal delay and validate is correct
    await Hub.forwardCall(
      await ParametersStorage.getAddress(),
      ParametersStorageInterface.encodeFunctionData('setStakeWithdrawalDelay', [
        newValue,
      ]),
    );
    stakeWithdrawalDelay = await ParametersStorage.stakeWithdrawalDelay();

    expect(stakeWithdrawalDelay.toString()).be.eql(newValue);
  });

  it('validate stake withdrawal delay for non owner', async () => {
    stakeWithdrawalDelay = await ParametersStorage.stakeWithdrawalDelay();

    await expect(
      ParametersStorage.connect(accounts[1]).setStakeWithdrawalDelay(
        stakeWithdrawalDelay.toString(),
      ),
    ).to.be.revertedWith('Only Hub Owner, Hub, or Multisig Owner can call');
  });

  describe('protocol treasury fee', () => {
    it('defaults: fee = 300 bps (3%), treasury = zero address, cap = 1000 bps', async () => {
      expect(await ParametersStorage.protocolTreasuryFee()).to.equal(300n);
      expect(await ParametersStorage.protocolTreasury()).to.equal(
        hre.ethers.ZeroAddress,
      );
      expect(await ParametersStorage.MAX_PROTOCOL_TREASURY_FEE()).to.equal(
        1000n,
      );
    });

    it('owner can set protocolTreasuryFee within the cap and it emits ParameterChanged', async () => {
      const tx = await Hub.forwardCall(
        await ParametersStorage.getAddress(),
        ParametersStorageInterface.encodeFunctionData('setProtocolTreasuryFee', [
          500,
        ]),
      );
      await expect(tx)
        .to.emit(ParametersStorage, 'ParameterChanged')
        .withArgs('protocolTreasuryFee', 500n);
      expect(await ParametersStorage.protocolTreasuryFee()).to.equal(500n);
    });

    it('owner can set the fee to the cap and to 0 (disable)', async () => {
      await Hub.forwardCall(
        await ParametersStorage.getAddress(),
        ParametersStorageInterface.encodeFunctionData('setProtocolTreasuryFee', [
          1000,
        ]),
      );
      expect(await ParametersStorage.protocolTreasuryFee()).to.equal(1000n);

      await Hub.forwardCall(
        await ParametersStorage.getAddress(),
        ParametersStorageInterface.encodeFunctionData('setProtocolTreasuryFee', [
          0,
        ]),
      );
      expect(await ParametersStorage.protocolTreasuryFee()).to.equal(0n);
    });

    it('setProtocolTreasuryFee reverts above the cap', async () => {
      await expect(
        Hub.forwardCall(
          await ParametersStorage.getAddress(),
          ParametersStorageInterface.encodeFunctionData(
            'setProtocolTreasuryFee',
            [1001],
          ),
        ),
      ).to.be.revertedWith('protocolTreasuryFee too large');
    });

    it('setProtocolTreasuryFee reverts for non-owner', async () => {
      await expect(
        ParametersStorage.connect(accounts[1]).setProtocolTreasuryFee(100),
      ).to.be.revertedWith('Only Hub Owner, Hub, or Multisig Owner can call');
    });

    it('owner can set protocolTreasury and it emits ProtocolTreasurySet', async () => {
      const treasury = accounts[3].address;
      const tx = await Hub.forwardCall(
        await ParametersStorage.getAddress(),
        ParametersStorageInterface.encodeFunctionData('setProtocolTreasury', [
          treasury,
        ]),
      );
      await expect(tx)
        .to.emit(ParametersStorage, 'ProtocolTreasurySet')
        .withArgs(treasury);
      expect(await ParametersStorage.protocolTreasury()).to.equal(treasury);
    });

    it('setProtocolTreasury reverts for non-owner', async () => {
      await expect(
        ParametersStorage.connect(accounts[1]).setProtocolTreasury(
          accounts[3].address,
        ),
      ).to.be.revertedWith('Only Hub Owner, Hub, or Multisig Owner can call');
    });
  });

  describe('minPcaCommitmentForCgWaiver (OT-RFC-53 waiver floor)', () => {
    it('defaults to 25,000 TRAC', async () => {
      expect(await ParametersStorage.minPcaCommitmentForCgWaiver()).to.equal(
        hre.ethers.parseEther('25000'),
      );
    });

    it('owner can set it, the value updates, and it emits ParameterChanged', async () => {
      const v = hre.ethers.parseEther('5000');
      const tx = await Hub.forwardCall(
        await ParametersStorage.getAddress(),
        ParametersStorageInterface.encodeFunctionData(
          'setMinPcaCommitmentForCgWaiver',
          [v],
        ),
      );
      await expect(tx)
        .to.emit(ParametersStorage, 'ParameterChanged')
        .withArgs('minPcaCommitmentForCgWaiver', v);
      expect(await ParametersStorage.minPcaCommitmentForCgWaiver()).to.equal(v);
    });

    it('setMinPcaCommitmentForCgWaiver reverts for non-owner', async () => {
      await expect(
        ParametersStorage.connect(accounts[1]).setMinPcaCommitmentForCgWaiver(
          hre.ethers.parseEther('1'),
        ),
      ).to.be.revertedWith('Only Hub Owner, Hub, or Multisig Owner can call');
    });
  });

  describe('version and constructor defaults (10.1.0)', () => {
    it('is ParametersStorage, version 10.1.0', async () => {
      expect(await ParametersStorage.name()).to.equal('ParametersStorage');
      expect(await ParametersStorage.version()).to.equal('10.1.0');
    });

    it('the constructor sets 2 required signatures, λ 5,000 bps, batches of 256 items in 32 groups, 16 budgets a subscription, a lead of 1 epoch and no base service cap', async () => {
      // A fresh deployment, since the deploy step applies parameters.json.
      const Factory = await hre.ethers.getContractFactory('ParametersStorage');
      const fresh = (await Factory.deploy(
        await Hub.getAddress(),
        1n,
      )) as unknown as ParametersStorage;
      await fresh.waitForDeployment();

      expect(await fresh.minimumRequiredSignatures()).to.equal(2n);
      expect(await fresh.lambdaBps()).to.equal(5_000n);
      expect(await fresh.maxItemsPerBatch()).to.equal(256n);
      expect(await fresh.maxGroupsPerBatch()).to.equal(32n);
      expect(await fresh.maxBudgetsPerSubscription()).to.equal(16n);
      expect(await fresh.subscriptionLeadEpochs()).to.equal(1n);
      expect(await fresh.baseServiceCapPerWindow()).to.equal(0n);
    });

    it('names the upper bounds its setters keep', async () => {
      expect(await ParametersStorage.MAX_LAMBDA_BPS()).to.equal(10_000n);
      expect(await ParametersStorage.MAX_ITEMS_PER_BATCH()).to.equal(1_024n);
      expect(
        await ParametersStorage.MAX_BUDGETS_PER_SUBSCRIPTION(),
      ).to.equal(32n);
    });
  });

  describe('the marketplace settings', () => {
    const MAX_UINT96 = (1n << 96n) - 1n;
    type Setting = {
      name: string;
      setter: string;
      accepted: bigint[];
      refused: bigint[];
    };
    // Each setting with the values its setter takes, both ends included, and
    // the values it refuses. The cap per window has no bound.
    const SETTINGS: Setting[] = [
      {
        name: 'lambdaBps',
        setter: 'setLambdaBps',
        accepted: [0n, 7_500n, 10_000n],
        refused: [10_001n, 65_535n],
      },
      {
        name: 'maxItemsPerBatch',
        setter: 'setMaxItemsPerBatch',
        accepted: [1n, 512n, 1_024n],
        refused: [0n, 1_025n, 65_535n],
      },
      {
        name: 'maxGroupsPerBatch',
        setter: 'setMaxGroupsPerBatch',
        accepted: [1n, 64n, 255n],
        refused: [0n],
      },
      {
        name: 'maxBudgetsPerSubscription',
        setter: 'setMaxBudgetsPerSubscription',
        accepted: [1n, 8n, 32n],
        refused: [0n, 33n, 255n],
      },
      {
        name: 'subscriptionLeadEpochs',
        setter: 'setSubscriptionLeadEpochs',
        accepted: [1n, 3n, 255n],
        refused: [0n],
      },
      {
        name: 'baseServiceCapPerWindow',
        setter: 'setBaseServiceCapPerWindow',
        accepted: [1_000n * 10n ** 18n, MAX_UINT96, 0n],
        refused: [],
      },
    ];

    type Setter = (value: bigint) => Promise<unknown>;
    const setterOf = (contract: ParametersStorage, setter: string): Setter =>
      (contract as unknown as Record<string, Setter>)[setter];
    const valueOf = (name: string): Promise<bigint> =>
      (ParametersStorage as unknown as Record<string, () => Promise<bigint>>)[
        name
      ]();
    const forward = async (setter: string, value: bigint) =>
      Hub.forwardCall(
        await ParametersStorage.getAddress(),
        ParametersStorageInterface.encodeFunctionData(setter, [value]),
      );

    for (const { name, setter, accepted, refused } of SETTINGS) {
      it(`${setter} takes ${accepted.join(', ')} from the Hub owner, and each emits ParameterChanged`, async () => {
        for (const value of accepted) {
          await expect(setterOf(ParametersStorage, setter)(value))
            .to.emit(ParametersStorage, 'ParameterChanged')
            .withArgs(name, value);
          expect(await valueOf(name)).to.equal(value);
        }
      });

      it(`${setter} works through Hub.forwardCall`, async () => {
        for (const value of accepted) {
          await expect(forward(setter, value))
            .to.emit(ParametersStorage, 'ParameterChanged')
            .withArgs(name, value);
          expect(await valueOf(name)).to.equal(value);
        }
      });

      if (refused.length > 0) {
        it(`${setter} refuses ${refused.join(', ')} with InvalidParameter('${name}'), directly and through Hub.forwardCall, leaving the value as it was`, async () => {
          const before = await valueOf(name);
          for (const value of refused) {
            await expect(setterOf(ParametersStorage, setter)(value))
              .to.be.revertedWithCustomError(
                ParametersStorage,
                'InvalidParameter',
              )
              .withArgs(name);
            await expect(forward(setter, value))
              .to.be.revertedWithCustomError(
                ParametersStorage,
                'InvalidParameter',
              )
              .withArgs(name);
          }
          expect(await valueOf(name)).to.equal(before);
        });
      }

      it(`${setter} reverts for non-owner`, async () => {
        const before = await valueOf(name);
        await expect(
          setterOf(ParametersStorage.connect(accounts[1]), setter)(accepted[0]),
        ).to.be.revertedWith('Only Hub Owner, Hub, or Multisig Owner can call');
        expect(await valueOf(name)).to.equal(before);
      });
    }
  });

  describe("the testnet's values in deployments/parameters.json", () => {
    it('reach a new ParametersStorage through the Hub transaction that registers it, the registration deposit of 100 TRAC and no treasury fee among them, which its constructor sets to 0 and 300', async () => {
      const config = parameters.testnet.ParametersStorage;
      // As step 003 deploys it on the testnet.
      const fresh = (await (
        await hre.ethers.getContractFactory('ParametersStorage')
      ).deploy(await Hub.getAddress(), config.v81ReleaseEpoch)) as unknown as ParametersStorage;
      await fresh.waitForDeployment();
      expect(await fresh.contextGraphRegistrationDeposit()).to.equal(0n);
      expect(await fresh.protocolTreasuryFee()).to.equal(300n);

      // Its parameter step, which on the testnet leaves each call to the Hub transaction.
      const run = {
        parametersConfig: parameters,
        hre: { network: { name: 'base_sepolia_v10', config: { environment: 'testnet' } } },
        setParametersEncodedData: [] as { contractName: string; encodedData: string[] }[],
      };
      const log = console.log;
      console.log = () => undefined;
      try {
        await Helpers.prototype.updateContractParameters.call(
          run as unknown as Helpers,
          'ParametersStorage',
          fresh as unknown as Contract,
        );
      } finally {
        console.log = log;
      }
      const calls = run.setParametersEncodedData.flatMap((f) => f.encodedData);
      expect(calls.map((data) => fresh.interface.parseTransaction({ data })?.name)).to.include.members([
        'setContextGraphRegistrationDeposit',
        'setProtocolTreasuryFee',
      ]);

      // Step 998's Hub transaction registers it and forwards the calls, as the Hub, which both setters accept.
      await Hub.setAndReinitializeContracts(
        [{ name: 'ParametersStorage', addr: await fresh.getAddress() }],
        [],
        [],
        run.setParametersEncodedData,
      );
      expect(await fresh.contextGraphRegistrationDeposit()).to.equal(100n * 10n ** 18n);
      expect(await fresh.protocolTreasuryFee()).to.equal(0n);
      for (const [getter, value] of Object.entries(config)) {
        const read = await (fresh as unknown as Record<string, () => Promise<bigint>>)[getter]();
        expect(read.toString(), getter).to.equal(value);
      }
    });
  });
});
