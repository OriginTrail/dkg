import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ethers } from 'ethers';
import hre from 'hardhat';

import { ContextGraphs, ContextGraphStorage, Hub } from '../../typechain';

// OT-RFC-76 gas figures. NOT a correctness gate: it prints the numbers the RFC
// quotes (§10) and asserts loose ceilings.
//   - the one-time fill over a Base-shaped set of graphs (48 graphs: 13 open,
//     35 curated, 7 of them with one roster key besides the owner), sent through
//     Hub.forwardCall as the switch transaction sends it;
//   - the author check in registerKnowledgeAsset (curated vs open graph);
//   - the sender check (isAuthorizedPublisher), which no longer reads any PCA;
//   - list management.
// Under coverage instrumentation gas figures are inflated, so the ceilings are
// asserted only in plain runs; the suite itself always runs.
const underCoverage = process.argv.some((a) => a.includes('coverage'));
describe('@gas OT-RFC-76 publisher lists', () => {
  let accounts: SignerWithAddress[];
  let Facade: ContextGraphs;
  let Storage: ContextGraphStorage;
  let HubContract: Hub;
  let storageOp: SignerWithAddress;

  async function deployFixture() {
    await hre.deployments.fixture(['ContextGraphs', 'ContextGraphStorage', 'ContextGraphPublisherStorage']);
    const signers = await hre.ethers.getSigners();
    const HubContract = await hre.ethers.getContract<Hub>('Hub');
    await HubContract.setContractAddress('TestContextGraphStorageOperator', signers[19].address);
    return {
      signers,
      HubContract,
      Facade: await hre.ethers.getContract<ContextGraphs>('ContextGraphs'),
      Storage: await hre.ethers.getContract<ContextGraphStorage>('ContextGraphStorage'),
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
    HubContract = f.HubContract;
    storageOp = accounts[19];
  });

  const addressN = (i: number) => ethers.getAddress('0x' + (0x1000 + i).toString(16).padStart(40, '0'));
  const kaIdFor = (author: string, num: bigint) => (BigInt(author) << 96n) | num;

  it('prints the costs of the fill, the two checks and list management', async () => {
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
      'fill: 48 graphs (35 curated, 42 entries), via Hub.forwardCall': fillReceipt!.gasUsed,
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
});
