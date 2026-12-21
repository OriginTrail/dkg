// =============================================================================
// OT-RFC-76 — a PCA only pays; each context graph names its own publishers
// =============================================================================
//
// End to end through KnowledgeAssetsLifecycle.publish (real ACKs, real author
// attestations): a KA enters a curated context graph only when its attested
// author is on the graph's publisher list. Any wallet may send and pay. A PCA
// sponsors and pays, and never makes a wallet a publisher. The lists live in
// their own storage and survive a facade swap. A graph that existed before the
// swap accepts its owner and roster (never a PCA) until its list is written,
// in batches after the swap, with that same list.

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ethers } from 'ethers';
import hre from 'hardhat';

import {
  ContextGraphs,
  ContextGraphStorage,
  DKGKnowledgeAssets,
  DKGPublishingConvictionNFT,
  DKGStakingConvictionNFT,
  ContextGraphWaiverStorage,
  Hub,
  KnowledgeAssetsLifecycle,
  ParametersStorage,
  Profile,
  PublishingConvictionStorage,
  StakingV10,
  Token,
} from '../typechain';
import { existingGraphExtrasCalls } from '../utils/context-graph-publisher-fill';
import { createProfile, createProfiles } from './helpers/profile-helpers';
import { getDefaultPublishingNode, getDefaultReceivingNodes } from './helpers/setup-helpers';
import { buildPublishParams, packReservedKaId, DEFAULT_CHAIN_ID } from './helpers/v10-ka-helpers';

const MIN_STAKE = ethers.parseEther('50000');
const PCA_COMMITMENT = ethers.parseEther('60000');

// Pin the wire format used by the nOS node (DKG v10.1.0) and its receipt
// reader independently of the contracts under test. Updating the current
// generated ABI must never silently update this client.
const legacyClient = new ethers.Interface([
  'function createContextGraph(address[],uint256,uint8,uint8,address,uint256,bytes32) returns (uint256)',
  'event ContextGraphCreated(uint256 indexed contextGraphId,address indexed owner,bytes32 indexed nameHash,' +
    'address[] participantAgents,uint256 metadataBatchId,uint8 accessPolicy,uint8 publishPolicy,' +
    'address publishAuthority,uint256 publishAuthorityAccountId)',
]);

async function deployFixture() {
  await hre.deployments.fixture([
    'Token',
    'AskStorage',
    'EpochStorage',
    'Chronos',
    'Profile',
    'Identity',
    'KnowledgeAssetsLifecycle',
    'ContextGraphStorage',
    'ContextGraphPublisherStorage',
    'ContextGraphs',
    'ContextGraphValueStorage',
    'ContextGraphWaiverStorage',
    'ParametersStorage',
    'ConvictionStakingStorage',
    'DKGPublishingConvictionNFT',
    'DKGStakingConvictionNFT',
    'StakingV10',
  ]);
  const accounts = await hre.ethers.getSigners();
  const HubContract = await hre.ethers.getContract<Hub>('Hub');
  // Lets accounts[19] create graphs straight in storage, as the 10.0.4 facade
  // left them: with no publisher list.
  await HubContract.setContractAddress('TestContextGraphStorageOperator', accounts[19].address);
  return {
    accounts,
    HubContract,
    Token: await hre.ethers.getContract<Token>('Token'),
    Profile: await hre.ethers.getContract<Profile>('Profile'),
    StakingV10: await hre.ethers.getContract<StakingV10>('StakingV10'),
    StakingNFT: await hre.ethers.getContract<DKGStakingConvictionNFT>('DKGStakingConvictionNFT'),
    KAL: await hre.ethers.getContract<KnowledgeAssetsLifecycle>('KnowledgeAssetsLifecycle'),
    KAS: await hre.ethers.getContract<DKGKnowledgeAssets>('DKGKnowledgeAssets'),
    Facade: await hre.ethers.getContract<ContextGraphs>('ContextGraphs'),
    CGS: await hre.ethers.getContract<ContextGraphStorage>('ContextGraphStorage'),
    NFT: await hre.ethers.getContract<DKGPublishingConvictionNFT>('DKGPublishingConvictionNFT'),
    PCS: await hre.ethers.getContract<PublishingConvictionStorage>('PublishingConvictionStorage'),
    Params: await hre.ethers.getContract<ParametersStorage>('ParametersStorage'),
    Waiver: await hre.ethers.getContract<ContextGraphWaiverStorage>('ContextGraphWaiverStorage'),
  };
}

