import { join } from 'node:path';
import yaml from 'js-yaml';
import type { ChainConfig } from './config.js';

export interface ConfigFileSource {
  path: string;
  format: 'json' | 'yaml';
}

/** JSON wins whenever present; consumers fall back to YAML only on absence. */
export function configFileSources(home: string): ConfigFileSource[] {
  return [
    { path: join(home, 'config.json'), format: 'json' },
    { path: join(home, 'config.yaml'), format: 'yaml' },
  ];
}

/** Raw syntax parsing, shared by daemon config loading and diagnostics. */
export function parseConfigText(source: ConfigFileSource, raw: string): unknown {
  return source.format === 'json' ? JSON.parse(raw) : yaml.load(raw);
}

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
 * The backup list a node saved, unless it is an exact copy, in the same order,
 * of what its network shipped before. The file doesn't say whether someone typed
 * such a copy or an earlier init saved it, so the node follows the current list.
 */
export function savedRpcUrls(
  saved: ChainConfig['rpcUrls'],
  network: Pick<Partial<ChainConfig>, 'chainId' | 'rpcUrls'> | undefined,
): ChainConfig['rpcUrls'] {
  const former = FORMER_DEFAULT_RPC_URLS[network?.chainId ?? ''];
  const isCopy = former !== undefined && JSON.stringify(saved) === JSON.stringify(former);
  return isCopy ? network?.rpcUrls ?? saved : saved;
}
