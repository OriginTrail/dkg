// SPDX-License-Identifier: Apache-2.0
/**
 * A node's operator fee for an epoch (`getOperatorFee`), as a claim takes it
 * from the node's reward: the fee in force at the epoch's last second, and the
 * `ParametersStorage.maxOperatorFee` the claim divides it by; once a claim took
 * it, the split it made, as the chain keeps it. On the shared Hardhat node
 * against the same reads made directly, and on the mock; and which reward a
 * claim split, told from what it left.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Contract, Wallet, ethers } from 'ethers';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { claimedSplit } from '../src/evm-adapter-marketplace-operator-fee.js';
import { MockChainAdapter } from '../src/mock-adapter.js';
import { HARDHAT_KEYS, createEVMAdapter, createProvider, getSharedContext, revertSnapshot, takeSnapshot } from './evm-test-context.js';

/** A contract the Hub names, with the ABI `abi`, read only or as the wallet of `key`. */
async function contract(name: string, key?: string, abi = name): Promise<Contract> {
  const provider = createProvider();
  const hub = new Contract(getSharedContext().hubAddress, loadAbi('Hub'), provider);
  return new Contract(await hub.getContractAddress(name), loadAbi(abi), key ? new Wallet(key, provider) : provider);
}

describe("a node's operator fee for an epoch, on Hardhat", () => {
  let snapshot: string;
  beforeEach(async () => { snapshot = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(snapshot); });

  it("is the fee in force at the epoch's last second, and the largest fee", async () => {
    // A node whose profile starts at a 25% fee.
    const profile = await contract('Profile', HARDHAT_KEYS.EXTRA2);
    const admin = new Wallet(HARDHAT_KEYS.EXTRA3);
    await (await profile.createProfile(admin.address, [], 'operator-fee-node', ethers.hexlify(ethers.randomBytes(32)), 2_500)).wait();
    const node = createEVMAdapter(HARDHAT_KEYS.EXTRA2);
    const id = await node.getIdentityId();
    expect(id).toBeGreaterThan(0n);
    const { epoch } = await node.getEpochTimes();
    expect(await node.getOperatorFee(id, epoch)).toEqual({ fee: 2_500n, max: 10_000n });

    // The same as reading the chain directly.
    const chronos = await contract('Chronos');
    const lastSecond = (await chronos.timestampForEpoch(epoch + 1)) - 1n;
    expect(await (await contract('ProfileStorage')).getOperatorFeePercentageByTimestampReverse(id, lastSecond)).toBe(2_500n);
    expect(await (await contract('ParametersStorage')).maxOperatorFee()).toBe(10_000n);

    // A node whose profile set no fee, and an identity with no profile, have none.
    expect(await node.getOperatorFee(BigInt(getSharedContext().coreProfileId), epoch)).toEqual({ fee: 0n, max: 10_000n });
    expect(await node.getOperatorFee(9_999n, epoch)).toEqual({ fee: 0n, max: 10_000n });
  });

  it("keeps a change that starts at the next epoch's first second out of the epoch", async () => {
    const profile = await contract('Profile', HARDHAT_KEYS.EXTRA2);
    await (await profile.createProfile(new Wallet(HARDHAT_KEYS.EXTRA3).address, [], 'operator-fee-node', ethers.hexlify(ethers.randomBytes(32)), 2_500)).wait();
    const node = createEVMAdapter(HARDHAT_KEYS.EXTRA2);
    const [id, { epoch }] = await Promise.all([node.getIdentityId(), node.getEpochTimes()]);
    // A change to 30% from the next epoch's first second, as `Profile.updateOperatorFee` schedules one, written as the
    // Hub owner. While it is the last change, the chain's lookup still answers 25% at that second.
    const chronos = await contract('Chronos');
    const [next, after]: bigint[] = await Promise.all([chronos.timestampForEpoch(epoch + 1), chronos.timestampForEpoch(epoch + 2)]);
    const profiles = await contract('ProfileStorage', HARDHAT_KEYS.DEPLOYER);
    await (await profiles.addOperatorFee(id, 3_000, next)).wait();
    expect(await profiles.getOperatorFeePercentageByTimestampReverse(id, next)).toBe(2_500n);
    // Once a later change to 35% follows, it answers 30% there, and 25% only up to the epoch's last second.
    await (await profiles.addOperatorFee(id, 3_500, after)).wait();
    expect(await profiles.getOperatorFeePercentageByTimestampReverse(id, next - 1n)).toBe(2_500n);
    expect(await profiles.getOperatorFeePercentageByTimestampReverse(id, next)).toBe(3_000n);

    // Each epoch takes the fee in force at its own last second.
    expect(await node.getOperatorFee(id, epoch)).toEqual({ fee: 2_500n, max: 10_000n });
    expect(await node.getOperatorFee(id, epoch + 1)).toEqual({ fee: 3_000n, max: 10_000n });
    expect(await node.getOperatorFee(id, epoch + 2)).toEqual({ fee: 3_500n, max: 10_000n });
  });

  it('reads the largest fee the chain allows as it stands, zero included', async () => {
    const profile = await contract('Profile', HARDHAT_KEYS.EXTRA2);
    await (await profile.createProfile(new Wallet(HARDHAT_KEYS.EXTRA3).address, [], 'operator-fee-node', ethers.hexlify(ethers.randomBytes(32)), 2_500)).wait();
    const node = createEVMAdapter(HARDHAT_KEYS.EXTRA2);
    const [id, { epoch }] = await Promise.all([node.getIdentityId(), node.getEpochTimes()]);
    const parameters = await contract('ParametersStorage', HARDHAT_KEYS.DEPLOYER);

    // A largest fee that is no round number of basis points: a claim takes 2,500 / 3,000 of the reward.
    await (await parameters.setMaxOperatorFee(3_000)).wait();
    expect(await node.getOperatorFee(id, epoch)).toEqual({ fee: 2_500n, max: 3_000n });
    await (await parameters.setMaxOperatorFee(0)).wait();
    expect(await node.getOperatorFee(id, epoch)).toEqual({ fee: 2_500n, max: 0n });
  });

  it("gives, once a claim took the fee, the split it made of the node's whole reward, as the chain keeps it", async () => {
    const profile = await contract('Profile', HARDHAT_KEYS.EXTRA2);
    await (await profile.createProfile(new Wallet(HARDHAT_KEYS.EXTRA3).address, [], 'operator-fee-node', ethers.hexlify(ethers.randomBytes(32)), 2_500)).wait();
    const node = createEVMAdapter(HARDHAT_KEYS.EXTRA2);
    const [id, { epoch }] = await Promise.all([node.getIdentityId(), node.getEpochTimes()]);
    // A score for the node in the epoch and publishing tokens in its pool, written as the Hub owner, standing in for the
    // contracts that write them.
    const samples = await contract('RandomSamplingStorage', HARDHAT_KEYS.DEPLOYER);
    await (await samples.addToNodeEpochScore(epoch, id, 10n ** 18n)).wait();
    await (await samples.addToAllNodesEpochScore(epoch, 4n * 10n ** 18n)).wait();
    const epochs = await contract('EpochStorageV8', HARDHAT_KEYS.DEPLOYER, 'EpochStorage');
    await (await epochs.addTokensToEpochRange(1, epoch, epoch, 1_000n * 10n ** 18n)).wait();

    // Not claimed: no split. The node's whole reward, from the chain's own reads, is what its estimate splits.
    expect((await node.getOperatorFee(id, epoch)).claimed).toBeUndefined();
    const [pool, score, all, gross]: bigint[] = await Promise.all([
      epochs.getEpochPool(1, epoch),
      samples.getNodeEpochScore(epoch, id),
      samples.getAllNodesEpochScore(epoch),
      contract('QueryInferenceSettlement').then((qs) => qs.queryInferenceGross(epoch, id)),
    ]);
    const nodeReward = (pool * score) / all + gross;
    expect(pool).toBeGreaterThan(0n);
    const kpi = await contract('StakingKPI');
    expect(await kpi.getNetNodeRewards(id, epoch)).toBe(nodeReward - (nodeReward * 2_500n) / 10_000n);

    // The first claim, made while the largest fee was 5,000, took half and kept the rest for the delegators.
    const net = nodeReward - (nodeReward * 2_500n) / 5_000n;
    const stakes = await contract('ConvictionStakingStorage', HARDHAT_KEYS.DEPLOYER);
    await (await stakes.setIsOperatorFeeClaimedForEpoch(id, epoch, true)).wait();
    await (await stakes.setNetNodeEpochRewards(id, epoch, net)).wait();
    expect(await node.getOperatorFee(id, epoch)).toEqual({ fee: 2_500n, max: 10_000n, claimed: { nodeReward, net } });
    // The chain's own view of the split follows the claim now, not the largest fee.
    expect(await kpi.getNetNodeRewards(id, epoch)).toBe(net);
  });
});

