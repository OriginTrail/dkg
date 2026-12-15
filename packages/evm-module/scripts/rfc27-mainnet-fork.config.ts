// =============================================================================
// rfc27-mainnet-fork.config.ts — the repository's own deploy pipeline, pointed
// at a LOCAL anvil fork of Base mainnet or Gnosis mainnet (OT-RFC-27 mainnet
// deploy rehearsal)
// =============================================================================
//
// The mainnet twin of scripts/rfc27-testnet-fork.config.ts, built the same way.
// The networks keep the names `base_mainnet` and `gnosis_mainnet` and the
// `mainnet` environment. So `hardhat deploy` reads
// `deployments/<network>_contracts.json` and `deployments/parameters.json`
// "mainnet" exactly as the real mainnet deploy does. Four things differ from
// `hardhat.node.config.ts`:
//   - The URL is hard-coded to the local anvil on 127.0.0.1. The port may be
//     chosen with ANVIL_PORT, the host never. There is no fallback to any other
//     endpoint.
//   - The accounts are `remote`: anvil's own unlocked development accounts,
//     plus whatever the rehearsal impersonates. No key is read from the
//     environment or held in this process.
//   - The deployments file is a scratch copy under
//     cache/rfc27-mainnet-fork/deployments/ (REHEARSAL_DIR overrides the
//     parent), which git ignores.
//     - Every `deploy` first copies the tracked file there, and marks the
//       entries REDEPLOY names (comma-separated) as not deployed.
//     - After the run it checks that the tracked file is byte for byte as it
//       was. Nothing tracked is ever written.
//     - hardhat-deploy writes nothing there either: `saveDeployments` is false.
//     - The helper still reads `deployments/parameters.json` from the tracked
//       directory, relative to the working directory, so run from
//       packages/evm-module.
//   - Every other network is dropped. `deploy` and `run` refuse to start unless
//     all of these hold:
//     - the URL is that local one;
//     - the node answers as anvil;
//     - anvil reports a fork (anvil_nodeInfo.forkConfig.forkBlockNumber);
//     - the chain id is the selected network's (8453 for base_mainnet, 100 for
//       gnosis_mainnet).
//     A real mainnet endpoint therefore can never be reached through this
//     config.
//
// The deployer is anvil's first development account, which is not the Hub
// owner. Step 998 then prints the Hub transaction, decoded, and the rehearsal
// sends it as the impersonated Hub owner
// (scripts/rfc27-mainnet-fork-hub.sh, or PHASE=hub of
// scripts/rfc27-testnet-fork-rehearsal.ts with RFC27_FORK_OF_MAINNET=1).
//
//   anvil --fork-url https://mainnet.base.org --fork-block-number <N> --host 127.0.0.1 --port 8545 &
//   npx hardhat deploy --network base_mainnet --config scripts/rfc27-mainnet-fork.config.ts
//
// The whole sequence is in scripts/RFC27_MAINNET_FORK_REHEARSAL.md.

import * as fs from 'fs';
import * as path from 'path';

import { task } from 'hardhat/config';
import { TASK_RUN } from 'hardhat/builtin-tasks/task-names';
import { HardhatRuntimeEnvironment, HardhatUserConfig } from 'hardhat/types';

import baseConfig from '../hardhat.node.config';

const port = Number(process.env.ANVIL_PORT ?? '8545');
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error(`ANVIL_PORT must be a TCP port, got ${process.env.ANVIL_PORT}`);
}
export const FORK_URL = `http://127.0.0.1:${port}`;

/** The mainnets this config forks, by network name: their chain ids. */
export const MAINNET_FORKS: Readonly<Record<string, number>> = {
  base_mainnet: 8453,
  gnosis_mainnet: 100,
};

const ROOT = path.resolve(__dirname, '..');
/** The tracked deployments directory: read here, never written. */
export const TRACKED_DEPLOYMENTS = path.join(ROOT, 'deployments');
/** The scratch deployments directory the deploy reads and writes. */
export const SCRATCH_DEPLOYMENTS = path.resolve(ROOT, process.env.REHEARSAL_DIR ?? 'cache/rfc27-mainnet-fork', 'deployments');
{
  const inside = path.relative(TRACKED_DEPLOYMENTS, SCRATCH_DEPLOYMENTS);
  if (!inside || (!inside.startsWith('..') && !path.isAbsolute(inside))) {
    throw new Error(`REHEARSAL_DIR puts the scratch deployments at ${SCRATCH_DEPLOYMENTS}, inside the tracked ${TRACKED_DEPLOYMENTS}`);
  }
}

