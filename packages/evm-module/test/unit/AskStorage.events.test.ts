import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { Interface } from 'ethers';
import hre from 'hardhat';

import askStorageAbi from '../../abi/AskStorage.json';

const mutations = [
  ['setWeightedActiveAskSum', 'weightedActiveAskSum', 'WeightedActiveAskSumUpdated', 450n, 450n],
  ['increaseWeightedActiveAskSum', 'weightedActiveAskSum', 'WeightedActiveAskSumUpdated', 450n, 1_450n],
  ['decreaseWeightedActiveAskSum', 'weightedActiveAskSum', 'WeightedActiveAskSumUpdated', 450n, 550n],
  ['setPrevWeightedActiveAskSum', 'prevWeightedActiveAskSum', 'PrevWeightedActiveAskSumUpdated', 450n, 450n],
  ['setTotalActiveStake', 'totalActiveStake', 'TotalActiveStakeUpdated', 40n, 40n],
  ['increaseTotalActiveStake', 'totalActiveStake', 'TotalActiveStakeUpdated', 40n, 140n],
  ['decreaseTotalActiveStake', 'totalActiveStake', 'TotalActiveStakeUpdated', 40n, 60n],
  ['setPrevTotalActiveStake', 'prevTotalActiveStake', 'PrevTotalActiveStakeUpdated', 40n, 40n],
] as const;

async function deployStorage() {
  const [, outsider] = await hre.ethers.getSigners();
  const hub = await hre.ethers.deployContract('Hub');
  const storage = await hre.ethers.deployContract('AskStorage', [await hub.getAddress()]);
  await storage.waitForDeployment();
  return { storage, outsider };
}

async function seededStorage() {
  const fixture = await deployStorage();
  await fixture.storage.setWeightedActiveAskSum(1_000n);
  await fixture.storage.setTotalActiveStake(100n);
  return fixture;
}

describe('@unit AskStorage pricing events', () => {
  for (const [method, getter, event, amount, expected] of mutations) {
    it(`${method} emits the resulting absolute value`, async () => {
      const { storage } = await loadFixture(seededStorage);
      await expect(storage.getFunction(method)(amount))
        .to.emit(storage, event).withArgs(expected);
      expect(await storage.getFunction(getter)()).to.equal(expected);
    });

    it(`${method} rejects callers outside the Hub`, async () => {
      const { storage, outsider } = await loadFixture(seededStorage);
      const before = await storage.getFunction(getter)();
      await expect(storage.connect(outsider).getFunction(method)(amount))
        .to.be.revertedWithCustomError(storage, 'UnauthorizedAccess')
        .withArgs('Only Contracts in Hub');
      expect(await storage.getFunction(getter)()).to.equal(before);
    });
  }

  it('reconstructs both pricing views from committed-ABI events, including zero stake and large integers', async () => {
    const { storage } = await loadFixture(deployStorage);
    const abi = new Interface(askStorageAbi);
    const indexed = {
      WeightedActiveAskSumUpdated: 0n,
      PrevWeightedActiveAskSumUpdated: 0n,
      TotalActiveStakeUpdated: 0n,
      PrevTotalActiveStakeUpdated: 0n,
    };
    const largeStake = 2n ** 80n;
    const updates: readonly (readonly [string, bigint])[] = [
      ['setWeightedActiveAskSum', largeStake * 37n + 11n],
      ['setTotalActiveStake', largeStake],
      ['increaseWeightedActiveAskSum', largeStake],
      ['decreaseWeightedActiveAskSum', 11n],
      ['increaseTotalActiveStake', largeStake],
      ['decreaseTotalActiveStake', largeStake],
      ['setPrevWeightedActiveAskSum', largeStake * 29n],
      ['setPrevTotalActiveStake', largeStake],
      ['setTotalActiveStake', 0n],
      ['setPrevTotalActiveStake', 0n],
      ['setWeightedActiveAskSum', 0n],
      ['setPrevWeightedActiveAskSum', 0n],
    ];
    for (const [method, value] of updates) {
      const receipt = await (await storage.getFunction(method)(value)).wait();
      expect(receipt.logs).to.have.length(1);
      const event = abi.parseLog(receipt.logs[0]);
      expect(event).not.to.equal(null);
      expect(event!.name).to.be.oneOf(Object.keys(indexed));
      indexed[event!.name as keyof typeof indexed] = event!.args[0];
      const current = indexed.TotalActiveStakeUpdated === 0n ? 0n
        : indexed.WeightedActiveAskSumUpdated / indexed.TotalActiveStakeUpdated;
      const previous = indexed.PrevTotalActiveStakeUpdated === 0n ? 0n
        : indexed.PrevWeightedActiveAskSumUpdated / indexed.PrevTotalActiveStakeUpdated;
      expect(await storage.getStakeWeightedAverageAsk()).to.equal(current);
      expect(await storage.getPricePerKbEpoch()).to.equal(current);
      expect(await storage.getPrevStakeWeightedAverageAsk()).to.equal(previous);
      expect(await storage.getPrevPricePerKbEpoch()).to.equal(previous);
    }
  });

  for (const [setter, increase, decrease, getter, max] of [
    ['setWeightedActiveAskSum', 'increaseWeightedActiveAskSum', 'decreaseWeightedActiveAskSum', 'weightedActiveAskSum', 2n ** 256n - 1n],
    ['setTotalActiveStake', 'increaseTotalActiveStake', 'decreaseTotalActiveStake', 'totalActiveStake', 2n ** 96n - 1n],
  ] as const) {
    it(`${getter} preserves checked arithmetic without emitting an update on failure`, async () => {
      const { storage } = await loadFixture(deployStorage);
      let block = await hre.ethers.provider.getBlockNumber();
      await expect(storage.getFunction(decrease)(1n)).to.be.revertedWithPanic(0x11);
      expect(await storage.getFunction(getter)()).to.equal(0n);
      expect(await hre.ethers.provider.getLogs({ address: await storage.getAddress(), fromBlock: block + 1 })).to.have.length(0);
      await storage.getFunction(setter)(max);
      block = await hre.ethers.provider.getBlockNumber();
      await expect(storage.getFunction(increase)(1n)).to.be.revertedWithPanic(0x11);
      expect(await storage.getFunction(getter)()).to.equal(max);
      expect(await hre.ethers.provider.getLogs({ address: await storage.getAddress(), fromBlock: block + 1 })).to.have.length(0);
    });
  }
});
