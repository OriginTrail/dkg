// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { equalBytes } from './finalization-recovery-comparison.js';
import type { FinalizationRecoveryReplayInput } from './finalization-recovery.js';
import type { FinalizationRecoveryAttemptPolicy, FinalizationRecoveryEntry, FinalizationRecoveryStore } from './finalization-recovery-store.js';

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

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;

/** How many looks in a row found no receipt; any other answer starts the count again. */
export function settledReceiptMisses(entry: FinalizationRecoveryEntry): number {
  return entry.failureSignature === 'settled-receipt-missing' ? entry.failureStreak : 0;
}

/**
 * The next look at a settled entry, at growing pauses. A missing receipt is also
 * counted, and that count alone decides whether the content is taken back. It
 * never makes the pause longer than the attempts do, hence the unreachable threshold.
 */
export function settledAttemptPolicy(
  entry: FinalizationRecoveryEntry,
  receiptMissing: boolean,
): FinalizationRecoveryAttemptPolicy {
  const retryDelayMs = Math.min(RETRY_BASE_MS * (2 ** Math.min(entry.attemptCount, 16)), RETRY_MAX_MS);
  return receiptMissing
    ? {
        mode: 'stable-failure', retryDelayMs, failureCode: 'settled-receipt-missing',
        stableFailureThreshold: Number.MAX_SAFE_INTEGER, stableFailureRetryMs: 0, retryDeadlineAt: 0,
      }
    : { mode: 'ordinary', retryDelayMs };
}
