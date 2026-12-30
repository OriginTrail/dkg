// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { equalBytes } from './finalization-recovery-comparison.js';
import type { FinalizationRecoveryReplayInput } from './finalization-recovery.js';
import type { FinalizationRecoveryEntry, FinalizationRecoveryStore } from './finalization-recovery-store.js';

/**
 * How a settled entry stands to the asset on chain: it is the version asked for,
 * the chain has a newer one, or neither is known (another root, or no answer).
 */
export type SettledVersionStanding = 'target' | 'newer-on-chain' | 'unknown';

export async function settledVersionStanding(
  chain: ChainAdapter | undefined,
  entry: FinalizationRecoveryEntry,
  input: Pick<FinalizationRecoveryReplayInput, 'merkleRoot' | 'kaId'>,
  log: { info(message: string): void },
): Promise<SettledVersionStanding> {
  try {
    if (!equalBytes(ethers.getBytes(entry.merkleRoot), ethers.getBytes(input.merkleRoot))) return 'unknown';
    if (!chain?.getMerkleRootCount) return 'unknown';
    const rootCount = await chain.getMerkleRootCount(BigInt(input.kaId));
    const version = BigInt(entry.assertionVersion);
    if (rootCount === version) return 'target';
    return rootCount > version ? 'newer-on-chain' : 'unknown';
  } catch (error) {
    log.info(
      `Finalization recovery could not compare settled assertion version for ${entry.ual}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    );
    return 'unknown';
  }
}

/**
 * Whether the worker would take this settled entry again at once. After a look
 * that ended the retry or set the next one it would not, and then nothing may be
 * recorded on top: a new attempt would start the pauses from the beginning.
 */
export async function settledRetryIsStillDue(
  store: FinalizationRecoveryStore,
  entry: FinalizationRecoveryEntry,
): Promise<boolean> {
  const current = await store.get(entry.key);
  return current?.state === 'SETTLED'
    && current.generation === entry.generation
    && (current.publisherUpgradePending || current.nextAttemptAt !== undefined)
    && store.isAttemptDue(current);
}
