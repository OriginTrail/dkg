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
import { runFillBatches } from '../../utils/context-graph-publisher-fill';

// OT-RFC-76 gas figures. NOT a correctness gate: it prints the numbers the RFC
// quotes (§10) and asserts loose ceilings.
//   - the fill over a Base-shaped set of graphs (48 graphs: 13 open, 35
//     curated, 7 of them with one roster key besides the owner) in one batch,
//     sent through Hub.forwardCall as the batches after the switch are;
//   - the review's worst case: 12 graphs of 64 entries, filled in batches
//     under the gas limit, every list complete;
//   - the author check in registerKnowledgeAsset (curated vs open graph, and
//     a graph whose list is not written yet);
//   - the owner's first change to a graph from before OT-RFC-76;
//   - the sender check (isAuthorizedPublisher), which no longer reads any PCA;
//   - list management.
// Under coverage instrumentation gas figures are inflated, so the ceilings are
// asserted only in plain runs; the suite itself always runs.
const underCoverage = process.argv.some((a) => a.includes('coverage'));
describe('@gas OT-RFC-76 publisher lists', () => {
  let accounts: SignerWithAddress[];
  let Facade: ContextGraphs;
  let Storage: ContextGraphStorage;
  let Lists: ContextGraphPublisherStorage;
  let NFT: DKGPublishingConvictionNFT;
  let TokenContract: Token;
  let HubContract: Hub;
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
    await HubContract.setContractAddress('TestContextGraphStorageOperator', signers[19].address);
    return {
      signers,
      HubContract,
      Facade: await hre.ethers.getContract<ContextGraphs>('ContextGraphs'),
      Storage: await hre.ethers.getContract<ContextGraphStorage>('ContextGraphStorage'),
      Lists: await hre.ethers.getContract<ContextGraphPublisherStorage>('ContextGraphPublisherStorage'),
      NFT: await hre.ethers.getContract<DKGPublishingConvictionNFT>('DKGPublishingConvictionNFT'),
      TokenContract: await hre.ethers.getContract<Token>('Token'),
    };
  }

  beforeEach(async () => {
    // Fresh in-memory deployments record, as the other gas suites do, so this
    // suite's partial fixture cannot leak recorded addresses into later suites.
    hre.helpers.resetDeploymentsJson();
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

  const addressN = (i: number) => ethers.getAddress('0x' + (0x1000 + i).toString(16).padStart(40, '0'));
  const kaIdFor = (author: string, num: bigint) => (BigInt(author) << 96n) | num;

  it('prints the costs of a one-batch fill, the two checks and list management', async () => {
    // A Base-shaped set of graphs as the 10.0.4 facade left them (no lists).
    let rosterExtras = 0;
    for (let i = 0; i < 48; i++) {
      const owner = addressN(i);
      const open = i % 4 === 3 && i < 52; // 12 of 48 open, plus one below
      const curated = !(open || i === 0);
      const roster = curated && rosterExtras < 7 && i % 5 === 0 ? [addressN(100 + i)] : [];
      if (roster.length) rosterExtras += 1;
      await Storage.connect(storageOp).createContextGraph(
        owner, roster, 0, 0, curated ? 0 : 1, curated ? owner : ethers.ZeroAddress, 0, ethers.ZeroHash,
      );
    }
    const fillData = Facade.interface.encodeFunctionData('fillExistingGraphPublishers', [1, ethers.MaxUint256]);
    const fillReceipt = await (await HubContract.forwardCall(await Facade.getAddress(), fillData)).wait();
    const closeReceipt = await (
      await HubContract.forwardCall(await Facade.getAddress(), Facade.interface.encodeFunctionData('closeExistingGraphFill'))
    ).wait();

    // The author check: register a KA into a curated graph (listed author)
    // against an open graph (no check).
    const author = accounts[3].address;
    const curated = await (async () => {
      await Facade.connect(accounts[1]).createContextGraphWithPublishers({
        participantAgents: [], publishers: [author], metadataBatchId: 0, accessPolicy: 0, publishPolicy: 0,
        sponsorAccountId: 0, nameHash: ethers.ZeroHash,
      });
      return Storage.getLatestContextGraphId();
    })();
    await Facade.connect(accounts[1]).createContextGraph([], 0, 0, 1, ethers.ZeroAddress, 0, ethers.ZeroHash);
    const open = await Storage.getLatestContextGraphId();
    const regCurated = await (await Facade.connect(storageOp).registerKnowledgeAsset(curated, kaIdFor(author, 1n))).wait();
    const regOpen = await (await Facade.connect(storageOp).registerKnowledgeAsset(open, kaIdFor(author, 2n))).wait();

    const senderCheck = await Facade.isAuthorizedPublisher.estimateGas(curated, accounts[5].address);
    const authorCheck = await Facade.isAuthorizedAuthor.estimateGas(curated, author);

    const add1 = await (await Facade.connect(accounts[1]).addPublishers(curated, [accounts[4].address])).wait();
    const add2 = await (await Facade.connect(accounts[1]).addPublishers(curated, [accounts[5].address])).wait();
    const remove = await (await Facade.connect(accounts[1]).removePublishers(curated, [accounts[4].address])).wait();

    const rows = {
      'fill: 48 graphs (35 curated, 42 entries), one batch via Hub.forwardCall': fillReceipt!.gasUsed,
      'close the fill': closeReceipt!.gasUsed,
      'registerKnowledgeAsset into a curated graph (author check)': regCurated!.gasUsed,
      'registerKnowledgeAsset into an open graph': regOpen!.gasUsed,
      'isAuthorizedPublisher, estimate (incl. 21k base)': senderCheck,
      'isAuthorizedAuthor, estimate (incl. 21k base)': authorCheck,
      'addPublishers, 1st extra entry': add1!.gasUsed,
      'addPublishers, next entry': add2!.gasUsed,
      'removePublishers, one entry': remove!.gasUsed,
    };
    // eslint-disable-next-line no-console
    console.table(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, Number(v)])));

    const curatedCount = (await Promise.all(
      Array.from({ length: 48 }, (_, i) => Storage.getPublishPolicy(i + 1)),
    )).filter((p) => p.publishPolicy === 0n).length;
    expect(curatedCount).to.equal(35);
    expect(regCurated!.gasUsed).to.be.greaterThan(regOpen!.gasUsed);
    const ceilings: [bigint, bigint][] = [
      [fillReceipt!.gasUsed, 6_000_000n],
      [regCurated!.gasUsed - regOpen!.gasUsed, 15_000n],
      [senderCheck, 40_000n],
    ];
    for (const [measured, ceiling] of ceilings) {
      expect(underCoverage || measured < ceiling, `${measured} under ${ceiling}`).to.equal(true);
    }
  });

  /** A real PCA with its own wallets: the facade must give neither any right. */
  async function createPCAAccount(funder: SignerWithAddress, wallets: string[]): Promise<bigint> {
    const amount = ethers.parseEther('60000');
    await TokenContract.connect(funder).approve(await NFT.getAddress(), amount);
    await (await NFT.connect(funder).createAccount(amount, 0)).wait();
    const accountId = await NFT.tokenOfOwnerByIndex(funder.address, (await NFT.balanceOf(funder.address)) - 1n);
    for (const w of wallets) await NFT.connect(funder).registerAgent(accountId, w);
    return accountId;
  }

  it('fills 12 graphs of 64 entries in batches under the gas limit, and every list is complete', async () => {
    // The review's worst case: twelve curated graphs as the 10.0.4 facade left
    // them, each with its owner and 63 distinct roster keys, curated by a PCA
    // that has its own wallets. Under coverage instrumentation the full case
    // runs Node out of memory, so it runs smaller there (two graphs, one per
    // batch, members sampled); its gas ceilings are checked in plain runs only.
    const graphCount = underCoverage ? 2 : 12;
    const pcaOwner = accounts[0];
    const pcaWallets = [accounts[5].address, accounts[6].address, accounts[7].address];
    const outsiders = [pcaOwner.address, ...pcaWallets];
    const pcaAccountId = await createPCAAccount(pcaOwner, pcaWallets);
    const graphs: { id: bigint; members: string[] }[] = [];
    for (let g = 0; g < graphCount; g++) {
      const members = Array.from({ length: 64 }, (_, i) => addressN(20_000 + g * 64 + i));
      await Storage.connect(storageOp).createContextGraph(
        members[0], members.slice(1), 0, 0, 0, pcaOwner.address, pcaAccountId, ethers.ZeroHash,
      );
      graphs.push({ id: await Storage.getLatestContextGraphId(), members });
    }

    // Before its batch, each graph accepts exactly its owner and roster.
    for (const { id, members } of graphs) {
      expect(await Lists.hasList(id)).to.equal(false);
      const sample = underCoverage ? [members[0], members[63]] : members;
      for (const member of sample) expect(await Facade.isAuthorizedAuthor(id, member)).to.equal(true);
      for (const outsider of outsiders) expect(await Facade.isAuthorizedAuthor(id, outsider)).to.equal(false);
    }

    // The batches, as scripts/fill-context-graph-publishers.ts sends them.
    const hubAddress = await HubContract.getAddress();
    const facadeAddress = await Facade.getAddress();
    const hubOwner = await HubContract.owner();
    const fillData = (from: bigint, to: bigint) =>
      Facade.interface.encodeFunctionData('fillExistingGraphPublishers', [from, to]);
    const maxGas = underCoverage ? 29_000_000n : 12_000_000n;
    const used: bigint[] = [];
    const ranges = await runFillBatches(
      graphs.map((g) => g.id),
      {
        batchSize: underCoverage ? 1 : 25,
        maxGas,
        estimate: (from, to) =>
          hre.ethers.provider.estimateGas({
            from: hubOwner,
            to: hubAddress,
            data: HubContract.interface.encodeFunctionData('forwardCall', [facadeAddress, fillData(from, to)]),
          }),
        send: async (from, to, gas) => {
          // A margin over the estimate, as an operator would send it; under
          // coverage, where gas is inflated, let the node pick the limit.
          const overrides = underCoverage ? {} : { gasLimit: (gas * 11n) / 10n };
          const tx = await HubContract.forwardCall(facadeAddress, fillData(from, to), overrides);
          used.push((await tx.wait())!.gasUsed);
        },
      },
    );

    for (const { id, members } of graphs) {
      expect(await Lists.hasList(id)).to.equal(true);
      expect(await Lists.getPublishers(id)).to.deep.equal(members);
      for (const outsider of outsiders) expect(await Facade.isAuthorizedAuthor(id, outsider)).to.equal(false);
    }
    // Nothing is left without a list, so the fill can be closed.
    await HubContract.forwardCall(facadeAddress, Facade.interface.encodeFunctionData('closeExistingGraphFill'));
    expect(await Lists.existingGraphFillClosed()).to.equal(true);

    // A 13th such graph measures one graph alone: a publish before its list
    // is written (the author last in line), its owner's first change (writes
    // the 64 entries, then removes one), and a publish after. Its first KA,
    // which also starts its KA lists, is left out of the comparison.
    const owner = accounts[8];
    const roster = Array.from({ length: 63 }, (_, i) => addressN(30_000 + i));
    await Storage.connect(storageOp).createContextGraph(
      owner.address, roster, 0, 0, 0, owner.address, 0, ethers.ZeroHash,
    );
    const single = await Storage.getLatestContextGraphId();
    await Facade.connect(storageOp).registerKnowledgeAsset(single, kaIdFor(owner.address, 1n));
    const authorCheckUnwritten = await Facade.isAuthorizedAuthor.estimateGas(single, roster[62]);
    const regUnwritten = await (
      await Facade.connect(storageOp).registerKnowledgeAsset(single, kaIdFor(roster[62], 2n))
    ).wait();
    const firstChange = await (await Facade.connect(owner).removePublishers(single, [roster[0]])).wait();
    const regWritten = await (
      await Facade.connect(storageOp).registerKnowledgeAsset(single, kaIdFor(roster[61], 3n))
    ).wait();
    expect(await Lists.publisherCount(single)).to.equal(63n);

    const rows = {
      [`fill: ${graphCount} graphs x 64 entries, batches`]: ranges.length,
      'fill: largest batch': used.reduce((a, b) => (a > b ? a : b), 0n),
      'owner first change on a 64-entry graph (writes it, removes one)': firstChange!.gasUsed,
      'registerKnowledgeAsset, 64-entry graph without a list (last author)': regUnwritten!.gasUsed,
      'registerKnowledgeAsset, same graph once written': regWritten!.gasUsed,
      'isAuthorizedAuthor, 64-entry graph without a list, estimate': authorCheckUnwritten,
    };
    // eslint-disable-next-line no-console
    console.table(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, Number(v)])));

    expect(underCoverage || ranges.length > 1, `${ranges.length} batches`).to.equal(true);
    // Every batch fits under the script's default limit, below Hardhat's
    // 15M per-transaction default and the 16,777,216 EIP-7825 cap.
    const ceilings: [bigint, bigint][] = [
      ...used.map((gasUsed): [bigint, bigint] => [gasUsed, 12_000_000n]),
      [firstChange!.gasUsed, 4_000_000n],
      [regUnwritten!.gasUsed - regWritten!.gasUsed, 250_000n],
    ];
    for (const [measured, ceiling] of ceilings) {
      expect(underCoverage || measured <= ceiling, `${measured} under ${ceiling}`).to.equal(true);
    }
  });
});
