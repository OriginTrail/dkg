// OT-RFC-76: write the publisher lists of the context graphs that existed before
// the switch, in bounded batches, then close the fill. Run AFTER the Hub
// transaction that swapped in ContextGraphs 10.1.0, as the Hub owner or an owner
// of a multisig Hub owner (the senders Hub.forwardCall accepts):
//
//   npx hardhat run scripts/fill-context-graph-publishers.ts --network base_mainnet --config hardhat.node.config.ts
//
// 1. Finds every curated graph without a list. Until its list is written, such a
//    graph's author check already uses the list the fill writes (its owner, then
//    its roster, up to 64; never a PCA), so running this changes nobody's rights.
// 2. Writes them through Hub.forwardCall, up to FILL_BATCH graphs per transaction
//    (default 25). A batch estimated above FILL_MAX_GAS (default 12,000,000; at
//    most 16,777,216, the EIP-7825 per-transaction cap) is halved until it fits.
//    Each is sent with 20% over its estimate, never over that cap. A full 64-entry
//    graph costs about 3.3M gas.
// 3. With FILL_CLOSE=1, checks that no curated graph is left without a list and
//    closes the fill for good.
//
// A sender that Hub.forwardCall does not accept, or any sender with FILL_PRINT=1,
// gets the transactions printed, as JSON, for the Hub owner to send (a multisig,
// say); run the script again afterwards to check and close. Graphs that have a
// list are skipped, so a stopped run can be run again.
//
// The Hub is found as the deploy helpers find it: HUB_ADDRESS if set, else
// deployments/<network>_contracts.json, else hardhat-deploy's records (local
// networks).
import * as fs from 'fs';
import * as path from 'path';

import hre from 'hardhat';

import { runFillBatches } from '../utils/context-graph-publisher-fill';

const BATCH = Number(process.env.FILL_BATCH || 25);
const MAX_GAS = BigInt(process.env.FILL_MAX_GAS || 12_000_000);
const CLOSE = process.env.FILL_CLOSE === '1';
const PRINT_ONLY = process.env.FILL_PRINT === '1';
/** EIP-7825: no transaction may use more gas than this where it applies. */
const TX_GAS_CAP = 16_777_216n;

async function findHub(): Promise<string> {
  if (process.env.HUB_ADDRESS) return hre.ethers.getAddress(process.env.HUB_ADDRESS);
  const file = path.join(hre.config.paths.deployments, `${hre.network.name}_contracts.json`);
  if (fs.existsSync(file)) {
    const recorded = JSON.parse(fs.readFileSync(file, 'utf-8')).contracts?.Hub?.evmAddress;
    if (recorded) return hre.ethers.getAddress(recorded);
  }
  return (await hre.deployments.get('Hub')).address;
}

/** Hub.forwardCall is onlyOwnerOrMultiSigOwner: the Hub owner or an owner its multisig reports. */
async function senderMayCallHub(hubOwner: string, sender: string): Promise<boolean> {
  if (hubOwner.toLowerCase() === sender.toLowerCase()) return true;
  try {
    const multisig = await hre.ethers.getContractAt(['function getOwners() view returns (address[])'], hubOwner);
    const owners: string[] = await multisig.getOwners();
    return owners.some((o) => o.toLowerCase() === sender.toLowerCase());
  } catch {
    return false;
  }
}

async function main() {
  const { ethers } = hre;
  if (MAX_GAS > TX_GAS_CAP) throw new Error(`FILL_MAX_GAS ${MAX_GAS} is over the ${TX_GAS_CAP} per-transaction cap`);
  const [signer] = await ethers.getSigners();

  const hubAddress = await findHub();
  if ((await ethers.provider.getCode(hubAddress)) === '0x') {
    throw new Error(`No contract at the Hub address ${hubAddress} on ${hre.network.name}`);
  }
  const hub = await ethers.getContractAt('Hub', hubAddress, signer);
  const facadeAddress = await hub.getContractAddress('ContextGraphs');
  const facade = await ethers.getContractAt('ContextGraphs', facadeAddress, signer);
  const lists = await ethers.getContractAt(
    'ContextGraphPublisherStorage',
    await hub.getContractAddress('ContextGraphPublisherStorage'),
    signer,
  );
  const graphs = await ethers.getContractAt(
    'ContextGraphStorage',
    await hub.getAssetStorageAddress('ContextGraphStorage'),
    signer,
  );
  if ((await facade.contextGraphPublisherStorage()) !== (await lists.getAddress())) {
    throw new Error('The live ContextGraphs facade does not use the registered ContextGraphPublisherStorage');
  }
  console.log(`ContextGraphs ${await facade.version()} at ${facadeAddress}`);
  if (await lists.existingGraphFillClosed()) {
    console.log('The fill is already closed. Nothing to do.');
    return;
  }

  const hubOwner = await hub.owner();
  const sends = !PRINT_ONLY && (await senderMayCallHub(hubOwner, signer.address));
  console.log(`Hub ${hubAddress}, owner ${hubOwner}; ${sends ? `sending as ${signer.address}` : 'printing the transactions for it'}`);

  const pending = async (): Promise<bigint[]> => {
    const latest = await graphs.getLatestContextGraphId();
    const ids: bigint[] = [];
    for (let id = 1n; id <= latest; id++) {
      const [policy] = await graphs.getPublishPolicy(id);
      if (policy === 0n && !(await lists.hasList(id))) ids.push(id);
    }
    return ids;
  };
  const forward = (data: string) => hub.interface.encodeFunctionData('forwardCall', [facadeAddress, data]);
  const fillData = (from: bigint, to: bigint) =>
    facade.interface.encodeFunctionData('fillExistingGraphPublishers', [from, to]);

  const todo = await pending();
  console.log(`Curated graphs without a list: ${todo.length}${todo.length ? ` (${todo.join(', ')})` : ''}`);

  await runFillBatches(todo, {
    batchSize: BATCH,
    maxGas: MAX_GAS,
    estimate: (from, to) =>
      ethers.provider.estimateGas({ from: sends ? signer.address : hubOwner, to: hubAddress, data: forward(fillData(from, to)) }),
    send: async (from, to, gas) => {
      if (!sends) {
        const tx = { to: hubAddress, value: '0', data: forward(fillData(from, to)) };
        console.log(`Graphs ${from}..${to} (about ${gas} gas): ${JSON.stringify(tx)}`);
        return;
      }
      const margin = (gas * 12n) / 10n;
      const tx = await hub.forwardCall(facadeAddress, fillData(from, to), {
        gasLimit: margin < TX_GAS_CAP ? margin : TX_GAS_CAP,
      });
      const receipt = await tx.wait();
      console.log(`Graphs ${from}..${to}: ${tx.hash}, ${receipt?.gasUsed} gas`);
    },
  });

  if (!sends && todo.length > 0) {
    console.log('Run this script again once the Hub owner has sent them, to check and close.');
    return;
  }
  const left = sends ? await pending() : todo;
  if (left.length > 0) throw new Error(`Still without a list: ${left.join(', ')}`);
  console.log('Every curated graph has a list.');

  if (!CLOSE) {
    console.log('The fill stays open: run again with FILL_CLOSE=1 to close it.');
    return;
  }
  const closeData = facade.interface.encodeFunctionData('closeExistingGraphFill');
  if (!sends) {
    console.log(`Close the fill: ${JSON.stringify({ to: hubAddress, value: '0', data: forward(closeData) })}`);
    return;
  }
  const tx = await hub.forwardCall(facadeAddress, closeData);
  await tx.wait();
  console.log(`The fill is closed: ${tx.hash}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