describe('the reward a claim split, told from what it left', () => {
  /** What a claim leaves of `reward` for the delegators at `fee` over `max`, the fee floored (`StakingV10._nodeEpochReward`). */
  const left = (reward: bigint, fee: bigint, max: bigint) => reward - (reward * fee) / max;

  it("is the whole reward, or publishing's share alone when the claim left what that leaves and not what the whole does", () => {
    // Publishing's share 1,000, the query/inference gross 500, at 2,500 over 10,000.
    expect(claimedSplit(1_000n, 500n, 2_500n, 10_000n, left(1_500n, 2_500n, 10_000n))).toEqual({ nodeReward: 1_500n, net: 1_125n });
    // Made while the settlement was out of the Hub: publishing's share alone was split, and none of the gross paid.
    expect(claimedSplit(1_000n, 500n, 2_500n, 10_000n, 750n)).toEqual({ nodeReward: 1_000n, net: 750n, withoutQueryInference: true });
    // As a claim floors the fee: 1,001 at 1 over 3 leaves 668, and 1,501 leaves 1,001.
    expect(claimedSplit(1_001n, 500n, 1n, 3n, 668n)).toEqual({ nodeReward: 1_001n, net: 668n, withoutQueryInference: true });
    expect(claimedSplit(1_001n, 500n, 1n, 3n, 1_001n)).toEqual({ nodeReward: 1_501n, net: 1_001n });
    // No publishing share: a claim then split nothing, and left nothing.
    expect(claimedSplit(0n, 500n, 2_500n, 10_000n, 0n)).toEqual({ nodeReward: 0n, net: 0n, withoutQueryInference: true });
  });

  it('reads as the whole reward where it cannot tell: no gross, the same net either way, the fee at the largest fee, or a largest fee changed since or 0 now', () => {
    // No gross: the two are one.
    expect(claimedSplit(1_000n, 0n, 2_500n, 10_000n, 750n)).toEqual({ nodeReward: 1_000n, net: 750n });
    // 3 and 4 at a half both leave 2, as the fee floors.
    expect(claimedSplit(3n, 1n, 5_000n, 10_000n, 2n)).toEqual({ nodeReward: 4n, net: 2n });
    // A fee at the largest fee leaves nothing of either.
    expect(claimedSplit(1_000n, 500n, 10_000n, 10_000n, 0n)).toEqual({ nodeReward: 1_500n, net: 0n });
    // Publishing's share alone, split at 2,500 over 5,000, read under 10,000 now: neither matches.
    expect(claimedSplit(1_000n, 500n, 2_500n, 10_000n, left(1_000n, 2_500n, 5_000n))).toEqual({ nodeReward: 1_500n, net: 500n });
    // A largest fee of 0 now divides nothing.
    expect(claimedSplit(1_000n, 500n, 2_500n, 0n, 750n)).toEqual({ nodeReward: 1_500n, net: 750n });
  });
});

describe("a node's operator fee on the mock", () => {
  it('is 10% for every node and epoch', async () => {
    const mock = new MockChainAdapter('mock:31337', new Wallet(`0x${'22'.repeat(32)}`).address);
    expect(await mock.getOperatorFee(1n, 1)).toEqual({ fee: 1_000n, max: 10_000n });
    expect(await mock.getOperatorFee(9_999n, 400)).toEqual({ fee: 1_000n, max: 10_000n });
  });
});
