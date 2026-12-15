// ServiceSubscriptions, the logic of Conviction Account service spending
// (OT-RFC-27): the parts that need no account.
//
// Covers:
//   - metadata and the EIP-712 constants;
//   - the domain separator and the BuyerGrant digest against ethers'
//     own EIP-712 encoder, the one wallets and external signers use, field by
//     field and at the type bounds;
//   - the subscription id, one per buyer and epoch;
//   - initialize: onlyHub, the six dependencies it wires (the vault since
//     1.5.0), and re-wiring after the Hub re-registers one.
//
// Opt-in, consent, limits and funding run against the real account stack in
// v10-conviction-service-grants.test.ts and
// v10-conviction-service-funding.test.ts.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ethers } from 'ethers';
import hre from 'hardhat';

import { Chronos, ServiceSubscriptionsStorage, Hub, ServiceSubscriptions } from '../../typechain';
import {
  DAY,
  BUYER_GRANT_TYPES,
  TRAC,
  Terms,
  domainOf,
  registerServiceContracts,
  signTerms,
} from '../helpers/conviction-service';

const MAX_UINT96 = (1n << 96n) - 1n;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT40 = (1n << 40n) - 1n;

type Fixture = {
  accounts: SignerWithAddress[];
  Hub: Hub;
  SSS: ServiceSubscriptionsStorage;
  SS: ServiceSubscriptions;
};

async function deployFixture(): Promise<Fixture> {
  // ServiceSubscriptions 1.5.0 wires the vault, which pays the treasury fee, at initialize().
  await hre.deployments.fixture([
    'Hub',
    'ParametersStorage',
    'Chronos',
    'PublishingConvictionStorage',
    'ConvictionStakingStorage',
  ]);
  const accounts = await hre.ethers.getSigners();
  const Hub = await hre.ethers.getContract<Hub>('Hub');
  // No staking stack here, which an activation needs, and nothing is funded.
  const { SSS, SS } = await registerServiceContracts(Hub, { activate: false });
  return { accounts, Hub, SSS, SS };
}

const termsOf = (overrides: Partial<Terms> = {}): Terms => ({
  accountId: 7n,
  buyer: ethers.getAddress('0x00000000000000000000000000000000000000a1'),
  maxCostPerEpoch: 25n * TRAC,
  expiresAt: 4_000_000_000n,
  nonce: 3n,
  ...overrides,
});

