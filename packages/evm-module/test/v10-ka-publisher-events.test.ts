import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import hre from 'hardhat';
import { ethers } from 'ethers';
import type { DKGKnowledgeAssets, Hub } from '../typechain';
import { packReservedKaId } from './helpers/v10-ka-helpers';

async function fixture() {
  await hre.deployments.fixture(['Token', 'DKGKnowledgeAssets']);
  const [owner, author, publisher, nextPublisher, operator, outsider] = await hre.ethers.getSigners();
  const hub = await hre.ethers.getContract<Hub>('Hub');
  await hub.connect(owner).setContractAddress('TestStorageOperator', operator.address);
  const storage = await hre.ethers.getContract<DKGKnowledgeAssets>('DKGKnowledgeAssets');
  const writer = storage.connect(operator);
  const id = packReservedKaId(author.address, 7);
  const root = ethers.keccak256(ethers.toUtf8Bytes('initial'));
  const nextRoot = ethers.keccak256(ethers.toUtf8Bytes('updated'));
  const mint = () => writer.createKnowledgeAsset(publisher.address, author.address, id,
    'create', root, 1, 1000, 1, 2, 0, false, 1);
  return { storage, writer, author, publisher, nextPublisher, outsider, id, root, nextRoot, mint };
}

describe('@unit Knowledge Asset publisher events', () => {
  it('reports the supplied publisher on creation, independently of sender and author', async () => {
    const f = await loadFixture(fixture);
    await expect(f.mint()).to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, f.publisher.address);
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(f.publisher.address);
    expect(await f.storage.getLatestMerkleRootAuthor(f.id)).to.equal(f.author.address);
  });

  it('reports every update, including a new root from the same publisher', async () => {
    const f = await loadFixture(fixture);
    await f.mint();
    for (const publisher of [f.nextPublisher.address, f.nextPublisher.address]) {
      await expect(f.writer.updateKnowledgeAsset(publisher, f.author.address, f.id, 'update',
        f.nextRoot, 0, [], 1001, 0, 1))
        .to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, publisher);
      expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(publisher);
    }
  });

  it('keeps event-only state correct through administrative push, pop and empty history', async () => {
    const f = await loadFixture(fixture);
    await f.mint();
    await expect(f.writer.pushMerkleRoot(f.nextPublisher.address, f.id, f.nextRoot))
      .to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, f.nextPublisher.address);
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(f.nextPublisher.address);
    await expect(f.writer.popMerkleRoot(f.id))
      .to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, f.publisher.address);
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(f.publisher.address);
    await expect(f.writer.popMerkleRoot(f.id))
      .to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, ethers.ZeroAddress);
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(ethers.ZeroAddress);
  });

  it('reports the latest publisher of a replacement history, and clears it for an empty replacement', async () => {
    const f = await loadFixture(fixture);
    await f.mint();
    const history = [
      { publisher: f.publisher.address, merkleRoot: f.root, timestamp: 1 },
      { publisher: f.nextPublisher.address, merkleRoot: f.nextRoot, timestamp: 2 },
    ];
    await expect(f.writer.setMerkleRoots(f.id, history))
      .to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, f.nextPublisher.address);
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(f.nextPublisher.address);
    await expect(f.writer.setMerkleRoots(f.id, []))
      .to.emit(f.storage, 'KnowledgeAssetPublisherUpdated').withArgs(f.id, ethers.ZeroAddress);
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(ethers.ZeroAddress);
  });

  it('does not permit an outsider to change publisher state', async () => {
    const f = await loadFixture(fixture);
    await f.mint();
    await expect(f.storage.connect(f.outsider).pushMerkleRoot(f.nextPublisher.address, f.id, f.nextRoot)).to.be.reverted;
    expect(await f.storage.getLatestMerkleRootPublisher(f.id)).to.equal(f.publisher.address);
  });
});