/** Refuse to run against anything but a local anvil fork of the selected mainnet. */
export async function assertLocalAnvilFork(hre: HardhatRuntimeEnvironment): Promise<void> {
  const want = MAINNET_FORKS[hre.network.name];
  if (want === undefined) {
    throw new Error(`refusing to run: network ${hre.network.name} is not one of ${Object.keys(MAINNET_FORKS).join(', ')}`);
  }
  const url = (hre.network.config as { url?: string }).url;
  if (url !== FORK_URL) {
    throw new Error(`refusing to run: network ${hre.network.name} is ${url}, not the local fork ${FORK_URL}`);
  }
  const client = String(await hre.network.provider.send('web3_clientVersion', []));
  if (!client.startsWith('anvil/')) {
    throw new Error(`refusing to run: ${FORK_URL} answers as ${client}, not anvil`);
  }
  let forkBlock: unknown;
  try {
    const info = (await hre.network.provider.send('anvil_nodeInfo', [])) as { forkConfig?: { forkBlockNumber?: unknown } };
    forkBlock = info?.forkConfig?.forkBlockNumber;
  } catch {
    forkBlock = undefined;
  }
  if (typeof forkBlock !== 'number' && typeof forkBlock !== 'string' && typeof forkBlock !== 'bigint') {
    throw new Error(`refusing to run: the anvil on ${FORK_URL} is not a fork`);
  }
  const chainId = BigInt(String(await hre.network.provider.send('eth_chainId', [])));
  if (chainId !== BigInt(want)) {
    throw new Error(`refusing to run: chain id ${chainId} is not ${hre.network.name}'s ${want}`);
  }
  console.log(`local anvil fork of ${hre.network.name} (chain ${chainId}) at block ${String(forkBlock)}`);
}

/**
 * Seed the scratch deployments file from the tracked one, with the entries
 * REDEPLOY names (comma-separated) marked not deployed, so this run redeploys
 * them. The tracked mainnet files already mark PublishingConviction,
 * StakingV10 and StakingKPI as not deployed. A run that moves the marketplace
 * settings into a new ParametersStorage adds REDEPLOY=ParametersStorage,
 * unless the branch marks it in the tracked file itself. Returns the tracked
 * file's path and bytes.
 */
function seedScratchDeployments(network: string): { tracked: string; bytes: Buffer } {
  const file = `${network}_contracts.json`;
  const tracked = path.join(TRACKED_DEPLOYMENTS, file);
  const bytes = fs.readFileSync(tracked);
  const deployments = JSON.parse(bytes.toString());
  const redeploy = (process.env.REDEPLOY ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  for (const n of redeploy) {
    if (!deployments.contracts[n]) throw new Error(`REDEPLOY names ${n}, which ${tracked} does not hold`);
    deployments.contracts[n].deployed = false;
  }
  fs.mkdirSync(SCRATCH_DEPLOYMENTS, { recursive: true });
  const scratch = path.join(SCRATCH_DEPLOYMENTS, file);
  fs.writeFileSync(scratch, JSON.stringify(deployments, null, 4));
  const notDeployed = Object.entries(deployments.contracts as Record<string, { deployed?: boolean }>)
    .filter(([, v]) => v.deployed === false)
    .map(([k]) => k);
  console.log(
    `deployments: ${path.relative(ROOT, scratch)}, seeded from ${path.relative(ROOT, tracked)}; ` +
      `marked not deployed: ${notDeployed.join(', ') || 'none'}`,
  );
  return { tracked, bytes };
}

task('deploy').setAction(async (args, hre, runSuper) => {
  await assertLocalAnvilFork(hre);
  const { tracked, bytes } = seedScratchDeployments(hre.network.name);
  // Checked after the run whether it succeeds or fails; a changed tracked file is the error reported.
  const untouched = () => {
    if (!fs.readFileSync(tracked).equals(bytes)) {
      throw new Error(`${tracked} changed during the run, which must never write it`);
    }
  };
  let result: unknown;
  try {
    result = await runSuper(args);
  } catch (e: unknown) {
    untouched();
    throw e;
  }
  untouched();
  return result;
});

task(TASK_RUN).setAction(async (args, hre, runSuper) => {
  await assertLocalAnvilFork(hre);
  return runSuper(args);
});

const fork = (chainId: number) => ({
  environment: 'mainnet',
  chainId,
  url: FORK_URL,
  accounts: 'remote' as const,
  saveDeployments: false,
  timeout: 600_000,
});

const config: HardhatUserConfig = {
  ...baseConfig,
  // No fork network is the default: every command names its network.
  defaultNetwork: 'hardhat',
  networks: {
    hardhat: baseConfig.networks!.hardhat,
    base_mainnet: fork(MAINNET_FORKS.base_mainnet),
    gnosis_mainnet: fork(MAINNET_FORKS.gnosis_mainnet),
  },
  paths: { ...baseConfig.paths, root: ROOT, deployments: SCRATCH_DEPLOYMENTS },
};

export default config;
