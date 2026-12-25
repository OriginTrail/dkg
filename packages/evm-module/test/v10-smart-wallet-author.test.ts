// A smart contract wallet as the author of a Knowledge Asset: the real
// KnowledgeAssetsLifecycle asks it (EIP-1271) because the author has code. The
// signature travels as (r, vs) and the wallet takes (r, s, v), so the cases sign
// with both values of the parity bit (v = 27 and v = 28).

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ethers } from 'ethers';
import hre from 'hardhat';

import { ContextGraphs, ContextGraphStorage, DKGKnowledgeAssets } from '../typechain';
import { KnowledgeAssetsLifecycle, MockERC1271Wallet } from '../typechain';
import { deployAccountStack } from './helpers/account-stack';
import { createProfile, createProfiles } from './helpers/profile-helpers';
import { getDefaultKACreator, getDefaultPublishingNode, getDefaultReceivingNodes } from './helpers/setup-helpers';
import {
  AuthorSig,
  DEFAULT_CHAIN_ID,
  buildAuthorAttestationPayload,
  buildPublishParams,
  buildUpdateAuthorAttestationPayload,
  buildUpdateParams,
  packReservedKaId,
  signAuthorAttestation,
  signUpdateAuthorAttestation,
} from './helpers/v10-ka-helpers';

const MIN_STAKE = ethers.parseEther('50000');
const TOKEN_AMOUNT = ethers.parseEther('1000');
const PARITIES = [{ v: 27, yParity: 0n }, { v: 28, yParity: 1n }];

type PublishArgs = Parameters<typeof buildPublishParams>[0];

async function deployFixture() {
  const stack = await deployAccountStack();
  return {
    ...stack,
    KAL: await hre.ethers.getContract<KnowledgeAssetsLifecycle>('KnowledgeAssetsLifecycle'),
    Assets: await hre.ethers.getContract<DKGKnowledgeAssets>('DKGKnowledgeAssets'),
    ContextGraphs: await hre.ethers.getContract<ContextGraphs>('ContextGraphs'),
    ContextGraphStorage: await hre.ethers.getContract<ContextGraphStorage>('ContextGraphStorage'),
  };
}

/**
 * A root whose signature has the wanted parity bit: the bit is not ours to
 * choose, so try roots until it comes out (signing is deterministic).
 */
async function rootSignedWithParity(
  yParity: bigint,
  label: string,
  sign: (root: string) => Promise<AuthorSig>,
): Promise<{ root: string; sig: AuthorSig }> {
  for (let i = 0; i < 64; i++) {
    const root = ethers.id(`${label}-${i}`);
    const sig = await sign(root);
    if (BigInt(sig.authorVS) >> 255n === yParity) return { root, sig };
  }
  throw new Error(`no signature with parity ${yParity} in 64 roots for ${label}`);
}

