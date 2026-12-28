// SPDX-License-Identifier: Apache-2.0
/**
 * The chain of this checkout's devnet. A second devnet on the same machine can
 * hold the usual port 8545, and a suite that went there would write to it.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_DEVNET_RPC } from '../../scripts/lib/devnet-node-process-control.js';

/**
 * The Hardhat RPC URL node1's config records (`chain.rpcUrl`), or the devnet
 * default when the file or the field is missing.
 */
export function rpcUrlFromNode1Config(devnetDir: string): string {
  try {
    const cfg = JSON.parse(readFileSync(join(devnetDir, 'node1', 'config.json'), 'utf8'));
    if (cfg?.chain?.rpcUrl) return cfg.chain.rpcUrl;
  } catch { /* fall through */ }
  return DEFAULT_DEVNET_RPC;
}

/** `DEVNET_RPC` when it is set, else the chain that this checkout's node 1 uses. */
export function devnetRpc(devnetDir = resolve(import.meta.dirname, '../../.devnet')): string {
  return process.env.DEVNET_RPC || rpcUrlFromNode1Config(devnetDir);
}
