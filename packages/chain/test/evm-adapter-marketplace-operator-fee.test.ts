// SPDX-License-Identifier: Apache-2.0
/**
 * A node's operator fee for an epoch (`getOperatorFee`), as a claim takes it
 * from the node's reward: the fee in force at the epoch's last second, and the
 * `ParametersStorage.maxOperatorFee` the claim divides it by. On the shared
 * Hardhat node against the same reads made directly, and on the mock.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Contract, Wallet, ethers } from 'ethers';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { MockChainAdapter } from '../src/mock-adapter.js';
import { HARDHAT_KEYS, createEVMAdapter, createProvider, getSharedContext, revertSnapshot, takeSnapshot } from './evm-test-context.js';

/** A contract the Hub names, read only or as the wallet of `key`. */
async function contract(name: string, key?: string): Promise<Contract> {
  const provider = createProvider();
  const hub = new Contract(getSharedContext().hubAddress, loadAbi('Hub'), provider);
  return new Contract(await hub.getContractAddress(name), loadAbi(name), key ? new Wallet(key, provider) : provider);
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
});

describe("a node's operator fee on the mock", () => {
  it('is 10% for every node and epoch', async () => {
    const mock = new MockChainAdapter('mock:31337', new Wallet(`0x${'22'.repeat(32)}`).address);
    expect(await mock.getOperatorFee(1n, 1)).toEqual({ fee: 1_000n, max: 10_000n });
    expect(await mock.getOperatorFee(9_999n, 400)).toEqual({ fee: 1_000n, max: 10_000n });
  });
});
