import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

/**
 * V10 — deploys `PublishingConviction`, the stateless logic contract
 * for publisher conviction accounts.
 *
 * Reads/writes `PublishingConvictionStorage` via `onlyContracts`. The
 * wrapper-driven write path is gated by `onlyConvictionNFT`
 * (`hub.getContractAddress("DKGPublishingConvictionNFT")`); the public
 * `settle(uint256)` entry point is permissionless.
 *
 * Hub-resolved deps wired in `initialize()`:
 *   - `PublishingConvictionStorage` (052a)
 *   - `EpochStorageV8`, `Chronos`, `ParametersStorage` (existing)
 *   - `ConvictionStakingStorage` (049b) — TRAC vault the protocol
 *     treasury fee is paid out of via `transferStake`.
 *   - `ShardingTableStorage` (006) — OT-RFC-51: `nodeExists` validation for
 *     a designated primary node on `createAccount` / `setPrimaryNode`.
 *
 * Mirror of staking pattern: stateless logic contract sits between the
 * NFT wrapper and the dedicated storage. Logic can be redeployed
 * without touching account state — Hub re-registration plus
 * `initialize()` re-bind is enough.
 *
 * 10.5.0 runs service spends while a protocol treasury is set and leaves the
 * treasury fee to `ServiceSubscriptions` 1.5.0: deploy the two together. 000
 * refuses a run that would leave them apart.
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  await hre.helpers.deploy({
    newContractName: 'PublishingConviction',
  });
};

export default func;
func.tags = ['PublishingConviction', 'v10'];
func.dependencies = [
  // 10.4.0 — 000 first: this build needs ServiceSubscriptions 1.4.0 (1.5.0 from
  // 10.5.0) and a StakingV10 and a StakingKPI from 10.2.0 on, and the run is
  // refused before anything deploys when it would leave them older.
  'ServiceSpendingBuilds',
  'Hub',
  'PublishingConvictionStorage',
  'EpochStorage',
  'Chronos',
  'ParametersStorage',
  'ConvictionStakingStorage',
  // OT-RFC-51: needed for `nodeExists` validation in `initialize()`'s
  // `ShardingTableStorage` dependency + `createAccount`/`setPrimaryNode`.
  'ShardingTableStorage',
  // 10.4.0 — the storage it records base service spends in (052g): a run that
  // deploys this build deploys that storage too, or reuses the one the Hub
  // names. It is read from the Hub at each use, so the order does not matter.
  'ServiceSpendingStorage',
];
