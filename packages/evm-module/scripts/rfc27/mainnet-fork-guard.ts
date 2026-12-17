// OT-RFC-27 mainnet deploy rehearsal: the guard of
// scripts/rfc27-mainnet-fork.config.ts, which refuses every network but a
// local anvil fork of the mainnet it names. It lives apart from the config,
// which registers Hardhat tasks when it loads, so tests can reach it.

import type { HardhatRuntimeEnvironment } from 'hardhat/types';

/** The URL of the local anvil a rehearsal forks on: always 127.0.0.1, on ANVIL_PORT (8545 when unset). */
export function forkUrlFor(anvilPort: string | undefined): string {
  const port = Number(anvilPort ?? '8545');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`ANVIL_PORT must be a TCP port, got ${anvilPort}`);
  }
  return `http://127.0.0.1:${port}`;
}

export const FORK_URL = forkUrlFor(process.env.ANVIL_PORT);

/** The mainnets the config forks, by network name: their chain ids. */
export const MAINNET_FORKS: Readonly<Record<string, number>> = {
  base_mainnet: 8453,
  gnosis_mainnet: 100,
};

/**
 * Refuse to run against anything but a local anvil fork of the selected
 * mainnet: a network the config does not fork, or a URL other than the local
 * fork's, is refused before any request; then the node must answer as anvil,
 * report the block it forked at, and have the mainnet's chain id.
 */
export async function assertLocalAnvilFork(hre: HardhatRuntimeEnvironment, forkUrl: string = FORK_URL): Promise<void> {
  const want = MAINNET_FORKS[hre.network.name];
  if (want === undefined) {
    throw new Error(`refusing to run: network ${hre.network.name} is not one of ${Object.keys(MAINNET_FORKS).join(', ')}`);
  }
  const url = (hre.network.config as { url?: string }).url;
  if (url !== forkUrl) {
    throw new Error(`refusing to run: network ${hre.network.name} is ${url}, not the local fork ${forkUrl}`);
  }
  const client = String(await hre.network.provider.send('web3_clientVersion', []));
  if (!client.startsWith('anvil/')) {
    throw new Error(`refusing to run: ${forkUrl} answers as ${client}, not anvil`);
  }
  let forkBlock: unknown;
  try {
    const info = (await hre.network.provider.send('anvil_nodeInfo', [])) as { forkConfig?: { forkBlockNumber?: unknown } };
    forkBlock = info?.forkConfig?.forkBlockNumber;
  } catch {
    forkBlock = undefined;
  }
  if (typeof forkBlock !== 'number' && typeof forkBlock !== 'string' && typeof forkBlock !== 'bigint') {
    throw new Error(`refusing to run: the anvil on ${forkUrl} is not a fork`);
  }
  const chainId = BigInt(String(await hre.network.provider.send('eth_chainId', [])));
  if (chainId !== BigInt(want)) {
    throw new Error(`refusing to run: chain id ${chainId} is not ${hre.network.name}'s ${want}`);
  }
  console.log(`local anvil fork of ${hre.network.name} (chain ${chainId}) at block ${String(forkBlock)}`);
}
