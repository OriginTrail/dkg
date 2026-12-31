// Gives a contract a new address in the devnet's Hub, and puts the old one back:
//
//   node scripts/lib/qa/hub-rotation-contract.mjs rotate|restore <devnet directory> <state file>
//
// `rotate` deploys a second copy of KnowledgeAssetsLifecycle, the contract every
// publish and every storage ACK names, by sending its original creation
// transaction again, and registers the copy as a redeploy does. It prints the
// new address. `restore` registers the original address again and requires the
// Hub to list every contract as it did before. The state file is written before
// the Hub is changed, so `restore` also works after an interrupted `rotate`.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startedDirectly } from '../started-directly.mjs';

const EVM_MODULE = fileURLToPath(new URL('../../../packages/evm-module/', import.meta.url));
const NAME = 'KnowledgeAssetsLifecycle';

/** Every contract the Hub lists, by name. */
export async function hubListing(hub) {
  const lists = await Promise.all([hub.getAllContracts(), hub.getAllAssetStorages()]);
  return Object.fromEntries(lists.flat().map(({ name, addr }) => [name, addr]).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The names whose address differs between two listings, missing ones included. */
export function listingChanges(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name])
    .map(name => `${name}: ${before[name] ?? 'none'} -> ${after[name] ?? 'none'}`);
}

/** The transaction that created `address`, from the block its deployment record names. */
export async function creationTransaction(provider, address, block) {
  for (const hash of (await provider.getBlock(block))?.transactions ?? []) {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt?.contractAddress?.toLowerCase() === address.toLowerCase()) return provider.getTransaction(hash);
  }
  throw new Error(`block ${block} does not hold the creation of ${address}: the deployment record belongs to another chain`);
}

export async function rotate({ hub, provider, signer, block, save }) {
  const contracts = await hubListing(hub);
  const original = contracts[NAME];
  if (!original) throw new Error(`the Hub lists no ${NAME}`);
  const creation = await creationTransaction(provider, original, block);
  const receipt = await (await signer.sendTransaction({ data: creation.data, gasLimit: creation.gasLimit })).wait();
  const copy = receipt.contractAddress;
  if (await provider.getCode(copy) !== await provider.getCode(original)) throw new Error(`the copy of ${NAME} differs from the original`);
  await save({ original, contracts });
  await (await hub.setAndReinitializeContracts([{ name: NAME, addr: copy }], [], [copy], [])).wait();
  const now = await hub.getContractAddress(NAME);
  if (now !== copy || copy === original) throw new Error(`the Hub lists ${NAME} at ${now} after the rotation, expected ${copy}`);
  return copy;
}

export async function restore({ hub, state }) {
  if (await hub.getContractAddress(NAME) !== state.original) {
    await (await hub.setAndReinitializeContracts([{ name: NAME, addr: state.original }], [], [], [])).wait();
  }
  const changes = listingChanges(state.contracts, await hubListing(hub));
  if (changes.length > 0) throw new Error(`the Hub is not as it was: ${changes.join(', ')}`);
  return state.original;
}

async function main([mode, devnetDir, stateFile]) {
  if (!['rotate', 'restore'].includes(mode) || !devnetDir || !stateFile) {
    throw new Error('usage: hub-rotation-contract.mjs rotate|restore <devnet directory> <state file>');
  }
  const { ethers } = createRequire(join(EVM_MODULE, 'package.json'))('ethers');
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`);
  try {
    const signer = await provider.getSigner(0); // The deployer, which owns the devnet's Hub.
    const hubAddress = (await readFile(join(devnetDir, 'hardhat/hub_address'), 'utf8')).trim();
    const hub = new ethers.Contract(hubAddress, JSON.parse(await readFile(join(EVM_MODULE, 'abi/Hub.json'), 'utf8')), signer);
    if (mode === 'rotate') {
      const deployed = JSON.parse(await readFile(join(EVM_MODULE, 'deployments/localhost_contracts.json'), 'utf8')).contracts;
      console.log(await rotate({ hub, provider, signer, block: deployed[NAME].deploymentBlock,
        save: state => writeFile(stateFile, JSON.stringify(state)) }));
    } else {
      console.log(await restore({ hub, state: JSON.parse(await readFile(stateFile, 'utf8')) }));
    }
  } finally {
    provider.destroy();
  }
}
if (startedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