describe('@unit ServiceSubscriptions', () => {
  let accounts: SignerWithAddress[];
  let HubContract: Hub;
  let SSS: ServiceSubscriptionsStorage;
  let SS: ServiceSubscriptions;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    ({ accounts, Hub: HubContract, SSS, SS } = await loadFixture(deployFixture));
  });

  describe('metadata and EIP-712 constants', () => {
    it('is named ServiceSubscriptions, version 1.5.0, with a 10,000 bps denominator', async () => {
      expect(await SS.name()).to.equal('ServiceSubscriptions');
      expect(await SS.version()).to.equal('1.5.0');
      expect(await SS.BPS_DENOMINATOR()).to.equal(10_000n);
      expect(await SS.hub()).to.equal(await HubContract.getAddress());
    });

    it('the BuyerGrant type hash is the hash of the type ethers encodes', async () => {
      const encoder = ethers.TypedDataEncoder.from(BUYER_GRANT_TYPES);
      const typeString = encoder.encodeType('BuyerGrant');
      expect(typeString).to.equal(
        'BuyerGrant(uint256 accountId,address buyer,uint96 maxCostPerEpoch,uint40 expiresAt,uint64 nonce)',
      );
      expect(await SS.BUYER_GRANT_TYPEHASH()).to.equal(ethers.id(typeString));
    });

    it('the Hub marks it active when it registers it', async () => {
      expect(await SS.status()).to.equal(true);
    });
  });

  describe('EIP-712 domain and digest', () => {
    it('domainSeparator is the domain DKGServiceSubscriptions, version 1, this chain and this contract', async () => {
      const domain = await domainOf(SS);
      expect(await SS.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(domain));
    });

    it('another deployment has its own domain, so a digest is bound to its verifying contract', async () => {
      const other = (await (
        await hre.ethers.getContractFactory('ServiceSubscriptions')
      ).deploy(await HubContract.getAddress())) as unknown as ServiceSubscriptions;
      await other.waitForDeployment();
      expect(await other.domainSeparator()).to.not.equal(await SS.domainSeparator());
      expect(await other.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(await domainOf(other)));
      expect(await other.hashGrant(termsOf())).to.not.equal(await SS.hashGrant(termsOf()));
    });

    it('hashGrant is the digest ethers signs, including at the type bounds', async () => {
      const domain = await domainOf(SS);
      for (const terms of [
        termsOf(),
        termsOf({ maxCostPerEpoch: 1n, nonce: 0n }),
        termsOf({
          accountId: ethers.MaxUint256,
          buyer: ethers.getAddress('0xffffffffffffffffffffffffffffffffffffffff'),
          maxCostPerEpoch: MAX_UINT96,
          expiresAt: MAX_UINT40,
          nonce: MAX_UINT64,
        }),
      ]) {
        expect(await SS.hashGrant(terms)).to.equal(
          ethers.TypedDataEncoder.hash(domain, BUYER_GRANT_TYPES, terms),
        );
      }
    });

    it('every field of the terms is part of the digest', async () => {
      const base = termsOf();
      const digest = await SS.hashGrant(base);
      const changed: Array<Partial<Terms>> = [
        { accountId: base.accountId + 1n },
        { buyer: ethers.getAddress('0x00000000000000000000000000000000000000a2') },
        { maxCostPerEpoch: base.maxCostPerEpoch + 1n },
        { expiresAt: base.expiresAt + 1n },
        { nonce: base.nonce + 1n },
      ];
      expect(changed.length).to.equal(BUYER_GRANT_TYPES.BuyerGrant.length);
      const seen = new Set<string>([digest]);
      for (const c of changed) {
        const d = await SS.hashGrant(termsOf(c));
        expect(seen.has(d), JSON.stringify(c, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).to.equal(false);
        seen.add(d);
      }
    });

    it('a typed-data signature over the terms recovers from hashGrant', async () => {
      const signer = accounts[9];
      const terms = termsOf({ buyer: signer.address });
      const signature = await signTerms(signer, SS, terms);
      expect(ethers.recoverAddress(await SS.hashGrant(terms), signature)).to.equal(signer.address);
    });
  });

  describe('subscription id', () => {
    it('subscriptionIdOf is keccak256(abi.encode(buyer, epoch)), so it is unique per buyer and epoch', async () => {
      const coder = ethers.AbiCoder.defaultAbiCoder();
      for (const buyer of [accounts[1].address, accounts[2].address]) {
        for (const epoch of [1n, 2n, (1n << 40n) - 1n]) {
          expect(await SS.subscriptionIdOf(buyer, epoch)).to.equal(
            ethers.keccak256(coder.encode(['address', 'uint256'], [buyer, epoch])),
          );
        }
      }
      expect(await SS.subscriptionIdOf(accounts[1].address, 5n)).to.not.equal(
        await SS.subscriptionIdOf(accounts[2].address, 5n),
      );
      expect(await SS.subscriptionIdOf(accounts[1].address, 5n)).to.not.equal(
        await SS.subscriptionIdOf(accounts[1].address, 6n),
      );
    });
  });

  describe('initialize', () => {
    it('wires PublishingConvictionStorage, ServiceSubscriptionsStorage, Chronos, ParametersStorage, QueryInferenceStorage and, since 1.5.0, ConvictionStakingStorage from the Hub', async () => {
      expect(await SS.publishingConvictionStorage()).to.equal(
        await HubContract.getContractAddress('PublishingConvictionStorage'),
      );
      expect(await SS.serviceSubscriptionsStorage()).to.equal(await SSS.getAddress());
      expect(await SS.chronos()).to.equal(await HubContract.getContractAddress('Chronos'));
      expect(await SS.parametersStorage()).to.equal(await HubContract.getContractAddress('ParametersStorage'));
      expect(await SS.queryInferenceStorage()).to.equal(await HubContract.getContractAddress('QueryInferenceStorage'));
      expect(await SS.convictionStakingStorage()).to.equal(
        await HubContract.getContractAddress('ConvictionStakingStorage'),
      );
    });

    it('is onlyHub: a stranger and a Hub-registered contract are refused', async () => {
      const stranger = accounts[3];
      await HubContract.setContractAddress('SomeHubContract', accounts[4].address);
      for (const caller of [stranger, accounts[4]]) {
        await expect(SS.connect(caller).initialize())
          .to.be.revertedWithCustomError(SS, 'UnauthorizedAccess')
          .withArgs('Only Hub');
      }
    });

    it('re-wires a dependency the Hub re-registers', async () => {
      const ChronosFactory = await hre.ethers.getContractFactory('Chronos');
      const next = (await ChronosFactory.deploy(1_700_000_000n, DAY)) as unknown as Chronos;
      await next.waitForDeployment();
      await HubContract.setContractAddress('Chronos', await next.getAddress());
      expect(await SS.chronos()).to.not.equal(await next.getAddress());
      await HubContract.forwardCall(await SS.getAddress(), SS.interface.encodeFunctionData('initialize'));
      expect(await SS.chronos()).to.equal(await next.getAddress());
    });

    it('reverts ContractDoesNotExist while a dependency is not registered', async () => {
      const fresh = (await (
        await hre.ethers.getContractFactory('ServiceSubscriptions')
      ).deploy(await HubContract.getAddress())) as unknown as ServiceSubscriptions;
      await fresh.waitForDeployment();
      await HubContract.removeContractByName('ConvictionStakingStorage');
      await expect(fresh.initialize())
        .to.be.revertedWithCustomError(HubContract, 'ContractDoesNotExist')
        .withArgs('ConvictionStakingStorage');
      await HubContract.removeContractByName('QueryInferenceStorage');
      await expect(fresh.initialize())
        .to.be.revertedWithCustomError(HubContract, 'ContractDoesNotExist')
        .withArgs('QueryInferenceStorage');
      await HubContract.removeContractByName('ServiceSubscriptionsStorage');
      await expect(fresh.initialize())
        .to.be.revertedWithCustomError(HubContract, 'ContractDoesNotExist')
        .withArgs('ServiceSubscriptionsStorage');
    });
  });

  it('accepts no ETH', async () => {
    await expect(accounts[1].sendTransaction({ to: await SS.getAddress(), value: 1n })).to.be.reverted;
  });
});
