// Accounts that PublishingConviction 10.0.8 or 10.1.0 scheduled: those builds
// booked every billing window's budget to the staker pool when the account was
// created (or at an older account's first touch), and left `lastSettledWindow`
// at the lock. Since 10.2.0 no path writes such a schedule, so the suites make
// these accounts with PublishingConvictionScheduleHarness, which runs the
// contract's own per-window booking over every window at once.

import hre from 'hardhat';

import { Chronos, Hub, PublishingConvictionScheduleHarness, ServiceSpendingStorage } from '../../typechain';
import { prorateActiveSink } from './emission-model';

/**
 * Deploy the harness, register it in the Hub's contract set under its own name
 * (so its storage writes pass `onlyContracts`) and initialize it through
 * `Hub.forwardCall`, as the development deploy initializes a logic contract.
 */
export async function deployScheduleHarness(hub: Hub): Promise<PublishingConvictionScheduleHarness> {
  const factory = await hre.ethers.getContractFactory('PublishingConvictionScheduleHarness');
  const harness = (await factory.deploy(await hub.getAddress())) as unknown as PublishingConvictionScheduleHarness;
  await harness.waitForDeployment();
  const address = await harness.getAddress();
  await hub.setContractAddress('PublishingConvictionScheduleHarness', address);
  await hub.forwardCall(address, harness.interface.encodeFunctionData('initialize'));
  return harness;
}

/**
 * Deploy `ServiceSpendingStorage` and register it in the Hub's contract
 * set, as the development deploy does (052g). It has no `initialize()`, and its
 * cap is 0 until the Hub owner sets one.
 */
export async function registerServiceSpendingStorage(hub: Hub): Promise<ServiceSpendingStorage> {
  const factory = await hre.ethers.getContractFactory('ServiceSpendingStorage');
  const storage = (await factory.deploy(await hub.getAddress())) as unknown as ServiceSpendingStorage;
  await storage.waitForDeployment();
  await hub.setContractAddress('ServiceSpendingStorage', await storage.getAddress());
  return storage;
}

/**
 * The curve along which PublishingConviction 10.4.0 records `amount`, a base
 * spend of billing window `window`, as moved from the staker pool: `prorateActiveSink` from
 * the window's close, anchored in the epoch it closes in, one amount per epoch
 * over `lock` + 1 epochs, as the 10.0.8 schedule booked the window.
 */
export async function spendCurve(
  chronos: Chronos,
  createdAt: bigint,
  window: bigint,
  amount: bigint,
  lock: bigint,
  epLen: bigint,
): Promise<{ firstEpoch: bigint; perEpoch: bigint[] }> {
  const closeTs = createdAt + (window + 1n) * epLen;
  const firstEpoch = await chronos.epochAtTimestamp(closeTs);
  const next = await chronos.timestampForEpoch(firstEpoch + 1n);
  const perEpoch = Array.from({ length: Number(lock) + 1 }, () => 0n);
  for (const r of prorateActiveSink(amount, firstEpoch, lock, epLen, next > closeTs ? next - closeTs : 0n)) {
    for (let e = r.start; e <= r.end; e++) perEpoch[Number(e - firstEpoch)] += r.amount / (r.end - r.start + 1n);
  }
  return { firstEpoch, perEpoch };
}
