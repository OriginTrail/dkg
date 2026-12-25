import { mine } from '@nomicfoundation/hardhat-network-helpers';
import hre from 'hardhat';

type ProofPeriodClock = {
  updateAndGetActiveProofPeriodStartBlock: () => Promise<unknown>;
  getActiveProofingPeriodDurationInBlocks: () => Promise<bigint | number>;
  getActiveProofPeriodStatus: () => Promise<{ activeProofPeriodStartBlock: bigint }>;
};

/**
 * Move the chain to the first block of a fresh RandomSampling proof period, so a
 * challenge created next, and proved a few transactions later, stays inside one
 * period. A challenge created in a period's last blocks expires before its proof
 * ('This challenge is no longer active'), and the block height a test starts at
 * depends on the suites that ran before it in the same process: CI shards the
 * test files round-robin, so adding or changing any file moves it.
 */
export async function startFreshProofPeriod(randomSampling: ProofPeriodClock): Promise<void> {
  await randomSampling.updateAndGetActiveProofPeriodStartBlock();
  const duration = BigInt(await randomSampling.getActiveProofingPeriodDurationInBlocks());
  const { activeProofPeriodStartBlock } = await randomSampling.getActiveProofPeriodStatus();
  const gap = activeProofPeriodStartBlock + duration - 1n - BigInt(await hre.ethers.provider.getBlockNumber());
  if (gap > 0n) await mine(gap);
  // This transaction is the first block of the next period, and starts it.
  await randomSampling.updateAndGetActiveProofPeriodStartBlock();
}
