// SPDX-License-Identifier: Apache-2.0

/**
 * A node's operator fee for an epoch on the EVM adapter (`MarketplaceChain.getOperatorFee`, marketplace.ts), from
 * `ProfileStorage`, `ParametersStorage` and `ConvictionStakingStorage`, and the split a claim made of the node's
 * reward once a claim took the fee.
 *
 * Mixin holder beside `evm-adapter-marketplace.ts`, mixed into `EVMChainAdapter` with `applyMixins`
 * (evm-adapter.ts). It has a module of its own so that one stays within the line limit on source files.
 */

import { EVMChainAdapterBase } from './evm-adapter-base.js';
import type { EVMChainAdapter } from './evm-adapter.js';
import type { OperatorFee } from './marketplace.js';

/**
 * The node's reward a claim split, from the numbers the chain keeps (`OperatorFee.claimed`): `publishing`, the node's
 * share of the publishing pool, `gross`, its query/inference gross, and `net`, what the claim left for the delegators.
 * A claim made while the query/inference settlement was out of the Hub split `publishing` alone, and the chain does
 * not say so: it is told by `net`, when that is what `publishing` alone leaves at the epoch's `fee` over the largest
 * fee now, `max`, as a claim floors it, and not what the whole reward leaves. Two cases read as the whole reward, as
 * they cannot be told apart: a largest fee changed since the claim, under which neither may match, and a fee equal to
 * the largest fee, which leaves nothing either way. So does a largest fee of 0 now.
 */
export function claimedSplit(publishing: bigint, gross: bigint, fee: bigint, max: bigint, net: bigint): NonNullable<OperatorFee['claimed']> {
  const whole = publishing + gross;
  const left = (reward: bigint) => reward - (reward * fee) / max;
  if (max > 0n && left(publishing) === net && left(whole) !== net) return { nodeReward: publishing, net, withoutQueryInference: true };
  return { nodeReward: whole, net };
}

export class MarketplaceOperatorFeeMethods extends EVMChainAdapterBase {
  async getOperatorFee(this: EVMChainAdapter, identityId: bigint, epoch: number): Promise<OperatorFee> {
    await this.init();
    const names = ['ProfileStorage', 'Chronos', 'ParametersStorage', 'ConvictionStakingStorage'];
    const [profiles, chronos, parameters, stakes] = await Promise.all(names.map((name) => this.resolveContract(name)));
    const lastSecond = BigInt(await this.readContract(chronos!, 'chronos.timestampForEpoch', 'timestampForEpoch', epoch + 1)) - 1n;
    const [fee, max, claimed] = await Promise.all([
      this.readContract(profiles!, 'profileStorage.getOperatorFeePercentageByTimestampReverse', 'getOperatorFeePercentageByTimestampReverse', identityId, lastSecond),
      this.readContract(parameters!, 'parametersStorage.maxOperatorFee', 'maxOperatorFee'),
      this.readContract(stakes!, 'convictionStakingStorage.isOperatorFeeClaimedForEpoch', 'isOperatorFeeClaimedForEpoch', identityId, epoch),
    ]);
    if (!claimed) return { fee: BigInt(fee), max: BigInt(max) };
    // The node's reward as the claim split it (`StakingV10._nodeEpochReward`): its score's share of the publishing pool,
    // and its query/inference gross, 0 before the activation epoch, unless the settlement was out of the Hub then
    // (`claimedSplit`). Both are final once the epoch has ended: contracts credit the publishing pool only from the
    // current epoch on, and a batch lands only in its own epoch.
    const [epochs, samples] = await Promise.all([this.resolveContract('EpochStorageV8', 'EpochStorage'), this.resolveContract('RandomSamplingStorage')]);
    const [pool, score, all, gross, net] = await Promise.all([
      this.readContract(epochs, 'epochStorage.getEpochPool', 'getEpochPool', 1, epoch),
      this.getNodeEpochScore(epoch, identityId),
      this.readContract(samples, 'randomSamplingStorage.getAllNodesEpochScore', 'getAllNodesEpochScore', epoch),
      this.queryInferenceGross(epoch, identityId),
      this.readContract(stakes!, 'convictionStakingStorage.getNetNodeEpochRewards', 'getNetNodeEpochRewards', identityId, epoch),
    ]);
    const publishing = BigInt(all) > 0n ? (BigInt(pool) * score) / BigInt(all) : 0n;
    return { fee: BigInt(fee), max: BigInt(max), claimed: claimedSplit(publishing, gross, BigInt(fee), BigInt(max), BigInt(net)) };
  }
}