describe('@integration OT-RFC-76 — publisher lists gate the KA author', function () {
  let f: Awaited<ReturnType<typeof deployFixture>>;
  let nodes: { receivingNodes: ReturnType<typeof getDefaultReceivingNodes>; publisherIdentityId: number; receiverIdentityIds: number[] };
  let kaNumber = 0;

  // Accounts 1–8 run the nodes; these play the graph's people.
  let owner: SignerWithAddress;
  let author: SignerWithAddress;
  let sender: SignerWithAddress;
  let pcaOwner: SignerWithAddress;
  let pcaWallet: SignerWithAddress;
  let stranger: SignerWithAddress;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    f = await loadFixture(deployFixture);
    [owner, author, sender, pcaOwner, pcaWallet, stranger] = f.accounts.slice(10, 16);
    nodes = await standUpNodes();
  });

  const stakeV10 = async (staker: SignerWithAddress, identityId: number, amount: bigint) => {
    await f.Token.mint(staker.address, amount);
    await f.Token.connect(staker).approve(await f.StakingV10.getAddress(), amount);
    await f.StakingNFT.connect(staker).createConviction(identityId, amount, 1);
  };

  async function standUpNodes() {
    const publishingNode = getDefaultPublishingNode(f.accounts);
    const receivingNodes = getDefaultReceivingNodes(f.accounts);
    const { identityId: publisherIdentityId } = await createProfile(f.Profile, publishingNode);
    const receiverProfiles = await createProfiles(f.Profile, receivingNodes);
    const receiverIdentityIds = receiverProfiles.map((p) => p.identityId);
    await stakeV10(publishingNode.operational, publisherIdentityId, MIN_STAKE);
    for (let i = 0; i < receivingNodes.length; i++) {
      await stakeV10(receivingNodes[i].operational, receiverProfiles[i].identityId, MIN_STAKE);
    }
    return { receivingNodes, publisherIdentityId, receiverIdentityIds };
  }

  async function createPca(holder: SignerWithAddress, wallets: SignerWithAddress[]) {
    await f.Token.mint(holder.address, PCA_COMMITMENT);
    await f.Token.connect(holder).approve(await f.NFT.getAddress(), PCA_COMMITMENT);
    await f.NFT.connect(holder).createAccount(PCA_COMMITMENT, 0);
    const accountId = await f.NFT.totalSupply();
    for (const w of wallets) await f.NFT.connect(holder).registerAgent(accountId, w.address);
    const lockDurationEpochs = Number((await f.NFT.accounts(accountId))[5]);
    return { accountId, lockDurationEpochs };
  }

  async function createCuratedGraph(
    creator: SignerWithAddress,
    publishers: string[],
    sponsorAccountId: bigint = 0n,
  ): Promise<bigint> {
    await f.Facade.connect(creator).createContextGraphWithPublishers({
      participantAgents: [],
      publishers,
      metadataBatchId: 0,
      accessPolicy: 0,
      publishPolicy: 0,
      sponsorAccountId,
      nameHash: ethers.ZeroHash,
    });
    return f.CGS.getLatestContextGraphId();
  }

  /** Build a publish of a KA authored by `kaAuthor` into `cgId`. */
  async function publishParams(kaAuthor: SignerWithAddress, cgId: bigint, epochs = 2, tokenAmount = ethers.parseEther('1000')) {
    kaNumber += 1;
    const reservedKaId = packReservedKaId(kaAuthor.address, kaNumber);
    const opId = `ot-rfc-76-${kaNumber}`;
    const isPrivate = (await f.CGS.getAccessPolicy(cgId)) === 1n;
    const params = await buildPublishParams({
      chainId: DEFAULT_CHAIN_ID,
      kav10Address: await f.KAL.getAddress(),
      receivingNodes: nodes.receivingNodes,
      publisherIdentityId: nodes.publisherIdentityId,
      receiverIdentityIds: nodes.receiverIdentityIds,
      author: kaAuthor,
      contextGraphId: cgId,
      merkleRoot: ethers.keccak256(ethers.toUtf8Bytes(opId)),
      knowledgeAssetsAmount: 1,
      byteSize: 1000,
      epochs,
      tokenAmount,
      isImmutable: false,
      publishOperationId: opId,
      reservedKaId,
      // Private graphs require a catalog commitment (OT-RFC-49).
      catalogRoot: isPrivate ? ethers.id(`catalog-${opId}`) : ethers.ZeroHash,
      catalogLeafCount: isPrivate ? 1 : 0,
    });
    return { params, reservedKaId, tokenAmount };
  }

  async function fund(payer: SignerWithAddress, amount: bigint) {
    await f.Token.mint(payer.address, amount);
    await f.Token.connect(payer).approve(await f.KAL.getAddress(), amount);
  }

  it('a listed author’s KA enters, sent and paid by a wallet that is on no list', async () => {
    const deposit = ethers.parseEther('100');
    await f.Params.connect(f.accounts[0]).setContextGraphRegistrationDeposit(deposit);
    await f.Token.mint(owner.address, deposit);
    await f.Token.connect(owner).approve(await f.Facade.getAddress(), deposit);
    const cgId = await createCuratedGraph(owner, [author.address]);
    const { params, reservedKaId, tokenAmount } = await publishParams(author, cgId);
    await fund(sender, tokenAmount);
    const balance = await f.Token.balanceOf(sender.address);
    expect(await f.CGS.getRegistrationEscrow(cgId)).to.equal(deposit);

    await f.KAL.connect(sender).publish(params);

    expect(await f.Token.balanceOf(sender.address)).to.equal(balance - tokenAmount);
    expect(await f.CGS.getRegistrationEscrow(cgId)).to.equal(deposit);
    expect(await f.KAS.ownerOf(reservedKaId)).to.equal(author.address);
    expect(await f.KAS.getMerkleRootPublisherByIndex(reservedKaId, 0)).to.equal(sender.address);
    expect(await f.CGS.kaToContextGraph(reservedKaId)).to.equal(cgId);
  });

  it('a KA whose author is not listed is refused, whoever sends it', async () => {
    const { accountId } = await createPca(pcaOwner, [pcaWallet]);
    const cgId = await createCuratedGraph(owner, [author.address], accountId);

    // The graph's owner, the sponsoring PCA's owner and its wallet, a stranger:
    // none is listed, so none can author into the graph, even sending itself.
    for (const kaAuthor of [owner, pcaOwner, pcaWallet, stranger]) {
      const { params, tokenAmount } = await publishParams(kaAuthor, cgId);
      await fund(kaAuthor, tokenAmount);
      await expect(f.KAL.connect(kaAuthor).publish(params))
        .to.be.revertedWithCustomError(f.Facade, 'AuthorNotContextGraphPublisher')
        .withArgs(cgId, kaAuthor.address);
    }
    // A listed author's sender cannot smuggle in someone else's KA either.
    const { params, tokenAmount } = await publishParams(stranger, cgId);
    await fund(author, tokenAmount);
    await expect(f.KAL.connect(author).publish(params))
      .to.be.revertedWithCustomError(f.Facade, 'AuthorNotContextGraphPublisher')
      .withArgs(cgId, stranger.address);
  });

  it('a PCA wallet pays, through its PCA, for a listed author’s KA', async () => {
    const { accountId, lockDurationEpochs } = await createPca(pcaOwner, [pcaWallet]);
    const cgId = await createCuratedGraph(owner, [author.address], accountId);
    const { params, reservedKaId } = await publishParams(author, cgId, lockDurationEpochs);

    const balanceBefore = await f.Token.balanceOf(pcaWallet.address);
    await f.KAL.connect(pcaWallet).publish(params);

    expect(await f.KAS.ownerOf(reservedKaId)).to.equal(author.address);
    // Paid by the PCA (its window budget was drawn), not by the wallet's TRAC.
    expect(await f.Token.balanceOf(pcaWallet.address)).to.equal(balanceBefore);
    expect(await f.PCS.windowSpent(accountId, 0n)).to.be.greaterThan(0n);
  });

  it('a graph created the old way keeps its creator publishing, and its PCA gives its wallets nothing', async () => {
    const { accountId } = await createPca(pcaOwner, [owner, pcaWallet]);
    // Old client in PCA mode: names the PCA's owner as curator, passes the PCA id.
    await f.Facade.connect(owner).createContextGraph([], 0, 0, 0, pcaOwner.address, accountId, ethers.ZeroHash);
    const cgId = await f.CGS.getLatestContextGraphId();
    expect(await f.Facade.getPublishers(cgId)).to.deep.equal([owner.address]);

    const own = await publishParams(owner, cgId);
    await fund(owner, own.tokenAmount);
    await f.KAL.connect(owner).publish(own.params);
    expect(await f.KAS.ownerOf(own.reservedKaId)).to.equal(owner.address);

    for (const kaAuthor of [pcaOwner, pcaWallet]) {
      const { params, tokenAmount } = await publishParams(kaAuthor, cgId);
      await fund(kaAuthor, tokenAmount);
      await expect(f.KAL.connect(kaAuthor).publish(params)).to.be.revertedWithCustomError(
        f.Facade,
        'AuthorNotContextGraphPublisher',
      );
    }
  });

  it('a graph made before the switch accepts its owner and roster, before and after the fill, and no PCA', async () => {
    const { accountId } = await createPca(pcaOwner, [owner, pcaWallet]);
    // As the 10.0.4 facade left it: PCA-curated, owner = a PCA wallet, a node
    // key on the roster, no publisher list.
    await f.CGS.connect(f.accounts[19]).createContextGraph(
      owner.address, [author.address], 0, 0, 0, pcaOwner.address, accountId, ethers.ZeroHash,
    );
    const cgId = await f.CGS.getLatestContextGraphId();
    const refused = async (kaAuthor: SignerWithAddress) => {
      const { params, tokenAmount } = await publishParams(kaAuthor, cgId);
      await fund(kaAuthor, tokenAmount);
      await expect(f.KAL.connect(kaAuthor).publish(params)).to.be.revertedWithCustomError(
        f.Facade,
        'AuthorNotContextGraphPublisher',
      );
    };

    // Between the switch and the graph's batch: the list the fill will write.
    const before = await publishParams(author, cgId);
    await fund(sender, before.tokenAmount);
    await f.KAL.connect(sender).publish(before.params);
    expect(await f.KAS.ownerOf(before.reservedKaId)).to.equal(author.address);
    await refused(pcaWallet);
    await refused(pcaOwner);

    // The batch after the switch, and the close, sent through the Hub.
    const facadeAddress = await f.Facade.getAddress();
    await f.HubContract.forwardCall(
      facadeAddress,
      f.Facade.interface.encodeFunctionData('fillExistingGraphPublishers', [cgId, cgId]),
    );
    await f.HubContract.forwardCall(facadeAddress, f.Facade.interface.encodeFunctionData('closeExistingGraphFill'));
    expect(await f.Facade.getPublishers(cgId)).to.deep.equal([owner.address, author.address]);

    const after = await publishParams(author, cgId);
    await fund(sender, after.tokenAmount);
    await f.KAL.connect(sender).publish(after.params);
    expect(await f.KAS.ownerOf(after.reservedKaId)).to.equal(author.address);
    await refused(pcaWallet);
  });

  it('the Hub applies the audited extra authors to the new facade in the switch transaction', async () => {
    await f.CGS.connect(f.accounts[19]).createContextGraph(
      owner.address, [sender.address], 0, 0, 0, pcaOwner.address, 1n, ethers.ZeroHash,
    );
    const cgId = await f.CGS.getLatestContextGraphId();
    const factory = await hre.ethers.getContractFactory('ContextGraphs');
    const next = (await factory.deploy(await f.HubContract.getAddress())) as unknown as ContextGraphs;
    const addr = await next.getAddress();
    const encodedData = existingGraphExtrasCalls(next.interface.fragments, {
      contextGraphIds: [cgId],
      publishers: [author.address],
    });

    await f.HubContract.setAndReinitializeContracts(
      [{ name: 'ContextGraphs', addr }],
      [],
      [addr, await f.KAL.getAddress()],
      [{ contractName: 'ContextGraphs', encodedData }],
    );
    expect(await f.KAL.contextGraphs()).to.equal(addr);
    expect(await next.getPublishers(cgId)).to.deep.equal([owner.address, sender.address, author.address]);
    expect(await next.isAuthorizedAuthor(cgId, pcaOwner.address)).to.equal(false);
    // A read-only key omitted from the switch roster can regain read access
    // without ever gaining permission to author into the graph.
    expect(await next.isAuthorizedAuthor(cgId, stranger.address)).to.equal(false);
    await next.connect(owner).addParticipantAgent(cgId, stranger.address);
    expect(await f.CGS.getParticipantAgents(cgId)).to.include(stranger.address);
    expect(await next.isAuthorizedAuthor(cgId, stranger.address)).to.equal(false);
    const { params, reservedKaId, tokenAmount } = await publishParams(author, cgId);
    await fund(sender, tokenAmount);
    await f.KAL.connect(sender).publish(params);
    expect(await f.KAS.ownerOf(reservedKaId)).to.equal(author.address);
  });

  it('lists survive a facade swap; publishing waits for the KAL re-initialization', async () => {
    const cgId = await createCuratedGraph(owner, [author.address]);

    // Deploy a second facade and point the Hub at it, as a Hub batch does.
    const factory = await hre.ethers.getContractFactory('ContextGraphs');
    const next = await factory.deploy(await f.HubContract.getAddress());
    const nextAddress = await next.getAddress();
    await f.HubContract.setContractAddress('ContextGraphs', nextAddress);
    await f.HubContract.forwardCall(nextAddress, next.interface.encodeFunctionData('initialize'));
    const Next = next as unknown as ContextGraphs;
    expect(await Next.getPublishers(cgId)).to.deep.equal([author.address]);

    // KAL still calls the replaced facade, which can no longer reach storage.
    const { params, reservedKaId, tokenAmount } = await publishParams(author, cgId);
    await fund(sender, tokenAmount);
    await expect(f.KAL.connect(sender).publish(params)).to.be.revertedWithCustomError(
      f.HubContract,
      'UnauthorizedAccess',
    );

    // Re-initializing KAL re-points it at the live facade.
    await f.HubContract.forwardCall(await f.KAL.getAddress(), f.KAL.interface.encodeFunctionData('initialize'));
    expect(await f.KAL.contextGraphs()).to.equal(nextAddress);
    await f.KAL.connect(sender).publish(params);
    expect(await f.KAS.ownerOf(reservedKaId)).to.equal(author.address);

    // The old facade lost write access to the lists in the same Hub update.
    const Lists = await hre.ethers.getContract('ContextGraphPublisherStorage');
    await expect(f.Facade.connect(owner).addPublishers(cgId, [stranger.address]))
      .to.be.revertedWithCustomError(Lists, 'OnlyContextGraphs')
      .withArgs(await f.Facade.getAddress());
    await Next.connect(owner).addPublishers(cgId, [stranger.address]);
    expect(await Next.getPublishers(cgId)).to.deep.equal([author.address, stranger.address]);
  });
  describe('deposit waiver: a PCA sponsors, and gets nothing in the graph', () => {
    const DEPOSIT = ethers.parseEther('100');

    beforeEach(async () => {
      await f.Params.connect(f.accounts[0]).setContextGraphRegistrationDeposit(DEPOSIT);
    });

    const createWith = (creator: SignerWithAddress, publishPolicy: number, publishers: string[], sponsor: bigint) =>
      f.Facade.connect(creator).createContextGraphWithPublishers({
        participantAgents: [],
        publishers,
        metadataBatchId: 0,
        accessPolicy: 0,
        publishPolicy,
        sponsorAccountId: sponsor,
        nameHash: ethers.ZeroHash,
      });

    for (const accessPolicy of [0, 1] as const) {
      const visibility = accessPolicy === 0 ? 'public' : 'private';
      it(`legacy nOS registers a ${visibility} curated graph and pays for its node-held author's KA`, async () => {
        // The original registration wallet owns the graph. Its node-held
        // author is on the creation roster and has no PCA membership.
        const { accountId, lockDurationEpochs } = await createPca(pcaOwner, [owner, pcaWallet]);
        const nameHash = ethers.id(`nos-${visibility}`);
        const data = legacyClient.encodeFunctionData('createContextGraph', [
          [author.address], 0, accessPolicy, 0, pcaOwner.address, accountId, nameHash,
        ]);
        expect(data.slice(0, 10)).to.equal('0x73e9ea27');
        const to = await f.HubContract.getContractAddress('ContextGraphs');
        const tx = await owner.sendTransaction({ to, data });
        const receipt: ethers.TransactionReceipt | null = await tx.wait();
        if (!receipt) throw new Error('Missing graph registration receipt');

        // The existing worker settles registration from storage's log.
        const storage = await f.HubContract.getAssetStorageAddress('ContextGraphStorage');
        const topic = legacyClient.getEvent('ContextGraphCreated')!.topicHash;
        const logs = receipt.logs.filter((log) => log.address === storage && log.topics[0] === topic);
        expect(logs).to.have.length(1);
        const created = legacyClient.parseLog(logs[0])!.args;
        const cgId = created.contextGraphId;
        expect(cgId).to.equal(await f.CGS.getLatestContextGraphId());
        expect(created.owner).to.equal(owner.address);
        expect(created.nameHash).to.equal(nameHash);
        expect(created.participantAgents).to.deep.equal([author.address]);
        expect(created.metadataBatchId).to.equal(0n);
        expect(created.accessPolicy).to.equal(BigInt(accessPolicy));
        expect(created.publishPolicy).to.equal(0n);
        expect(created.publishAuthority).to.equal(pcaOwner.address);
        expect(created.publishAuthorityAccountId).to.equal(0n);
        expect(await f.CGS.getContextGraphOwner(cgId)).to.equal(owner.address);
        expect(await f.CGS.getPublishAuthorityAccountId(cgId)).to.equal(0n);
        expect(await f.Waiver.waivedCgCount(accountId)).to.equal(1n);
        expect(await f.CGS.getRegistrationEscrow(cgId)).to.equal(0n);
        expect(await f.Facade.getPublishers(cgId)).to.deep.equal([owner.address, author.address]);

        // Another wallet on the same PCA may pay, but may not author.
        const denied = await publishParams(pcaWallet, cgId, lockDurationEpochs);
        await expect(f.KAL.connect(pcaWallet).publish(denied.params))
          .to.be.revertedWithCustomError(f.Facade, 'AuthorNotContextGraphPublisher')
          .withArgs(cgId, pcaWallet.address);
        const { params, reservedKaId } = await publishParams(author, cgId, lockDurationEpochs);
        await f.KAL.connect(pcaWallet).publish(params);
        expect(await f.PCS.windowSpent(accountId, 0n)).to.be.greaterThan(0n);
        expect(await f.KAS.ownerOf(reservedKaId)).to.equal(author.address);
        expect(await f.KAS.getMerkleRootPublisherByIndex(reservedKaId, 0)).to.equal(pcaWallet.address);
        expect(await f.CGS.kaToContextGraph(reservedKaId)).to.equal(cgId);
      });
    }

    it('the new create call waives the deposit for a sponsoring PCA wallet, and stores no account id', async () => {
      const { accountId } = await createPca(pcaOwner, [pcaWallet]);
      const before = await f.Token.balanceOf(pcaWallet.address);

      await expect(createWith(pcaWallet, 0, [author.address], accountId))
        .to.emit(f.Facade, 'ContextGraphRegistrationDepositWaived')
        .withArgs(await f.CGS.getLatestContextGraphId() + 1n, accountId, pcaWallet.address)
        .and.not.to.emit(f.Facade, 'ContextGraphRegistrationDeposited');

      const cgId = await f.CGS.getLatestContextGraphId();
      expect(await f.Waiver.waivedCgCount(accountId)).to.equal(1n);
      expect(await f.CGS.getRegistrationEscrow(cgId)).to.equal(0n);
      expect(await f.CGS.getPublishAuthorityAccountId(cgId)).to.equal(0n);
      expect(await f.Token.balanceOf(pcaWallet.address)).to.equal(before);
      // Sponsoring gives the PCA's owner and wallets no right to author.
      expect(await f.Facade.isAuthorizedAuthor(cgId, pcaWallet.address)).to.equal(false);
      expect(await f.Facade.isAuthorizedAuthor(cgId, pcaOwner.address)).to.equal(false);
      expect(await f.Facade.isAuthorizedAuthor(cgId, author.address)).to.equal(true);
    });

    it('an open graph can now be sponsored, through either create call', async () => {
      const { accountId } = await createPca(pcaOwner, []);
      await expect(createWith(pcaOwner, 1, [], accountId)).to.emit(f.Facade, 'ContextGraphRegistrationDepositWaived');
      await expect(
        f.Facade.connect(pcaOwner).createContextGraph([], 0, 0, 1, ethers.ZeroAddress, accountId, ethers.ZeroHash),
      ).to.emit(f.Facade, 'ContextGraphRegistrationDepositWaived');
      expect(await f.Waiver.waivedCgCount(accountId)).to.equal(2n);
      expect(await f.CGS.getPublishAuthorityAccountId(await f.CGS.getLatestContextGraphId())).to.equal(0n);
    });

    it('a creator that is neither the sponsor PCA’s owner nor its wallet pays the deposit', async () => {
      const { accountId } = await createPca(pcaOwner, [pcaWallet]);
      await expect(createWith(stranger, 0, [stranger.address], accountId)).to.be.reverted; // unfunded

      await f.Token.mint(stranger.address, DEPOSIT);
      await f.Token.connect(stranger).approve(await f.Facade.getAddress(), DEPOSIT);
      await expect(createWith(stranger, 0, [stranger.address], accountId))
        .to.emit(f.Facade, 'ContextGraphRegistrationDeposited')
        .and.not.to.emit(f.Facade, 'ContextGraphRegistrationDepositWaived');
      expect(await f.CGS.getRegistrationEscrow(await f.CGS.getLatestContextGraphId())).to.equal(DEPOSIT);
      expect(await f.Waiver.waivedCgCount(accountId)).to.equal(0n);
    });
  });
});
