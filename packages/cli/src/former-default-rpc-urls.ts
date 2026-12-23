// SPDX-License-Identifier: Apache-2.0

import type { ChainConfig } from './config.js';

/**
 * Backup endpoints that networks shipped before their list in `network/*.json`
 * changed, by chain id.
 *
 * Before 10.0.16, `dkg init` saved the list of its day in config.json, and a
 * list saved there replaces the network's. Lists that shipped later need no
 * entry: since then, init saves only what differs from the network's.
 */
const FORMER_DEFAULT_RPC_URLS: Readonly<Record<string, readonly string[]>> = {
  'base:8453': ['https://base-rpc.publicnode.com', 'https://base.drpc.org'],
  'base:84532': ['https://base-sepolia-rpc.publicnode.com', 'https://base-sepolia.drpc.org'],
};

/**
 * The backup list a node saved, unless it is an exact copy of what its network
 * shipped before: then nobody chose it, and the node follows the current list.
 */
export function savedRpcUrls(
  saved: ChainConfig['rpcUrls'],
  network: Pick<Partial<ChainConfig>, 'chainId' | 'rpcUrls'> | undefined,
): ChainConfig['rpcUrls'] {
  const former = FORMER_DEFAULT_RPC_URLS[network?.chainId ?? ''];
  const isCopy = former !== undefined && JSON.stringify(saved) === JSON.stringify(former);
  return isCopy ? network?.rpcUrls ?? saved : saved;
}
