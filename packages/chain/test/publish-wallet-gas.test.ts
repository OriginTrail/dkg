// SPDX-License-Identifier: Apache-2.0
/**
 * V10 publishes against the real contracts on the shared Hardhat node, by a node with several wallets of
 * which one is nearly out of gas money. The unit test beside this one has the cases in detail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ethers, Wallet } from 'ethers';
import { AUTHOR_SCHEME_VERSION_V1, buildAuthorAttestationTypedData, computePublishACKDigest } from '@origintrail-official/dkg-core';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import type { V10PublishParams } from '../src/chain-adapter.js';
import {
  createEVMAdapter, createProvider, createTestContextGraph, getSharedContext, HARDHAT_KEYS, revertSnapshot, takeSnapshot,
} from './evm-test-context.js';
import { mintTokens } from './hardhat-harness.js';

const short = Wallet.createRandom();
const paying = Wallet.createRandom();
const author = Wallet.createRandom();
const EPOCHS = 2;

let snapshotId: string;
let core: EVMChainAdapter;
let node: EVMChainAdapter;
let contextGraphId: bigint;
let kaNumber = 0n;

const setBalance = (address: string, wei: bigint) =>
  createProvider().send('hardhat_setBalance', [address, ethers.toQuantity(wei)]);
const transactionsOf = (address: string) => createProvider().getTransactionCount(address);

async function publish(over: Partial<V10PublishParams> = {}) {
  const { coreProfileId } = getSharedContext();
  const byteSize = 256n;
  const tokenAmount = await node.getRequiredPublishTokenAmount(byteSize, EPOCHS);
  const kav10Address = await node.getKnowledgeAssetsLifecycleAddress();
  const chainId = await node.getEvmChainId();
  kaNumber += 1n;
  const merkleRoot = ethers.getBytes(ethers.id(`several-wallets-${kaNumber}`));
  const reservedKaId = (BigInt(author.address) << 96n) | kaNumber;
  const typed = buildAuthorAttestationTypedData({ chainId, kav10Address, merkleRoot, authorAddress: author.address, reservedKaId });
  const seal = ethers.Signature.from(await author.signTypedData(typed.domain, typed.types, typed.message));
  const ack = ethers.Signature.from(await new Wallet(HARDHAT_KEYS.CORE_OP).signMessage(computePublishACKDigest(
    chainId, kav10Address, contextGraphId, merkleRoot, 1n, byteSize, BigInt(EPOCHS), BigInt(tokenAmount), 1n,
    new Uint8Array(32), 0n, false,
  )));
  const recorded: string[] = [];
  const result = await node.createKnowledgeAssets({
    publishOperationId: ethers.hexlify(ethers.randomBytes(32)), contextGraphId, merkleRoot, knowledgeAssetsAmount: 1,
    byteSize, epochs: EPOCHS, tokenAmount, isImmutable: false, merkleLeafCount: 1, reservedKaId,
    publisherNodeIdentityId: BigInt(coreProfileId),
    author: {
      address: author.address,
      signature: { r: ethers.getBytes(seal.r), vs: ethers.getBytes(seal.yParityAndS) },
      schemeVersion: AUTHOR_SCHEME_VERSION_V1,
    },
    ackSignatures: [{ identityId: BigInt(coreProfileId), r: ethers.getBytes(ack.r), vs: ethers.getBytes(ack.yParityAndS) }],
    onBroadcast: ({ txHash }) => { recorded.push(txHash); },
    publisherAddress: short.address, publisherAddressIsSuggestion: true, ...over,
  });
  return { result, recorded };
}

describe('publishing from several wallets with one nearly out of gas money', () => {
  beforeAll(async () => {
    snapshotId = await takeSnapshot();
    const provider = createProvider();
    const { rpcUrl, hubAddress } = getSharedContext();
    core = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, core.getSignerAddress(), ethers.parseEther('500000'));
    contextGraphId = await createTestContextGraph(core, undefined, 0);
    for (const wallet of [short, paying]) {
      await setBalance(wallet.address, ethers.parseEther('10'));
      await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, wallet.address, ethers.parseEther('100000'));
    }
    node = new EVMChainAdapter({
      rpcUrl, hubAddress, chainId: 'evm:31337', privateKey: short.privateKey, additionalKeys: [paying.privateKey],
      allowNoAdminSigner: true, approvalPolicy: { mode: 'unlimited' },
    });
    // The short wallet gets its allowance while it still can pay.
    expect((await publish()).result.publisherAddress).toBe(short.address);
  }, 180_000);

  beforeEach(async () => { await setBalance(paying.address, ethers.parseEther('10')); });

  afterAll(async () => {
    node?.destroy();
    core?.destroy();
    if (snapshotId) await revertSnapshot(snapshotId);
  });

  /** Enough for an approval at any fee this chain asks, too little for a publish. */
  async function almostEmpty(): Promise<void> {
    const { maxFeePerGas } = await createProvider().getFeeData();
    await setBalance(short.address, 60_000n * maxFeePerGas!);
  }

  it('sends the publish once, from the wallet that can pay, with the confirmations it already has', async () => {
    await almostEmpty();
    const before = [await transactionsOf(short.address), await transactionsOf(paying.address)];
    const { result, recorded } = await publish();
    expect(result.publisherAddress).toBe(paying.address);
    expect(recorded).toEqual([result.txHash]);
    // One approval and one publish by the paying wallet, nothing by the other.
    expect([await transactionsOf(short.address), await transactionsOf(paying.address)]).toEqual([before[0], before[1]! + 2]);
    expect(ethers.getAddress(await node.getKnowledgeAssetOwner(result.batchId))).toBe(author.address);
  }, 120_000);

  it('stays with a wallet that is configured', async () => {
    await almostEmpty();
    const before = await transactionsOf(paying.address);
    await expect(publish({ publisherAddressIsSuggestion: undefined })).rejects.toThrow();
    expect(await transactionsOf(paying.address)).toBe(before);
  }, 120_000);

  it('says what the publish needs when no wallet can pay', async () => {
    await almostEmpty();
    await setBalance(paying.address, 1_000n);
    const before = [await transactionsOf(short.address), await transactionsOf(paying.address)];
    await expect(publish()).rejects.toMatchObject({ code: 'NO_FUNDED_PUBLISHER_WALLET', onlyGasMissing: true, message: expect.stringContaining('This one needs up to') });
    expect([await transactionsOf(short.address), await transactionsOf(paying.address)]).toEqual(before);
  }, 120_000);
});
