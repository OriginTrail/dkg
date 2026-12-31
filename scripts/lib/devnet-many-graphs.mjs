// Makes a devnet's chain look like one that has been in use for a while:
//
//   node scripts/lib/devnet-many-graphs.mjs <devnet directory> <graphs>
//
// It puts Multicall3 at its usual address, if the devnet was started without it,
// and registers public graphs with names nobody uses until the registry holds at
// least <graphs>. They come straight from an account of their own, one
// transaction each: no node takes part, and no node's wallet is touched. Prints
// the number of graphs in the registry. Both stay on the chain, so this is for a
// network that nothing else uses after.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { devnetChain, placeMulticall3 } from './devnet-multicall3.mjs';
import { startedDirectly } from './started-directly.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ABI = [
  'function getContractAddress(string) view returns (address)',
  'function contextGraphStorage() view returns (address)',
  'function getLatestContextGraphId() view returns (uint256)',
  'function contextGraphRegistrationDeposit() view returns (uint96)',
  'function balanceOf(address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
  'function createContextGraph(address[], uint256, uint8, uint8, address, uint256, bytes32) returns (uint256)',
];

/** Calls `register` until the registry's counter is at least `graphs`; gives the counter. */
export async function registerUntil({ graphs, count, register }) {
  let there = await count();
  while (there < graphs) {
    await register();
    const now = await count();
    if (now <= there) throw new Error(`a registration left the registry at ${now} graphs`);
    there = now;
  }
  return there;
}

async function main([devnetDir, wanted]) {
  const graphs = Number(wanted);
  if (!devnetDir || !Number.isInteger(graphs) || graphs < 1 || graphs > 1000) {
    throw new Error('usage: devnet-many-graphs.mjs <devnet directory> <graphs, 1 to 1000>');
  }
  const { ethers } = createRequire(join(ROOT, 'packages/evm-module/package.json'))('ethers');
  const rpc = devnetChain();
  const contracts = new ethers.Interface(ABI);
  const read = async (to, view, ...args) =>
    contracts.decodeFunctionResult(view, await rpc('eth_call', { to, data: contracts.encodeFunctionData(view, args) }, 'latest'))[0];
  const from = ethers.getAddress(ethers.hexlify(ethers.randomBytes(20)));
  const send = async (to, name, ...args) => {
    const hash = await rpc('eth_sendTransaction', { from, to, data: contracts.encodeFunctionData(name, args) });
    for (let i = 0; i < 100; i += 1) {
      const receipt = await rpc('eth_getTransactionReceipt', hash);
      if (receipt?.status === '0x1') return;
      if (receipt) throw new Error(`${name} failed in transaction ${hash}`);
      await new Promise((done) => { setTimeout(done, 100); });
    }
    throw new Error(`${name}: transaction ${hash} was not mined in 10s`);
  };

  await placeMulticall3(rpc);

  const hub = (await readFile(join(devnetDir, 'hardhat/hub_address'), 'utf8')).trim();
  const contextGraphs = await read(hub, 'getContractAddress', 'ContextGraphs');
  const storage = await read(contextGraphs, 'contextGraphStorage');
  const deposit = await read(await read(hub, 'getContractAddress', 'ParametersStorage'), 'contextGraphRegistrationDeposit');
  await rpc('hardhat_impersonateAccount', from);
  try {
    await rpc('hardhat_setBalance', from, ethers.toQuantity(ethers.parseEther('1000')));
    if (deposit > 0n) {
      const token = await read(hub, 'getContractAddress', 'Token');
      const needed = deposit * BigInt(graphs);
      // The balances are the token's second storage slot (see fundTrac in devnet/_bootstrap/harness.ts).
      const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [from, 1n]));
      await rpc('hardhat_setStorageAt', token, slot, ethers.toBeHex(needed, 32));
      if (await read(token, 'balanceOf', from) !== needed) throw new Error('the balances of the token are in another storage slot now');
      await send(token, 'approve', contextGraphs, needed);
    }
    let number = 0;
    console.log(await registerUntil({
      graphs,
      count: async () => Number(await read(storage, 'getLatestContextGraphId')),
      register: () => send(contextGraphs, 'createContextGraph', [], 0n, 0, 1, ethers.ZeroAddress, 0n, ethers.id(`unused-${from}-${number += 1}`)),
    }));
  } finally {
    await rpc('hardhat_stopImpersonatingAccount', from);
  }
}
if (startedDirectly(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
