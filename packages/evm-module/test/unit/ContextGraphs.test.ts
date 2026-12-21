import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ethers } from 'ethers';
import hre from 'hardhat';

import {
  ContextGraphPublisherStorage,
  ContextGraphs,
  ContextGraphStorage,
  DKGPublishingConvictionNFT,
  Hub,
  Token,
} from '../../typechain';

/**
 * Unit tests for the ContextGraphs facade, 10.1.0 (OT-RFC-76: a PCA only pays;
 * each context graph names its own publishers).
 *
 * Scope:
 *   - both create calls: `createContextGraphWithPublishers` (explicit list) and
 *     the legacy 7-argument `createContextGraph` (default list for old clients;
 *     its PCA id only sponsors)
 *   - the sender check (`isAuthorizedPublisher`: any non-zero sender) and the
 *     author check (`isAuthorizedAuthor`, `registerKnowledgeAsset`: a curated
 *     graph's KA author must be on its publisher list)
 *   - governance: only the graph's NFT holder edits the roster and the
 *     publisher list; a transfer changes neither list
 *   - graphs that existed before OT-RFC-76: until a graph's list is written
 *     its author check uses the list the fill writes (owner, then roster,
 *     up to the cap; never a PCA), the owner's first change writes it, and
 *     the Hub writes the rest in batches, adds audited extras and closes
 *
 * Notes:
 *   - H5 is satisfied by deletion: there is no digest in the facade.
 *   - The PCA cases use a real DKGPublishingConvictionNFT from the fixture, to
 *     show that neither a PCA's owner nor its registered wallets get any right.
 */
