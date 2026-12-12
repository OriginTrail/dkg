import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import hre from 'hardhat';

import { ContextGraphPublisherStorage, Hub } from '../../typechain';

/**
 * OT-RFC-76: direct unit tests for ContextGraphPublisherStorage, the per-graph
 * publisher lists. Writes are accepted only from the address the Hub names
 * "ContextGraphs"; here a test signer stands in for the facade.
 */
describe('@unit ContextGraphPublisherStorage', () => {
  let accounts: SignerWithAddress[];
  let HubContract: Hub;
  let Lists: ContextGraphPublisherStorage;
  let facade: SignerWithAddress;

  async function deployFixture() {
    await hre.deployments.fixture(['ContextGraphPublisherStorage']);
    const signers = await hre.ethers.getSigners();
    const HubContract = await hre.ethers.getContract<Hub>('Hub');
    const Lists = await hre.ethers.getContract<ContextGraphPublisherStorage>('ContextGraphPublisherStorage');
    // accounts[19] plays the live ContextGraphs facade.
    await HubContract.setContractAddress('ContextGraphs', signers[19].address);
    return { signers, HubContract, Lists };
  }

  beforeEach(async () => {
    const f = await loadFixture(deployFixture);
    accounts = f.signers;
    HubContract = f.HubContract;
    Lists = f.Lists;
    facade = accounts[19];
  });

  const CG = 7n;

  it('reports its name, version and cap', async () => {
    expect(await Lists.name()).to.equal('ContextGraphPublisherStorage');
    expect(await Lists.version()).to.equal('1.0.0');
    expect(await Lists.MAX_PUBLISHERS()).to.equal(64n);
    expect(await Lists.existingGraphFillClosed()).to.equal(false);
  });

  it('adds a publisher once and reports it', async () => {
    const a = accounts[1].address;
    await expect(Lists.connect(facade).addPublisher(CG, a))
      .to.emit(Lists, 'ContextGraphPublisherAdded')
      .withArgs(CG, a);
    expect(await Lists.isPublisher(CG, a)).to.equal(true);
    expect(await Lists.isPublisher(CG + 1n, a)).to.equal(false);
    expect(await Lists.getPublishers(CG)).to.deep.equal([a]);
    expect(await Lists.publisherCount(CG)).to.equal(1n);

    // A second add is a no-op: it returns false and emits nothing.
    expect(await Lists.connect(facade).addPublisher.staticCall(CG, a)).to.equal(false);
    await expect(Lists.connect(facade).addPublisher(CG, a)).not.to.emit(Lists, 'ContextGraphPublisherAdded');
    expect(await Lists.publisherCount(CG)).to.equal(1n);
  });

  it('rejects the zero address', async () => {
    await expect(Lists.connect(facade).addPublisher(CG, hre.ethers.ZeroAddress))
      .to.be.revertedWithCustomError(Lists, 'ZeroPublisher')
      .withArgs(CG);
  });

  it('removes from the middle by moving the last entry into the gap', async () => {
    const [a, b, c] = [accounts[1].address, accounts[2].address, accounts[3].address];
    for (const x of [a, b, c]) await Lists.connect(facade).addPublisher(CG, x);

    await expect(Lists.connect(facade).removePublisher(CG, a))
      .to.emit(Lists, 'ContextGraphPublisherRemoved')
      .withArgs(CG, a);
    expect(await Lists.getPublishers(CG)).to.deep.equal([c, b]);
    expect(await Lists.isPublisher(CG, a)).to.equal(false);

    // The moved entry keeps a correct position: removing it works.
    await Lists.connect(facade).removePublisher(CG, c);
    expect(await Lists.getPublishers(CG)).to.deep.equal([b]);
    await Lists.connect(facade).removePublisher(CG, b);
    expect(await Lists.getPublishers(CG)).to.deep.equal([]);
    expect(await Lists.publisherCount(CG)).to.equal(0n);

    // A removed key can be added again.
    await Lists.connect(facade).addPublisher(CG, a);
    expect(await Lists.getPublishers(CG)).to.deep.equal([a]);
  });

  it('removing a key that is not listed is a no-op', async () => {
    expect(await Lists.connect(facade).removePublisher.staticCall(CG, accounts[1].address)).to.equal(false);
    await expect(Lists.connect(facade).removePublisher(CG, accounts[1].address)).not.to.emit(
      Lists,
      'ContextGraphPublisherRemoved',
    );
  });

  it('marks a graph as having a list from its first add, for good', async () => {
    const [a, b] = [accounts[1].address, accounts[2].address];
    expect(await Lists.hasList(CG)).to.equal(false);
    // Removing from a graph without a list neither writes nor marks it.
    await Lists.connect(facade).removePublisher(CG, a);
    expect(await Lists.hasList(CG)).to.equal(false);

    await Lists.connect(facade).addPublisher(CG, a);
    expect(await Lists.hasList(CG)).to.equal(true);
    expect(await Lists.hasList(CG + 1n)).to.equal(false);
    await Lists.connect(facade).addPublisher(CG, a);
    await Lists.connect(facade).addPublisher(CG, b);
    expect(await Lists.hasList(CG)).to.equal(true);

    // An emptied list is still a list: the graph is frozen, not reopened.
    await Lists.connect(facade).removePublisher(CG, a);
    await Lists.connect(facade).removePublisher(CG, b);
    expect(await Lists.publisherCount(CG)).to.equal(0n);
    expect(await Lists.hasList(CG)).to.equal(true);
  });

  it('caps a list at MAX_PUBLISHERS', async () => {
    const max = Number(await Lists.MAX_PUBLISHERS());
    for (let i = 1; i <= max; i++) {
      await Lists.connect(facade).addPublisher(CG, hre.ethers.getAddress('0x' + i.toString(16).padStart(40, '0')));
    }
    await expect(Lists.connect(facade).addPublisher(CG, accounts[1].address))
      .to.be.revertedWithCustomError(Lists, 'TooManyPublishers')
      .withArgs(CG, BigInt(max));
    // Re-adding a listed key at the cap is still a no-op, not a revert.
    const listed = hre.ethers.getAddress('0x' + (1).toString(16).padStart(40, '0'));
    expect(await Lists.connect(facade).addPublisher.staticCall(CG, listed)).to.equal(false);
    // Another graph has its own cap.
    await Lists.connect(facade).addPublisher(CG + 1n, accounts[1].address);
  });

  it('closes the existing-graph fill once', async () => {
    await expect(Lists.connect(facade).closeExistingGraphFill()).to.emit(Lists, 'ExistingGraphFillClosed');
    expect(await Lists.existingGraphFillClosed()).to.equal(true);
    await expect(Lists.connect(facade).closeExistingGraphFill()).to.be.revertedWithCustomError(
      Lists,
      'ExistingGraphFillAlreadyClosed',
    );
  });

  it('accepts writes only from the live ContextGraphs facade', async () => {
    const stranger = accounts[5];
    await expect(Lists.connect(stranger).addPublisher(CG, accounts[1].address))
      .to.be.revertedWithCustomError(Lists, 'OnlyContextGraphs')
      .withArgs(stranger.address);
    await expect(Lists.connect(stranger).removePublisher(CG, accounts[1].address))
      .to.be.revertedWithCustomError(Lists, 'OnlyContextGraphs')
      .withArgs(stranger.address);
    await expect(Lists.connect(stranger).closeExistingGraphFill())
      .to.be.revertedWithCustomError(Lists, 'OnlyContextGraphs')
      .withArgs(stranger.address);
    // The Hub owner is no facade either.
    await expect(Lists.connect(accounts[0]).addPublisher(CG, accounts[1].address)).to.be.revertedWithCustomError(
      Lists,
      'OnlyContextGraphs',
    );
  });

  it('a replaced facade loses write access in the same Hub update', async () => {
    await Lists.connect(facade).addPublisher(CG, accounts[1].address);
    const next = accounts[18];
    await HubContract.setContractAddress('ContextGraphs', next.address);

    await expect(Lists.connect(facade).addPublisher(CG, accounts[2].address))
      .to.be.revertedWithCustomError(Lists, 'OnlyContextGraphs')
      .withArgs(facade.address);
    // The list survives the swap and the new facade can change it.
    expect(await Lists.getPublishers(CG)).to.deep.equal([accounts[1].address]);
    await Lists.connect(next).addPublisher(CG, accounts[2].address);
    expect(await Lists.getPublishers(CG)).to.deep.equal([accounts[1].address, accounts[2].address]);
  });
});