describe('@integration smart contract wallet as Knowledge Asset author (EIP-1271)', function () {
  this.timeout(600000);

  let f: Awaited<ReturnType<typeof deployFixture>>;
  let publisher: SignerWithAddress;
  let walletSigner: SignerWithAddress;
  let outsider: SignerWithAddress;
  let newSigner: SignerWithAddress;
  let wallet: MockERC1271Wallet;
  let walletAddress: string;
  let kalAddress: string;
  let cgId: bigint;
  let kaId: bigint;
  let nodes: Pick<PublishArgs, 'receivingNodes' | 'publisherIdentityId' | 'receiverIdentityIds'>;

  const stake = async (staker: SignerWithAddress, identityId: number) => {
    await f.Token.mint(staker.address, MIN_STAKE);
    await f.Token.connect(staker).approve(await f.StakingV10.getAddress(), MIN_STAKE);
    await f.StakingNFT.connect(staker).createConviction(identityId, MIN_STAKE, 1);
  };

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    f = await loadFixture(deployFixture);
    publisher = getDefaultKACreator(f.accounts);
    [walletSigner, outsider, newSigner] = f.accounts.slice(11, 14);
    const Wallet = await hre.ethers.getContractFactory('MockERC1271Wallet');
    wallet = (await Wallet.deploy(walletSigner.address)) as unknown as MockERC1271Wallet;
    walletAddress = await wallet.getAddress();
    kalAddress = await f.KAL.getAddress();
    kaId = packReservedKaId(walletAddress, 1);

    const publishingNode = getDefaultPublishingNode(f.accounts);
    const receivingNodes = getDefaultReceivingNodes(f.accounts);
    const { identityId: publisherIdentityId } = await createProfile(f.Profile, publishingNode);
    const receivers = await createProfiles(f.Profile, receivingNodes);
    await stake(publishingNode.operational, publisherIdentityId);
    for (let i = 0; i < receivingNodes.length; i++) {
      await stake(receivingNodes[i].operational, receivers[i].identityId);
    }
    nodes = { receivingNodes, publisherIdentityId, receiverIdentityIds: receivers.map((r) => r.identityId) };

    // Open publish policy: the publisher is a plain account that pays.
    await f.ContextGraphs.connect(publisher).createContextGraph([], 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash);
    cgId = await f.ContextGraphStorage.getLatestContextGraphId();
    await f.Token.mint(publisher.address, TOKEN_AMOUNT);
    await f.Token.connect(publisher).approve(kalAddress, TOKEN_AMOUNT);
  });

  /** A publish with the wallet as author, its attestation signed by `signer`. */
  const publishSignedBy = async (signer: SignerWithAddress, yParity = 0n) => {
    const { root, sig } = await rootSignedWithParity(yParity, 'publish', (merkleRoot) =>
      signAuthorAttestation(
        signer,
        buildAuthorAttestationPayload({
          chainId: DEFAULT_CHAIN_ID,
          kav10Address: kalAddress,
          merkleRoot,
          authorAddress: walletAddress,
          reservedKaId: kaId,
        }),
      ),
    );
    const params = await buildPublishParams({
      ...nodes,
      chainId: DEFAULT_CHAIN_ID,
      kav10Address: kalAddress,
      author: publisher,
      authorSigOverride: sig,
      reservedKaId: kaId,
      contextGraphId: cgId,
      merkleRoot: root,
      knowledgeAssetsAmount: 1,
      byteSize: 1000,
      epochs: 2,
      tokenAmount: TOKEN_AMOUNT,
      isImmutable: false,
      publishOperationId: 'wallet-publish',
    });
    // authorAddress is not in the ACK digest, so it can be set afterwards.
    return { root, params: { ...params, authorAddress: walletAddress } };
  };

  const publish = async (yParity = 0n) => {
    const { root, params } = await publishSignedBy(walletSigner, yParity);
    await (await f.KAL.connect(publisher).publish(params)).wait();
    return root;
  };

  /** An update of the asset to a new root, its attestation signed by `signer`. */
  const updateSignedBy = async (signer: SignerWithAddress, yParity = 0n) => {
    const { root, sig } = await rootSignedWithParity(yParity, 'update', (newMerkleRoot) =>
      signUpdateAuthorAttestation(
        signer,
        buildUpdateAuthorAttestationPayload({
          chainId: DEFAULT_CHAIN_ID,
          kav10Address: kalAddress,
          kaId,
          newMerkleRoot,
          authorAddress: walletAddress,
        }),
      ),
    );
    const params = await buildUpdateParams({
      ...nodes,
      chainId: DEFAULT_CHAIN_ID,
      kav10Address: kalAddress,
      contextGraphId: cgId,
      id: kaId,
      preUpdateMerkleRootCount: BigInt((await f.Assets.getMerkleRoots(kaId)).length),
      newMerkleRoot: root,
      newByteSize: 1000n,
      newTokenAmount: TOKEN_AMOUNT,
      mintKnowledgeAssetsAmount: 0n,
      knowledgeAssetsToBurn: [],
      updateOperationId: 'wallet-update',
      author: publisher,
    });
    // The publisher's own attestation is replaced by the wallet's.
    return { root, params: { ...params, authorAddress: walletAddress, ...sig } };
  };

  const expectAsset = async (root: string) => {
    expect(await f.Assets.ownerOf(kaId)).to.equal(walletAddress);
    expect(await f.Assets.getLatestMerkleRootAuthor(kaId)).to.equal(walletAddress);
    expect(await f.Assets.getLatestMerkleRoot(kaId)).to.equal(root);
  };

  const expectRefused = (call: Promise<unknown>) =>
    expect(call).to.be.revertedWithCustomError(f.KAL, 'InvalidAuthorSignature1271');
  const expectNothingMinted = async () => {
    expect(await f.Assets.balanceOf(walletAddress)).to.equal(0n);
    await expect(f.Assets.ownerOf(kaId)).to.be.revertedWithCustomError(f.Assets, 'ERC721NonexistentToken');
  };

  for (const { v, yParity } of PARITIES) {
    it(`publishes for the wallet, as owner and author, when its signer signed (v = ${v})`, async () => {
      const root = await publish(yParity);
      await expectAsset(root);
      expect(await f.Assets.balanceOf(walletAddress)).to.equal(1n);
    });

    it(`updates the root when the wallet's signer signed the update (v = ${v})`, async () => {
      const first = await publish();
      const { root, params } = await updateSignedBy(walletSigner, yParity);
      expect(root).to.not.equal(first);
      await (await f.KAL.connect(publisher).update(params)).wait();
      await expectAsset(root);
    });
  }

  it("refuses a publish signed by somebody else than the wallet's signer, and mints nothing", async () => {
    const forged = await publishSignedBy(outsider);
    await expectRefused(f.KAL.connect(publisher).publish(forged.params));
    await expectNothingMinted();

    // The same asset id is minted once the wallet's signer signs for it.
    await expectAsset(await publish());
  });

  it('refuses a publish while the wallet answers no, even with the right signature, and mints nothing', async () => {
    const { root, params } = await publishSignedBy(walletSigner);
    await wallet.setForceFailure(true);
    await expectRefused(f.KAL.connect(publisher).publish(params));
    await expectNothingMinted();

    await wallet.setForceFailure(false);
    await (await f.KAL.connect(publisher).publish(params)).wait();
    await expectAsset(root);
  });

  it("refuses an update signed by somebody else than the wallet's signer, and keeps the root", async () => {
    const first = await publish();
    const forged = await updateSignedBy(outsider);
    await expectRefused(f.KAL.connect(publisher).update(forged.params));
    await expectAsset(first);

    const signed = await updateSignedBy(walletSigner);
    await (await f.KAL.connect(publisher).update(signed.params)).wait();
    await expectAsset(signed.root);
  });

  it("after the wallet changes its signer, refuses the old signer's update and accepts the new one's", async () => {
    const first = await publish();
    await wallet.setSigner(newSigner.address);

    const byOld = await updateSignedBy(walletSigner);
    await expectRefused(f.KAL.connect(publisher).update(byOld.params));
    await expectAsset(first);

    const byNew = await updateSignedBy(newSigner);
    await (await f.KAL.connect(publisher).update(byNew.params)).wait();
    await expectAsset(byNew.root);
  });
});
