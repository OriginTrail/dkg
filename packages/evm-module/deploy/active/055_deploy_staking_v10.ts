import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

/**
 * V10 — deploys `StakingV10`, the V10 NFT-backed staking orchestrator.
 * Hub-registered so `DKGStakingConvictionNFT` can resolve it via
 * `hub.getContractAddress("StakingV10")` in its `initialize()`.
 *
 * D13 + D17 cleanup: `StakingV10.initialize()` no longer reads the V8
 * `Staking` or `DelegatorsInfo` contracts from the Hub — both are
 * unregistered in the V10 cutover (D3 absorbs DelegatorsInfo flags into
 * `ConvictionStakingStorage`; V10 has a native `_prepareForStakeChangeV10`
 * settlement helper so the V8 `Staking.prepareForStakeChange` cross-call
 * is gone). Dependencies trimmed accordingly.
 *
 * Hub registration name: left as `StakingV10` (distinct from the V8
 * `Staking` slot). Rationale: V10 staking is gated by `onlyConvictionNFT`
 * and not callable by generic external integrations, so the canonical
 * staker-facing address is `DKGStakingConvictionNFT`, not `StakingV10`.
 * The V8 `Staking` slot is un-registered (see script 998) rather than
 * aliased so any external integration still pointing at V8 `Staking`
 * fails loudly instead of silently calling a gated V10 function.
 */
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  await hre.helpers.deploy({
    newContractName: 'StakingV10',
  });
};

export default func;
func.tags = ['StakingV10', 'v10'];
func.dependencies = [
  // 10.2.0 — 000 first: once the Hub names a `PublishingPoolReductionStorage`,
  // no StakingV10 older than 10.2.0 may be left, and the run is refused before
  // anything deploys when it would.
  'ServiceSpendingBuilds',
  'Hub',
  'StakingStorage',
  'ConvictionStakingStorage',
  'Chronos',
  'RandomSamplingStorage',
  'ShardingTableStorage',
  'ShardingTable',
  'Ask',
  'ParametersStorage',
  'ProfileStorage',
  // v4.0.0 — `StakingV10.initialize()` resolves IdentityStorage for the
  // `onlyAdmin(identityId)` admin-key gate on the new operator-fee
  // withdrawal request/finalize/cancel API.
  'IdentityStorage',
  'Token',
  'EpochStorage',
  // 10.0.6 — `StakingV10.initialize()` resolves `StakingV10Ledger`, which
  // runs the operator-fee withdrawal and the V8 drains.
  'StakingV10Ledger',
  // 10.1.0 — a claim reads `QueryInferenceSettlement` (OT-RFC-27) from the
  // Hub, and the activation epoch from the storage it uses, where the Hub
  // holds a settlement, and skips the pool where it does not. They are not
  // dependencies here: a staking-only deploy runs without the pool, as on a
  // mainnet network other than Base and Gnosis, where 052c to 052f are
  // skipped. `998b` activates the pool once this contract reads it.
  // 10.2.0 — a claim reads `PublishingPoolReductionStorage` (052g) from the
  // Hub the same way, and reads each epoch's publishing pool net of it where
  // the Hub holds it. Not a dependency, for the same reason.
];