describe('@unit ContextGraphs (facade)', () => {
  let accounts: SignerWithAddress[];
  let Facade: ContextGraphs;
  let Storage: ContextGraphStorage;
  let Lists: ContextGraphPublisherStorage;
  let NFT: DKGPublishingConvictionNFT;
  let TokenContract: Token;
  let HubContract: Hub;
  // Sentinel EOA registered as a Hub contract so tests can reach storage's
  // `onlyContracts`-gated methods (deactivate, direct creates that model
  // graphs made before OT-RFC-76) and the facade's `registerKnowledgeAsset`.
  let storageOp: SignerWithAddress;

  async function deployFixture() {
    await hre.deployments.fixture([
      'ContextGraphs',
      'ContextGraphStorage',
      'ContextGraphPublisherStorage',
      'DKGPublishingConvictionNFT',
      'Token',
    ]);
    const signers = await hre.ethers.getSigners();
    const HubContract = await hre.ethers.getContract<Hub>('Hub');
    const Facade = await hre.ethers.getContract<ContextGraphs>('ContextGraphs');
    const Storage = await hre.ethers.getContract<ContextGraphStorage>('ContextGraphStorage');
    const Lists = await hre.ethers.getContract<ContextGraphPublisherStorage>('ContextGraphPublisherStorage');
    const NFT = await hre.ethers.getContract<DKGPublishingConvictionNFT>('DKGPublishingConvictionNFT');
    const TokenContract = await hre.ethers.getContract<Token>('Token');

    await HubContract.setContractAddress('TestContextGraphStorageOperator', signers[19].address);

    return { signers, Facade, Storage, Lists, NFT, TokenContract, HubContract };
  }

  beforeEach(async () => {
    const f = await loadFixture(deployFixture);
    accounts = f.signers;
    Facade = f.Facade;
    Storage = f.Storage;
    Lists = f.Lists;
    NFT = f.NFT;
    TokenContract = f.TokenContract;
    HubContract = f.HubContract;
    storageOp = accounts[19];
  });

  // -------------------------------------------------------------------------
  // Reusable helpers
  // -------------------------------------------------------------------------
  const noAgents = (): string[] => [];

  /** Legacy 7-argument create: curated, mints to `caller`. */
  async function createCuratedCG(
    caller: SignerWithAddress,
    authority: string,
    accountId: bigint = 0n,
    agents: string[] = noAgents(),
  ): Promise<bigint> {
    await Facade.connect(caller).createContextGraph(agents, 0, 0, 0, authority, accountId, ethers.ZeroHash);
    return Storage.getLatestContextGraphId();
  }

  /** Legacy 7-argument create: open, mints to `caller`. */
  async function createOpenCG(caller: SignerWithAddress): Promise<bigint> {
    await Facade.connect(caller).createContextGraph(noAgents(), 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash);
    return Storage.getLatestContextGraphId();
  }

  /** New create call with an explicit publisher list. */
  async function createWithPublishers(
    caller: SignerWithAddress,
    publishers: string[],
    opts: { agents?: string[]; publishPolicy?: number; sponsorAccountId?: bigint } = {},
  ): Promise<bigint> {
    await Facade.connect(caller).createContextGraphWithPublishers({
      participantAgents: opts.agents ?? [],
      publishers,
      metadataBatchId: 0,
      accessPolicy: 0,
      publishPolicy: opts.publishPolicy ?? 0,
      sponsorAccountId: opts.sponsorAccountId ?? 0n,
      nameHash: ethers.ZeroHash,
    });
    return Storage.getLatestContextGraphId();
  }

  /**
   * Set up a PCA account on DKGPublishingConvictionNFT and return its id.
   * `funder` needs TRAC (the deployer, accounts[0], holds the initial supply).
   */
  async function createPCAAccount(funder: SignerWithAddress, amountEth: string = '60000'): Promise<bigint> {
    const amount = ethers.parseEther(amountEth);
    await TokenContract.connect(funder).approve(await NFT.getAddress(), amount);
    const tx = await NFT.connect(funder).createAccount(amount, 0);
    await tx.wait();
    const balance = await NFT.balanceOf(funder.address);
    return NFT.tokenOfOwnerByIndex(funder.address, balance - 1n);
  }

  /** OT-RFC-43 packed KA id: the author sits in the high 160 bits. */
  const kaIdFor = (author: string, num: bigint): bigint => (BigInt(author) << 96n) | num;

  const addressN = (i: number): string => ethers.getAddress('0x' + i.toString(16).padStart(40, '0'));

  // =========================================================================
  // createContextGraph (legacy 7-argument signature)
  // =========================================================================
  describe('createContextGraph (legacy signature)', () => {
    it('mints an ERC-721 to msg.sender on a happy curated call', async () => {
      const authority = accounts[5].address;
      const caller = accounts[0];
      // Args per ContextGraphStorage.ContextGraphCreated: (contextGraphId, owner,
      // nameHash, participantAgents, metadataBatchId, accessPolicy,
      // publishPolicy, publishAuthority, publishAuthorityAccountId).
      await expect(
        Facade.connect(caller).createContextGraph(noAgents(), 0, 0, 0, authority, 0, ethers.ZeroHash),
      )
        .to.emit(Storage, 'ContextGraphCreated')
        .withArgs(1n, caller.address, ethers.ZeroHash, noAgents(), 0, 0, 0, authority, 0);

      expect(await Storage.ownerOf(1)).to.equal(caller.address);
      expect(await Storage.balanceOf(caller.address)).to.equal(1);
    });

    it('returns the new contextGraphId from the facade', async () => {
      const cgId = await Facade.connect(accounts[0]).createContextGraph.staticCall(
        noAgents(), 0, 0, 0, accounts[5].address, 0, ethers.ZeroHash,
      );
      expect(cgId).to.equal(1);
    });

    it('writes all fields into storage, with account id 0 even when a PCA id is passed', async () => {
      const pcaAccountId = await createPCAAccount(accounts[0], '60000');
      const agents = [accounts[3].address, accounts[4].address];
      await Facade.connect(accounts[0]).createContextGraph(
        agents, 42, 0, 0, accounts[0].address, pcaAccountId, ethers.ZeroHash,
      );

      const cg = await Storage.getContextGraph(1n);
      expect(cg.owner_).to.equal(accounts[0].address);
      expect(cg.participantAgents).to.deep.equal(agents);
      expect(cg.metadataBatchId).to.equal(42);
      expect(cg.active).to.equal(true);
      expect(cg.accessPolicy).to.equal(0);
      expect(cg.publishPolicy).to.equal(0);
      expect(cg.publishAuthority).to.equal(accounts[0].address);
      // OT-RFC-76: the PCA id only sponsors; it is never stored on the graph.
      expect(cg.publishAuthorityAccountId).to.equal(0);
    });

    it('defaults authority to msg.sender when curated + zero authority passed', async () => {
      await Facade.connect(accounts[0]).createContextGraph(noAgents(), 0, 0, 0, ethers.ZeroAddress, 0, ethers.ZeroHash);
      const policy = await Storage.getPublishPolicy(1);
      expect(policy.publishPolicy).to.equal(0);
      expect(policy.publishAuthority).to.equal(accounts[0].address);
      expect(await Lists.getPublishers(1)).to.deep.equal([accounts[0].address]);
    });

    it('does NOT default authority for open policy (must stay zero)', async () => {
      await Facade.connect(accounts[0]).createContextGraph(noAgents(), 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash);
      const policy = await Storage.getPublishPolicy(1);
      expect(policy.publishPolicy).to.equal(1);
      expect(policy.publishAuthority).to.equal(ethers.ZeroAddress);
    });

    it('assigns incrementing contextGraphIds across calls', async () => {
      await createOpenCG(accounts[0]);
      await createOpenCG(accounts[1]);
      expect(await Storage.getLatestContextGraphId()).to.equal(2);
      expect(await Storage.ownerOf(1)).to.equal(accounts[0].address);
      expect(await Storage.ownerOf(2)).to.equal(accounts[1].address);
    });

    it('accepts empty participantAgents (ALLOWED by design)', async () => {
      await createCuratedCG(accounts[0], accounts[5].address);
      expect(await Storage.getParticipantAgents(1)).to.deep.equal([]);
    });

    it('reverts on duplicate participant agent', async () => {
      await expect(
        Facade.connect(accounts[0]).createContextGraph(
          [accounts[3].address, accounts[3].address], 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash,
        ),
      ).to.be.revertedWithCustomError(Storage, 'AgentParticipantAlreadyExists');
    });

    it('reverts on zero participant agent address', async () => {
      await expect(
        Facade.connect(accounts[0]).createContextGraph(
          [accounts[3].address, ethers.ZeroAddress], 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash,
        ),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('reverts when participant agents exceed MAX_PARTICIPANT_AGENTS', async () => {
      const agents = Array.from({ length: 257 }, (_, i) => addressN(i + 1));
      await expect(
        Facade.connect(accounts[0]).createContextGraph(agents, 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('reverts on invalid publishPolicy (>1)', async () => {
      await expect(
        Facade.connect(accounts[0]).createContextGraph(noAgents(), 0, 0, 2, accounts[5].address, 0, ethers.ZeroHash),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('reverts on invalid accessPolicy (>1)', async () => {
      await expect(
        Facade.connect(accounts[0]).createContextGraph(noAgents(), 0, 2, 1, ethers.ZeroAddress, 0, ethers.ZeroHash),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('reverts on open policy with non-zero publishAuthority', async () => {
      await expect(
        Facade.connect(accounts[0]).createContextGraph(noAgents(), 0, 0, 1, accounts[5].address, 0, ethers.ZeroHash),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('an open graph may be sponsored: a PCA id no longer reverts, and account id 0 is stored', async () => {
      await expect(
        Facade.connect(accounts[0]).createContextGraph(noAgents(), 0, 0, 1, ethers.ZeroAddress, 99, ethers.ZeroHash),
      )
        .to.emit(Storage, 'ContextGraphCreated')
        .withArgs(1n, accounts[0].address, ethers.ZeroHash, noAgents(), 0, 0, 1, ethers.ZeroAddress, 0);
      expect(await Lists.getPublishers(1)).to.deep.equal([]);
    });

    it('lists the sender, the curator and the roster of a curated graph', async () => {
      const curator = accounts[5].address;
      const roster = [accounts[3].address, accounts[4].address];
      const cgId = await createCuratedCG(accounts[0], curator, 0n, roster);
      expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[0].address, curator, ...roster]);
    });

    it('does not list the curator argument when a PCA id is given, and checks no PCA', async () => {
      // An old client in PCA mode names the PCA's owner as curator. That
      // owner must not become a publisher; the creator and roster are listed.
      // A PCA id that does not exist, or whose owner differs, no longer reverts.
      const pcaOwner = accounts[0].address;
      const pcaAccountId = await createPCAAccount(accounts[0], '60000');
      const creator = accounts[6];
      const roster = [accounts[7].address];
      const cgId = await createCuratedCG(creator, pcaOwner, pcaAccountId, roster);
      expect(await Lists.getPublishers(cgId)).to.deep.equal([creator.address, ...roster]);
      expect((await Storage.getPublishPolicy(cgId)).publishAuthority).to.equal(pcaOwner);
      expect(await Storage.getPublishAuthorityAccountId(cgId)).to.equal(0);

      const cgId2 = await createCuratedCG(creator, accounts[5].address, 999n);
      expect(await Lists.getPublishers(cgId2)).to.deep.equal([creator.address]);
    });

    it('lists the sender once when the curator is the sender or is on the roster', async () => {
      const cgId = await createCuratedCG(accounts[0], accounts[0].address, 0n, [accounts[0].address]);
      expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[0].address]);
    });

    it('leaves the list of an open graph empty', async () => {
      const cgId = await createOpenCG(accounts[0]);
      expect(await Lists.getPublishers(cgId)).to.deep.equal([]);
    });

    it('reverts when the default list would exceed MAX_PUBLISHERS', async () => {
      const roster = Array.from({ length: 64 }, (_, i) => addressN(i + 1));
      await expect(createCuratedCG(accounts[0], accounts[0].address, 0n, roster))
        .to.be.revertedWithCustomError(Lists, 'TooManyPublishers')
        .withArgs(1n, 64n);
    });
  });

  // =========================================================================
  // createContextGraphWithPublishers
  // =========================================================================
  describe('createContextGraphWithPublishers', () => {
    it('lists exactly the given publishers; the creator is the owner and curator label only', async () => {
      const author = accounts[3].address;
      const roster = [accounts[4].address];
      await expect(
        Facade.connect(accounts[0]).createContextGraphWithPublishers({
          participantAgents: roster,
          publishers: [author],
          metadataBatchId: 7,
          accessPolicy: 1,
          publishPolicy: 0,
          sponsorAccountId: 0,
          nameHash: ethers.ZeroHash,
        }),
      )
        .to.emit(Storage, 'ContextGraphCreated')
        .withArgs(1n, accounts[0].address, ethers.ZeroHash, roster, 7, 1, 0, accounts[0].address, 0)
        .and.to.emit(Lists, 'ContextGraphPublisherAdded')
        .withArgs(1n, author);

      expect(await Lists.getPublishers(1)).to.deep.equal([author]);
      expect(await Facade.isAuthorizedAuthor(1, accounts[0].address)).to.equal(false);
      expect(await Facade.isAuthorizedAuthor(1, roster[0])).to.equal(false);
      expect(await Facade.isAuthorizedAuthor(1, author)).to.equal(true);
    });

    it('returns the new contextGraphId', async () => {
      const id = await Facade.connect(accounts[0]).createContextGraphWithPublishers.staticCall({
        participantAgents: [],
        publishers: [accounts[0].address],
        metadataBatchId: 0,
        accessPolicy: 0,
        publishPolicy: 0,
        sponsorAccountId: 0,
        nameHash: ethers.ZeroHash,
      });
      expect(id).to.equal(1n);
    });

    it('refuses a curated graph with an empty list', async () => {
      await expect(createWithPublishers(accounts[0], []))
        .to.be.revertedWithCustomError(Facade, 'EmptyPublisherList')
        .withArgs(0n);
    });

    it('creates an open graph with no curator label and keeps a list given for later', async () => {
      const cgId = await createWithPublishers(accounts[0], [accounts[3].address], { publishPolicy: 1 });
      expect((await Storage.getPublishPolicy(cgId)).publishAuthority).to.equal(ethers.ZeroAddress);
      expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[3].address]);
      // Open: every author passes, listed or not.
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[9].address)).to.equal(true);
      const openEmpty = await createWithPublishers(accounts[0], [], { publishPolicy: 1 });
      expect(await Lists.getPublishers(openEmpty)).to.deep.equal([]);
    });

    it('skips duplicates and rejects the zero address', async () => {
      const cgId = await createWithPublishers(accounts[0], [accounts[3].address, accounts[3].address]);
      expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[3].address]);
      await expect(createWithPublishers(accounts[0], [ethers.ZeroAddress])).to.be.revertedWithCustomError(
        Lists,
        'ZeroPublisher',
      );
    });

    it('refuses more than MAX_PUBLISHERS', async () => {
      const many = Array.from({ length: 65 }, (_, i) => addressN(i + 1));
      await expect(createWithPublishers(accounts[0], many)).to.be.revertedWithCustomError(Lists, 'TooManyPublishers');
    });

    it('stores account id 0 when a sponsor PCA is given', async () => {
      const pcaAccountId = await createPCAAccount(accounts[0], '60000');
      const cgId = await createWithPublishers(accounts[0], [accounts[3].address], { sponsorAccountId: pcaAccountId });
      expect(await Storage.getPublishAuthorityAccountId(cgId)).to.equal(0);
    });
  });

  // =========================================================================
  // isAuthorizedPublisher — the sender check (OT-RFC-76: any sender)
  // =========================================================================
  describe('isAuthorizedPublisher (sender)', () => {
    it('returns false for cgId == 0 and cgId > latest', async () => {
      expect(await Facade.isAuthorizedPublisher(0, accounts[0].address)).to.equal(false);
      await createOpenCG(accounts[0]);
      expect(await Facade.isAuthorizedPublisher(999, accounts[0].address)).to.equal(false);
    });

    it('returns false when the CG is deactivated, regardless of sender', async () => {
      const cgId = await createOpenCG(accounts[0]);
      await Storage.connect(storageOp).deactivateContextGraph(cgId);
      expect(await Facade.isAuthorizedPublisher(cgId, accounts[1].address)).to.equal(false);
    });

    it('open graph: any non-zero sender, never the zero address', async () => {
      const cgId = await createOpenCG(accounts[0]);
      expect(await Facade.isAuthorizedPublisher(cgId, accounts[1].address)).to.equal(true);
      expect(await Facade.isAuthorizedPublisher(cgId, ethers.ZeroAddress)).to.equal(false);
    });

    it('curated graph: any non-zero sender may send and pay, listed or not', async () => {
      const pcaAccountId = await createPCAAccount(accounts[0], '60000');
      await NFT.connect(accounts[0]).registerAgent(pcaAccountId, accounts[3].address);
      const cgId = await createWithPublishers(accounts[6], [accounts[7].address], { sponsorAccountId: pcaAccountId });
      for (const sender of [accounts[6], accounts[7], accounts[0], accounts[3], accounts[9]]) {
        expect(await Facade.isAuthorizedPublisher(cgId, sender.address)).to.equal(true);
      }
      expect(await Facade.isAuthorizedPublisher(cgId, ethers.ZeroAddress)).to.equal(false);
    });
  });

  // =========================================================================
  // isAuthorizedAuthor — the author check
  // =========================================================================
  describe('isAuthorizedAuthor', () => {
    it('returns false for unknown or deactivated graphs', async () => {
      expect(await Facade.isAuthorizedAuthor(0, accounts[0].address)).to.equal(false);
      const cgId = await createWithPublishers(accounts[0], [accounts[0].address]);
      expect(await Facade.isAuthorizedAuthor(cgId + 1n, accounts[0].address)).to.equal(false);
      await Storage.connect(storageOp).deactivateContextGraph(cgId);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[0].address)).to.equal(false);
    });

    it('open graph: any non-zero author', async () => {
      const cgId = await createOpenCG(accounts[0]);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[9].address)).to.equal(true);
      expect(await Facade.isAuthorizedAuthor(cgId, ethers.ZeroAddress)).to.equal(false);
    });

    it('curated graph: only listed authors; owner, curator, roster and PCA get nothing implicitly', async () => {
      const pcaOwner = accounts[0];
      const pcaAccountId = await createPCAAccount(pcaOwner, '60000');
      const pcaWallet = accounts[3];
      await NFT.connect(pcaOwner).registerAgent(pcaAccountId, pcaWallet.address);

      const owner = accounts[6];
      const roster = accounts[8].address;
      const author = accounts[7].address;
      const cgId = await createWithPublishers(owner, [author], { agents: [roster], sponsorAccountId: pcaAccountId });

      expect(await Facade.isAuthorizedAuthor(cgId, author)).to.equal(true);
      expect(await Facade.isAuthorizedAuthor(cgId, owner.address)).to.equal(false); // owner and curator label
      expect(await Facade.isAuthorizedAuthor(cgId, roster)).to.equal(false);
      expect(await Facade.isAuthorizedAuthor(cgId, pcaOwner.address)).to.equal(false);
      expect(await Facade.isAuthorizedAuthor(cgId, pcaWallet.address)).to.equal(false);
      expect(await Facade.isAuthorizedAuthor(cgId, ethers.ZeroAddress)).to.equal(false);
    });

    it('follows the list as the owner changes it', async () => {
      const cgId = await createWithPublishers(accounts[0], [accounts[0].address]);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[3].address)).to.equal(false);
      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[3].address)).to.equal(true);
      await Facade.connect(accounts[0]).removePublishers(cgId, [accounts[3].address]);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[3].address)).to.equal(false);
    });
  });

  // =========================================================================
  // Publisher list management (graph NFT holder only)
  // =========================================================================
  describe('addPublishers / removePublishers', () => {
    let cgId: bigint;

    beforeEach(async () => {
      cgId = await createWithPublishers(accounts[0], [accounts[0].address], { agents: [accounts[8].address] });
    });

    it('owner adds and removes publishers, with events from the list storage', async () => {
      await expect(Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address, accounts[4].address]))
        .to.emit(Lists, 'ContextGraphPublisherAdded')
        .withArgs(cgId, accounts[3].address)
        .and.to.emit(Lists, 'ContextGraphPublisherAdded')
        .withArgs(cgId, accounts[4].address);
      expect(await Facade.getPublishers(cgId)).to.deep.equal([
        accounts[0].address,
        accounts[3].address,
        accounts[4].address,
      ]);

      await expect(Facade.connect(accounts[0]).removePublishers(cgId, [accounts[0].address]))
        .to.emit(Lists, 'ContextGraphPublisherRemoved')
        .withArgs(cgId, accounts[0].address);
      expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[4].address, accounts[3].address]);
    });

    it('adding a listed key and removing an unlisted key are no-ops', async () => {
      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[0].address]);
      await Facade.connect(accounts[0]).removePublishers(cgId, [accounts[9].address]);
      expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[0].address]);
    });

    it('rejects the zero address and growth past the cap', async () => {
      await expect(Facade.connect(accounts[0]).addPublishers(cgId, [ethers.ZeroAddress])).to.be.revertedWithCustomError(
        Lists,
        'ZeroPublisher',
      );
      const fill = Array.from({ length: 63 }, (_, i) => addressN(i + 1));
      await Facade.connect(accounts[0]).addPublishers(cgId, fill);
      await expect(Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]))
        .to.be.revertedWithCustomError(Lists, 'TooManyPublishers')
        .withArgs(cgId, 64n);
    });

    it('only the graph owner may change the list: not the curator label, a roster member, a publisher or a stranger', async () => {
      // Rotate the curator label to someone else; it still grants nothing.
      await Facade.connect(accounts[0]).updatePublishAuthority(cgId, accounts[5].address, 0);
      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]);
      for (const caller of [accounts[5], accounts[8], accounts[3], accounts[9]]) {
        await expect(Facade.connect(caller).addPublishers(cgId, [caller.address]))
          .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
          .withArgs(cgId, caller.address);
        await expect(Facade.connect(caller).removePublishers(cgId, [accounts[0].address]))
          .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
          .withArgs(cgId, caller.address);
      }
    });

    it('an empty list freezes a curated graph', async () => {
      await Facade.connect(accounts[0]).removePublishers(cgId, [accounts[0].address]);
      expect(await Facade.getPublishers(cgId)).to.deep.equal([]);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[0].address)).to.equal(false);
      // Still a valid sender target; the author check refuses every KA.
      expect(await Facade.isAuthorizedPublisher(cgId, accounts[0].address)).to.equal(true);
    });
  });

  // =========================================================================
  // Graph NFT transfer (OT-RFC-76: lists stay, management moves)
  // =========================================================================
  describe('graph NFT transfer', () => {
    let alice: SignerWithAddress;
    let bob: SignerWithAddress;
    let cgId: bigint;

    beforeEach(async () => {
      alice = accounts[1];
      bob = accounts[2];
      cgId = await createWithPublishers(alice, [alice.address, accounts[3].address], { agents: [alice.address] });
      await Storage.connect(alice).transferFrom(alice.address, bob.address, cgId);
    });

    it('changes neither list', async () => {
      expect(await Facade.getPublishers(cgId)).to.deep.equal([alice.address, accounts[3].address]);
      expect(await Storage.getParticipantAgents(cgId)).to.deep.equal([alice.address]);
      // The previous owner keeps publishing until the new owner removes it,
      // and the new owner is not a publisher until it adds itself.
      expect(await Facade.isAuthorizedAuthor(cgId, alice.address)).to.equal(true);
      expect(await Facade.isAuthorizedAuthor(cgId, bob.address)).to.equal(false);
    });

    it('the new owner removes the previous owner from both lists and adds itself', async () => {
      await Facade.connect(bob).removePublishers(cgId, [alice.address]);
      await Facade.connect(bob).removeParticipantAgent(cgId, alice.address);
      await Facade.connect(bob).addPublishers(cgId, [bob.address]);
      expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[3].address, bob.address]);
      expect(await Storage.getParticipantAgents(cgId)).to.deep.equal([]);
      expect(await Facade.isAuthorizedAuthor(cgId, alice.address)).to.equal(false);
    });

    it('the previous owner can no longer change either list', async () => {
      await expect(Facade.connect(alice).addPublishers(cgId, [accounts[9].address]))
        .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
        .withArgs(cgId, alice.address);
      await expect(Facade.connect(alice).addParticipantAgent(cgId, accounts[9].address))
        .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
        .withArgs(cgId, alice.address);
    });
  });

  // =========================================================================
  // A PCA plays no part in any graph
  // =========================================================================
  describe('PCA ownership and wallets', () => {
    it('a PCA transfer, new wallets or cleared wallets change nothing on a sponsored graph', async () => {
      const pcaOwner = accounts[0];
      const pcaAccountId = await createPCAAccount(pcaOwner, '60000');
      await NFT.connect(pcaOwner).registerAgent(pcaAccountId, accounts[3].address);
      const cgId = await createWithPublishers(accounts[6], [accounts[7].address], { sponsorAccountId: pcaAccountId });

      await NFT.connect(pcaOwner).transferFrom(pcaOwner.address, accounts[5].address, pcaAccountId);
      await NFT.connect(accounts[5]).registerAgent(pcaAccountId, accounts[4].address);

      for (const who of [pcaOwner, accounts[5], accounts[3], accounts[4]]) {
        expect(await Facade.isAuthorizedAuthor(cgId, who.address)).to.equal(false);
        await expect(Facade.connect(who).addPublishers(cgId, [who.address])).to.be.revertedWithCustomError(
          Facade,
          'NotContextGraphOwner',
        );
        await expect(Facade.connect(who).addParticipantAgent(cgId, who.address)).to.be.revertedWithCustomError(
          Facade,
          'NotContextGraphOwner',
        );
      }
      expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[7].address]);
    });

    it('a pre-OT-RFC-76 PCA-curated graph gives the live PCA owner and its wallets nothing', async () => {
      // Model a legacy graph: created straight in storage with a PCA account id.
      const pcaOwner = accounts[0];
      const pcaAccountId = await createPCAAccount(pcaOwner, '60000');
      await NFT.connect(pcaOwner).registerAgent(pcaAccountId, accounts[3].address);
      await Storage.connect(storageOp).createContextGraph(
        accounts[6].address, [], 0, 0, 0, pcaOwner.address, pcaAccountId, ethers.ZeroHash,
      );
      const cgId = await Storage.getLatestContextGraphId();

      expect(await Facade.isAuthorizedAuthor(cgId, pcaOwner.address)).to.equal(false);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[3].address)).to.equal(false);
      await expect(Facade.connect(pcaOwner).addParticipantAgent(cgId, accounts[9].address))
        .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
        .withArgs(cgId, pcaOwner.address);
    });
  });

  // =========================================================================
  // Governance: updatePublishPolicy
  // =========================================================================
  describe('updatePublishPolicy', () => {
    let cgId: bigint;

    beforeEach(async () => {
      cgId = await createOpenCG(accounts[0]);
    });

    it('owner can switch open -> curated once the list is not empty', async () => {
      await expect(Facade.connect(accounts[0]).updatePublishPolicy(cgId, 0, accounts[5].address, 0))
        .to.be.revertedWithCustomError(Facade, 'EmptyPublisherList')
        .withArgs(cgId);

      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]);
      await expect(Facade.connect(accounts[0]).updatePublishPolicy(cgId, 0, accounts[5].address, 0))
        .to.emit(Storage, 'PublishPolicyUpdated')
        .withArgs(cgId, 0, accounts[5].address, 0);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[3].address)).to.equal(true);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[5].address)).to.equal(false);
    });

    it('refuses a PCA account id', async () => {
      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]);
      await expect(Facade.connect(accounts[0]).updatePublishPolicy(cgId, 0, accounts[0].address, 1))
        .to.be.revertedWithCustomError(Facade, 'InvalidContextGraphConfig')
        .withArgs('PCA curator removed');
    });

    it('owner can switch curated -> open, keeping the list for later', async () => {
      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]);
      await Facade.connect(accounts[0]).updatePublishPolicy(cgId, 0, accounts[0].address, 0);
      await Facade.connect(accounts[0]).updatePublishPolicy(cgId, 1, ethers.ZeroAddress, 0);
      const policy = await Storage.getPublishPolicy(cgId);
      expect(policy.publishPolicy).to.equal(1);
      expect(policy.publishAuthority).to.equal(ethers.ZeroAddress);
      expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[3].address]);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[9].address)).to.equal(true);
    });

    it('non-owner cannot call updatePublishPolicy (NotContextGraphOwner)', async () => {
      await expect(
        Facade.connect(accounts[5]).updatePublishPolicy(cgId, 0, accounts[5].address, 0),
      ).to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner');
    });

    it('reverts on open policy with non-zero authority (strict reject)', async () => {
      await expect(
        Facade.connect(accounts[0]).updatePublishPolicy(cgId, 1, accounts[5].address, 0),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('reverts on curated with zero authority', async () => {
      await Facade.connect(accounts[0]).addPublishers(cgId, [accounts[3].address]);
      await expect(
        Facade.connect(accounts[0]).updatePublishPolicy(cgId, 0, ethers.ZeroAddress, 0),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });
  });

  // =========================================================================
  // Governance: updatePublishAuthority (the curator label) + NFT auto-rotation
  // =========================================================================
  describe('updatePublishAuthority', () => {
    let cgId: bigint;

    beforeEach(async () => {
      cgId = await createCuratedCG(accounts[0], accounts[5].address);
    });

    it('owner rotates the label; the new curator gets no right and the list is untouched', async () => {
      const before = await Facade.getPublishers(cgId);
      await expect(Facade.connect(accounts[0]).updatePublishAuthority(cgId, accounts[6].address, 0))
        .to.emit(Storage, 'PublishAuthorityUpdated')
        .withArgs(cgId, accounts[6].address, 0);
      expect((await Storage.getPublishPolicy(cgId)).publishAuthority).to.equal(accounts[6].address);
      expect(await Facade.getPublishers(cgId)).to.deep.equal(before);
      expect(await Facade.isAuthorizedAuthor(cgId, accounts[6].address)).to.equal(false);
    });

    it('refuses a PCA account id', async () => {
      await expect(Facade.connect(accounts[0]).updatePublishAuthority(cgId, accounts[0].address, 1))
        .to.be.revertedWithCustomError(Facade, 'InvalidContextGraphConfig')
        .withArgs('PCA curator removed');
    });

    it('clears the PCA account id of a pre-OT-RFC-76 graph', async () => {
      await Storage.connect(storageOp).createContextGraph(
        accounts[0].address, [], 0, 0, 0, accounts[0].address, 5, ethers.ZeroHash,
      );
      const legacy = await Storage.getLatestContextGraphId();
      expect(await Storage.getPublishAuthorityAccountId(legacy)).to.equal(5);
      await Facade.connect(accounts[0]).updatePublishAuthority(legacy, accounts[0].address, 0);
      expect(await Storage.getPublishAuthorityAccountId(legacy)).to.equal(0);
    });

    it('non-owner cannot call updatePublishAuthority', async () => {
      await expect(
        Facade.connect(accounts[5]).updatePublishAuthority(cgId, accounts[6].address, 0),
      ).to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner');
    });

    it('reverts when setting zero authority on a curated CG', async () => {
      await expect(
        Facade.connect(accounts[0]).updatePublishAuthority(cgId, ethers.ZeroAddress, 0),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('storage auto-rotates the label on NFT transfer when the old owner was the curator', async () => {
      const own = await createCuratedCG(accounts[0], accounts[0].address);
      await Storage.connect(accounts[0]).transferFrom(accounts[0].address, accounts[7].address, own);
      expect((await Storage.getPublishPolicy(own)).publishAuthority).to.equal(accounts[7].address);
      // The label moved, the list did not.
      expect(await Facade.getPublishers(own)).to.deep.equal([accounts[0].address]);
    });

    it('does NOT auto-rotate when the curator is an external address', async () => {
      await Storage.connect(accounts[0]).transferFrom(accounts[0].address, accounts[7].address, cgId);
      expect((await Storage.getPublishPolicy(cgId)).publishAuthority).to.equal(accounts[5].address);
    });
  });

  // =========================================================================
  // Governance: the READ roster (owner only)
  // =========================================================================
  describe('addParticipantAgent / removeParticipantAgent', () => {
    let curator: SignerWithAddress;
    let cgId: bigint;
    let agent1: string;
    let agent2: string;
    let agent3: string;

    beforeEach(async () => {
      curator = accounts[5];
      cgId = await createCuratedCG(accounts[0], curator.address);
      agent1 = accounts[3].address;
      agent2 = accounts[4].address;
      agent3 = accounts[6].address;
    });

    it('owner can add participant agents, which do not become publishers', async () => {
      await expect(Facade.connect(accounts[0]).addParticipantAgent(cgId, agent1))
        .to.emit(Storage, 'AgentParticipantAdded')
        .withArgs(cgId, agent1);
      expect(await Storage.isParticipantAgent(cgId, agent1)).to.equal(true);
      expect(await Facade.isAuthorizedAuthor(cgId, agent1)).to.equal(false);
    });

    it('the curator can no longer add or remove (owner only)', async () => {
      await expect(Facade.connect(curator).addParticipantAgent(cgId, agent2))
        .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
        .withArgs(cgId, curator.address);
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent2);
      await expect(Facade.connect(curator).removeParticipantAgent(cgId, agent2))
        .to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner')
        .withArgs(cgId, curator.address);
    });

    it('stranger cannot add or remove', async () => {
      await expect(Facade.connect(accounts[9]).addParticipantAgent(cgId, agent1)).to.be.revertedWithCustomError(
        Facade,
        'NotContextGraphOwner',
      );
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent1);
      await expect(Facade.connect(accounts[9]).removeParticipantAgent(cgId, agent1)).to.be.revertedWithCustomError(
        Facade,
        'NotContextGraphOwner',
      );
    });

    it('reverts on duplicate agent', async () => {
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent1);
      await expect(Facade.connect(accounts[0]).addParticipantAgent(cgId, agent1)).to.be.revertedWithCustomError(
        Storage,
        'AgentParticipantAlreadyExists',
      );
    });

    it('reverts on zero agent', async () => {
      await expect(
        Facade.connect(accounts[0]).addParticipantAgent(cgId, ethers.ZeroAddress),
      ).to.be.revertedWithCustomError(Storage, 'InvalidContextGraphConfig');
    });

    it('owner can remove a participant agent', async () => {
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent1);
      await expect(Facade.connect(accounts[0]).removeParticipantAgent(cgId, agent1))
        .to.emit(Storage, 'AgentParticipantRemoved')
        .withArgs(cgId, agent1);
      expect(await Storage.isParticipantAgent(cgId, agent1)).to.equal(false);
    });

    it('remove reverts on nonexistent agent', async () => {
      await expect(
        Facade.connect(accounts[0]).removeParticipantAgent(cgId, agent1),
      ).to.be.revertedWithCustomError(Storage, 'AgentParticipantNotFound');
    });

    it('remove preserves insertion order', async () => {
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent1);
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent2);
      await Facade.connect(accounts[0]).addParticipantAgent(cgId, agent3);
      await Facade.connect(accounts[0]).removeParticipantAgent(cgId, agent2);
      expect(await Storage.getParticipantAgents(cgId)).to.deep.equal([agent1, agent3]);
    });
  });

  // =========================================================================
  // registerKnowledgeAsset — the author check at the binding
  // =========================================================================
  describe('registerKnowledgeAsset (author check)', () => {
    it('open graph: forwards any author and writes the reverse + forward mappings', async () => {
      await createOpenCG(accounts[0]);
      const kaId = kaIdFor(accounts[9].address, 1n);
      await expect(Facade.connect(storageOp).registerKnowledgeAsset(1, kaId))
        .to.emit(Storage, 'KnowledgeAssetRegisteredToContextGraph')
        .withArgs(1, kaId);
      expect(await Storage.kaToContextGraph(kaId)).to.equal(1);
      expect(await Storage.getContextGraphKaList(1)).to.deep.equal([kaId]);
      expect(await Storage.getContextGraphKaCount(1)).to.equal(1);
    });

    it('curated graph: binds a KA of a listed author', async () => {
      const author = accounts[3].address;
      const cgId = await createWithPublishers(accounts[0], [author]);
      const kaId = kaIdFor(author, 7n);
      await expect(Facade.connect(storageOp).registerKnowledgeAsset(cgId, kaId))
        .to.emit(Storage, 'KnowledgeAssetRegisteredToContextGraph')
        .withArgs(cgId, kaId);
    });

    it('curated graph: refuses a KA whose author is not listed, the owner included', async () => {
      const cgId = await createWithPublishers(accounts[0], [accounts[3].address], { agents: [accounts[4].address] });
      for (const author of [accounts[0].address, accounts[4].address, accounts[9].address]) {
        await expect(Facade.connect(storageOp).registerKnowledgeAsset(cgId, kaIdFor(author, 1n)))
          .to.be.revertedWithCustomError(Facade, 'AuthorNotContextGraphPublisher')
          .withArgs(cgId, author);
      }
    });

    it('reverts when caller is not a Hub contract (facade-level gate)', async () => {
      await createOpenCG(accounts[0]);
      await expect(Facade.connect(accounts[5]).registerKnowledgeAsset(1, 100)).to.be.revertedWithCustomError(
        HubContract,
        'UnauthorizedAccess',
      );
    });

    it('surfaces storage-level KnowledgeAssetAlreadyRegisteredToContextGraph on double register', async () => {
      await createOpenCG(accounts[0]);
      await Facade.connect(storageOp).registerKnowledgeAsset(1, 100);
      await createOpenCG(accounts[0]);
      await expect(Facade.connect(storageOp).registerKnowledgeAsset(2, 100)).to.be.revertedWithCustomError(
        Storage,
        'KnowledgeAssetAlreadyRegisteredToContextGraph',
      );
    });

    it('surfaces storage-level ContextGraphNotActive on an inactive open target', async () => {
      await createOpenCG(accounts[0]);
      await Storage.connect(storageOp).deactivateContextGraph(1);
      await expect(Facade.connect(storageOp).registerKnowledgeAsset(1, 100)).to.be.revertedWithCustomError(
        Storage,
        'ContextGraphNotActive',
      );
    });
  });

  // =========================================================================
  // Graphs that existed before OT-RFC-76: the fallback until a graph's list is
  // written, the owner's first change, and the Hub's batched fill
  // =========================================================================
  describe('graphs from before OT-RFC-76', () => {
    // Graphs created straight in storage model the ones made by the 10.0.4
    // facade: they have no publisher list yet.
    async function legacyGraph(
      owner: string,
      agents: string[],
      publishPolicy: number,
      authority: string,
      accountId: bigint = 0n,
    ): Promise<bigint> {
      await Storage.connect(storageOp).createContextGraph(
        owner, agents, 0, 0, publishPolicy, authority, accountId, ethers.ZeroHash,
      );
      return Storage.getLatestContextGraphId();
    }

    /** The Hub owner (accounts[0]) runs a fill batch. */
    const fill = (fromId: bigint | number, toId: bigint | number) =>
      Facade.connect(accounts[0]).fillExistingGraphPublishers(fromId, toId);

    describe('before its list is written', () => {
      it('accepts its owner and roster as authors and no one else; a PCA gets nothing', async () => {
        const pcaOwner = accounts[0];
        const pcaAccountId = await createPCAAccount(pcaOwner, '60000');
        await NFT.connect(pcaOwner).registerAgent(pcaAccountId, accounts[3].address);
        const owner = accounts[2].address;
        const roster = [accounts[4].address, accounts[5].address];
        const cgId = await legacyGraph(owner, roster, 0, pcaOwner.address, pcaAccountId);

        expect(await Lists.hasList(cgId)).to.equal(false);
        expect(await Lists.getPublishers(cgId)).to.deep.equal([]);
        expect(await Facade.getPublishers(cgId)).to.deep.equal([owner, ...roster]);
        for (const author of [owner, ...roster]) {
          expect(await Facade.isAuthorizedAuthor(cgId, author)).to.equal(true);
        }
        for (const author of [pcaOwner.address, accounts[3].address, accounts[9].address, ethers.ZeroAddress]) {
          expect(await Facade.isAuthorizedAuthor(cgId, author)).to.equal(false);
        }

        const kaId = kaIdFor(accounts[4].address, 1n);
        await expect(Facade.connect(storageOp).registerKnowledgeAsset(cgId, kaId))
          .to.emit(Storage, 'KnowledgeAssetRegisteredToContextGraph')
          .withArgs(cgId, kaId);
        for (const author of [pcaOwner.address, accounts[3].address]) {
          await expect(Facade.connect(storageOp).registerKnowledgeAsset(cgId, kaIdFor(author, 2n)))
            .to.be.revertedWithCustomError(Facade, 'AuthorNotContextGraphPublisher')
            .withArgs(cgId, author);
        }
        // A publish reads the list; it never writes it.
        expect(await Lists.hasList(cgId)).to.equal(false);
      });

      it('shows the list the fill writes: owner first and once, then the roster in order, up to the cap', async () => {
        const small = await legacyGraph(
          accounts[1].address,
          [accounts[3].address, accounts[1].address, accounts[4].address],
          0,
          accounts[1].address,
        );
        // 70 roster entries with the owner among them: 69 others, room for 63.
        const others = Array.from({ length: 69 }, (_, i) => addressN(i + 1));
        const large = await legacyGraph(
          accounts[2].address,
          [...others.slice(0, 35), accounts[2].address, ...others.slice(35)],
          0,
          accounts[2].address,
        );

        const shownSmall = [...(await Facade.getPublishers(small))];
        const shownLarge = [...(await Facade.getPublishers(large))];
        expect(shownSmall).to.deep.equal([accounts[1].address, accounts[3].address, accounts[4].address]);
        expect(shownLarge).to.deep.equal([accounts[2].address, ...others.slice(0, 63)]);
        expect(await Facade.isAuthorizedAuthor(large, others[62])).to.equal(true);
        expect(await Facade.isAuthorizedAuthor(large, others[63])).to.equal(false);

        await expect(fill(small, large)).to.emit(Facade, 'ExistingGraphPublisherFillTruncated').withArgs(large);
        expect(await Lists.getPublishers(small)).to.deep.equal(shownSmall);
        expect(await Lists.getPublishers(large)).to.deep.equal(shownLarge);
        expect(await Facade.isAuthorizedAuthor(large, others[63])).to.equal(false);
      });

      it('is written first by each of its owner’s changes, so a roster change never changes who may publish', async () => {
        const owner = accounts[1];
        const [a, b, c] = [accounts[3].address, accounts[4].address, accounts[6].address];
        const cases: { change: (cgId: bigint) => Promise<unknown>; list: string[] }[] = [
          { change: (id) => Facade.connect(owner).addPublishers(id, [c]), list: [owner.address, a, b, c] },
          { change: (id) => Facade.connect(owner).removePublishers(id, [a]), list: [owner.address, b] },
          { change: (id) => Facade.connect(owner).addParticipantAgent(id, c), list: [owner.address, a, b] },
          { change: (id) => Facade.connect(owner).removeParticipantAgent(id, a), list: [owner.address, a, b] },
          {
            change: (id) => Facade.connect(owner).updatePublishPolicy(id, 0, accounts[8].address, 0),
            list: [owner.address, a, b],
          },
          {
            change: (id) => Facade.connect(owner).updatePublishPolicy(id, 1, ethers.ZeroAddress, 0),
            list: [owner.address, a, b],
          },
        ];
        const ids: bigint[] = [];
        for (const { change, list } of cases) {
          const cgId = await legacyGraph(owner.address, [a, b], 0, owner.address);
          ids.push(cgId);
          await expect(change(cgId)).to.emit(Lists, 'ContextGraphPublisherAdded').withArgs(cgId, owner.address);
          expect(await Lists.hasList(cgId)).to.equal(true);
          expect(await Lists.getPublishers(cgId)).to.deep.equal(list);
        }
        // Roster changes after the write: the new member is not a publisher,
        // the removed one still is.
        expect(await Facade.isAuthorizedAuthor(ids[2], c)).to.equal(false);
        expect(await Facade.isAuthorizedAuthor(ids[3], a)).to.equal(true);
        // Switched to open and back, the written list is what counts.
        await Facade.connect(owner).updatePublishPolicy(ids[5], 0, owner.address, 0);
        expect(await Facade.getPublishers(ids[5])).to.deep.equal([owner.address, a, b]);

        // The curator label grants nothing, so changing it writes nothing.
        const labelled = await legacyGraph(owner.address, [a], 0, owner.address);
        await Facade.connect(owner).updatePublishAuthority(labelled, accounts[8].address, 0);
        expect(await Lists.hasList(labelled)).to.equal(false);
        expect(await Facade.isAuthorizedAuthor(labelled, accounts[8].address)).to.equal(false);
      });

      it('moves its implicit right with the graph NFT; once written, a transfer changes nothing', async () => {
        const cgId = await legacyGraph(accounts[1].address, [accounts[3].address], 0, accounts[1].address);
        await Storage.connect(accounts[1]).transferFrom(accounts[1].address, accounts[7].address, cgId);

        expect(await Facade.isAuthorizedAuthor(cgId, accounts[1].address)).to.equal(false);
        expect(await Facade.isAuthorizedAuthor(cgId, accounts[7].address)).to.equal(true);
        expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[7].address, accounts[3].address]);

        // The new owner may drop the old roster's right; the old owner may change nothing.
        await expect(
          Facade.connect(accounts[1]).addPublishers(cgId, [accounts[1].address]),
        ).to.be.revertedWithCustomError(Facade, 'NotContextGraphOwner');
        await Facade.connect(accounts[7]).removePublishers(cgId, [accounts[3].address]);
        expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[7].address]);

        await Storage.connect(accounts[7]).transferFrom(accounts[7].address, accounts[1].address, cgId);
        expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[7].address]);
        expect(await Facade.isAuthorizedAuthor(cgId, accounts[1].address)).to.equal(false);
      });

      it('emptied by its owner, it stays frozen: the fallback does not come back', async () => {
        const cgId = await legacyGraph(accounts[1].address, [accounts[3].address], 0, accounts[1].address);
        await Facade.connect(accounts[1]).removePublishers(cgId, [accounts[1].address, accounts[3].address]);
        expect(await Lists.hasList(cgId)).to.equal(true);
        expect(await Facade.getPublishers(cgId)).to.deep.equal([]);
        for (const author of [accounts[1].address, accounts[3].address]) {
          expect(await Facade.isAuthorizedAuthor(cgId, author)).to.equal(false);
          await expect(Facade.connect(storageOp).registerKnowledgeAsset(cgId, kaIdFor(author, 1n)))
            .to.be.revertedWithCustomError(Facade, 'AuthorNotContextGraphPublisher')
            .withArgs(cgId, author);
        }
        // The fill skips it, and the owner's next change adds only what it names.
        await expect(fill(cgId, cgId)).not.to.emit(Lists, 'ContextGraphPublisherAdded');
        await Facade.connect(accounts[1]).addPublishers(cgId, [accounts[3].address]);
        expect(await Facade.getPublishers(cgId)).to.deep.equal([accounts[3].address]);
      });

      it('an unknown id has no list and accepts no author', async () => {
        await legacyGraph(accounts[1].address, [], 0, accounts[1].address);
        for (const id of [0n, 999n]) {
          expect(await Facade.getPublishers(id)).to.deep.equal([]);
          expect(await Facade.isAuthorizedAuthor(id, accounts[1].address)).to.equal(false);
        }
        await expect(Facade.connect(storageOp).registerKnowledgeAsset(999, kaIdFor(accounts[1].address, 1n)))
          .to.be.revertedWithCustomError(Facade, 'AuthorNotContextGraphPublisher')
          .withArgs(999, accounts[1].address);
        // The fill stops at the latest id.
        await fill(0, 999);
        expect(await Lists.hasList(1)).to.equal(true);
        expect(await Lists.hasList(999)).to.equal(false);
      });
    });

    describe('the Hub fill', () => {
      it('lists each curated graph’s owner and roster, skips open graphs, and gives a PCA nothing', async () => {
        const pcaOwner = accounts[0];
        const pcaAccountId = await createPCAAccount(pcaOwner, '60000');
        await NFT.connect(pcaOwner).registerAgent(pcaAccountId, accounts[3].address);

        const eoa = await legacyGraph(accounts[1].address, [accounts[1].address], 0, accounts[1].address);
        const pca = await legacyGraph(accounts[2].address, [accounts[4].address], 0, pcaOwner.address, pcaAccountId);
        const open = await legacyGraph(accounts[5].address, [accounts[6].address], 1, ethers.ZeroAddress);
        const noRoster = await legacyGraph(accounts[7].address, [], 0, accounts[8].address);

        await expect(fill(1, 100)).to.emit(Lists, 'ContextGraphPublisherAdded').withArgs(pca, accounts[4].address);

        expect(await Lists.getPublishers(eoa)).to.deep.equal([accounts[1].address]);
        expect(await Lists.getPublishers(pca)).to.deep.equal([accounts[2].address, accounts[4].address]);
        expect(await Lists.hasList(open)).to.equal(false);
        expect(await Facade.getPublishers(open)).to.deep.equal([]);
        // The curator label of a graph whose curator is not its owner is not listed.
        expect(await Lists.getPublishers(noRoster)).to.deep.equal([accounts[7].address]);
        expect(await Facade.isAuthorizedAuthor(pca, pcaOwner.address)).to.equal(false);
        expect(await Facade.isAuthorizedAuthor(pca, accounts[3].address)).to.equal(false);
      });

      it('works through Hub.forwardCall, as the batches after the switch run it', async () => {
        const cgId = await legacyGraph(accounts[1].address, [], 0, accounts[1].address);
        const data = Facade.interface.encodeFunctionData('fillExistingGraphPublishers', [1, cgId]);
        await HubContract.forwardCall(await Facade.getAddress(), data);
        expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[1].address]);
      });

      it('runs in batches that may repeat or overlap, and never undoes an owner’s change', async () => {
        const g1 = await legacyGraph(accounts[1].address, [accounts[3].address], 0, accounts[1].address);
        const g2 = await legacyGraph(accounts[2].address, [accounts[4].address], 0, accounts[2].address);
        const g3 = await legacyGraph(accounts[5].address, [accounts[6].address], 0, accounts[5].address);
        const open = await legacyGraph(accounts[7].address, [accounts[8].address], 1, ethers.ZeroAddress);
        const fresh = await createWithPublishers(accounts[0], [accounts[9].address], { agents: [accounts[10].address] });

        // g3's owner drops its roster member before its batch runs.
        await Facade.connect(accounts[5]).removePublishers(g3, [accounts[6].address]);

        await fill(g1, g1);
        await expect(fill(g1, g1)).not.to.emit(Lists, 'ContextGraphPublisherAdded');
        await expect(fill(g1, fresh + 10n))
          .to.emit(Lists, 'ContextGraphPublisherAdded')
          .withArgs(g2, accounts[4].address);

        expect(await Lists.getPublishers(g1)).to.deep.equal([accounts[1].address, accounts[3].address]);
        expect(await Lists.getPublishers(g2)).to.deep.equal([accounts[2].address, accounts[4].address]);
        expect(await Lists.getPublishers(g3)).to.deep.equal([accounts[5].address]);
        expect(await Lists.hasList(open)).to.equal(false);
        expect(await Lists.getPublishers(fresh)).to.deep.equal([accounts[9].address]);
        // Nothing left: one more pass over everything writes nothing.
        await expect(fill(1, fresh)).not.to.emit(Lists, 'ContextGraphPublisherAdded');
      });

      it('adds audited extras after the graph’s own list, and refuses bad input', async () => {
        const cgId = await legacyGraph(accounts[1].address, [], 0, accounts[1].address);
        await Facade.connect(accounts[0]).addExistingGraphPublishers([cgId], [accounts[9].address]);
        expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[1].address, accounts[9].address]);

        await expect(Facade.connect(accounts[0]).addExistingGraphPublishers([cgId], []))
          .to.be.revertedWithCustomError(Facade, 'InvalidContextGraphConfig')
          .withArgs('length mismatch');
        await expect(Facade.connect(accounts[0]).addExistingGraphPublishers([cgId + 1n], [accounts[9].address]))
          .to.be.revertedWithCustomError(Facade, 'InvalidContextGraphConfig')
          .withArgs('unknown context graph');
      });

      it('restricts audited extras to unwritten legacy curated graphs even before fill closure', async () => {
        const a = await legacyGraph(accounts[1].address, [], 0, accounts[1].address);
        const b = await legacyGraph(accounts[2].address, [], 0, accounts[2].address);
        const open = await legacyGraph(accounts[3].address, [], 1, ethers.ZeroAddress);
        const fresh = await createWithPublishers(accounts[0], [accounts[4].address]);
        const extras = (ids: bigint[]) => Facade.connect(accounts[0]).addExistingGraphPublishers(
          ids, ids.map((_, i) => accounts[5 + i].address),
        );
        for (const id of [open, fresh]) {
          await expect(extras([a, id])).to.be.revertedWithCustomError(Facade, 'InvalidContextGraphConfig')
            .withArgs('not an unwritten legacy graph');
          expect(await Lists.hasList(a)).to.equal(false);
        }
        expect(await Lists.getPublishers(fresh)).to.deep.equal([accounts[4].address]);
        await extras([a, b, a]);
        expect(await Lists.getPublishers(a)).to.deep.equal([accounts[1].address, accounts[5].address, accounts[7].address]);
        await Facade.connect(accounts[1]).removePublishers(a, [accounts[5].address]);
        await expect(extras([a])).to.be.revertedWithCustomError(Facade, 'InvalidContextGraphConfig')
          .withArgs('not an unwritten legacy graph');
        expect(await Facade.isAuthorizedAuthor(a, accounts[5].address)).to.equal(false);
      });

      it('closes for good; a graph still without a list keeps the fallback until its owner’s first change', async () => {
        const cgId = await legacyGraph(accounts[1].address, [], 0, accounts[1].address);
        await expect(Facade.connect(accounts[0]).closeExistingGraphFill()).to.emit(Lists, 'ExistingGraphFillClosed');
        await expect(fill(1, cgId)).to.be.revertedWithCustomError(Facade, 'ExistingGraphFillClosed');
        await expect(
          Facade.connect(accounts[0]).addExistingGraphPublishers([cgId], [accounts[9].address]),
        ).to.be.revertedWithCustomError(Facade, 'ExistingGraphFillClosed');
        await expect(Facade.connect(accounts[0]).closeExistingGraphFill()).to.be.revertedWithCustomError(
          Lists,
          'ExistingGraphFillAlreadyClosed',
        );

        expect(await Lists.hasList(cgId)).to.equal(false);
        expect(await Facade.isAuthorizedAuthor(cgId, accounts[1].address)).to.equal(true);
        await Facade.connect(accounts[1]).addPublishers(cgId, [accounts[2].address]);
        expect(await Lists.getPublishers(cgId)).to.deep.equal([accounts[1].address, accounts[2].address]);
      });

      it('is Hub only: graph owners and strangers cannot run it', async () => {
        const cgId = await legacyGraph(accounts[1].address, [], 0, accounts[1].address);
        for (const caller of [accounts[1], accounts[9]]) {
          await expect(Facade.connect(caller).fillExistingGraphPublishers(1, cgId)).to.be.revertedWithCustomError(
            HubContract,
            'UnauthorizedAccess',
          );
          await expect(
            Facade.connect(caller).addExistingGraphPublishers([cgId], [caller.address]),
          ).to.be.revertedWithCustomError(HubContract, 'UnauthorizedAccess');
          await expect(Facade.connect(caller).closeExistingGraphFill()).to.be.revertedWithCustomError(
            HubContract,
            'UnauthorizedAccess',
          );
        }
      });
    });
  });

  // =========================================================================
  // Removed surface
  // =========================================================================
  describe('removed surface', () => {
    it('facade exposes no signature-verification methods (H5, Phase 0b)', async () => {
      const fnNames = new Set(
        Facade.interface.fragments
          .filter((f) => f.type === 'function')
          .map((f) => (f as ethers.FunctionFragment).name),
      );
      expect(fnNames.has('verifyTripleInclusion')).to.equal(false);
      expect(fnNames.has('verifyBatchInclusion')).to.equal(false);
      expect(fnNames.has('addBatchToContextGraph')).to.equal(false);
    });

    it('facade has no PCA curator errors any more (OT-RFC-76)', async () => {
      const errorNames = new Set(
        Facade.interface.fragments.filter((f) => f.type === 'error').map((f) => (f as ethers.ErrorFragment).name),
      );
      for (const gone of ['PCANotResolvable', 'PCAAccountDoesNotExist', 'PCAAuthorityMismatch', 'NotContextGraphOwnerOrAuthority']) {
        expect(errorNames.has(gone)).to.equal(false);
      }
      expect(await Facade.version()).to.equal('10.1.0');
    });
  });
});
