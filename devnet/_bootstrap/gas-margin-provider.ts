import { ethers } from 'ethers';

/**
 * The devnet's chain, for a suite that sends transactions.
 *
 * ethers puts the exact estimate into a transaction as its gas limit. The devnet mines on
 * a timer and the nodes send transactions of their own, so another transaction can land
 * between the estimate and the block: a staking call then writes storage that the estimate
 * did not count and runs out of gas ("Transaction ran out of gas", `createConviction` in
 * the nightly run of 23 December). A fifth on top covers it, and unused gas is not charged.
 *
 * Every wallet connected to this provider gets the margin, so no suite has to pass a gas
 * limit of its own.
 */
export class GasMarginProvider extends ethers.JsonRpcProvider {
  override async estimateGas(tx: ethers.TransactionRequest): Promise<bigint> {
    const estimate = await super.estimateGas(tx);
    return estimate + estimate / 5n;
  }
}

/** A provider for the local devnet chain at `rpc`. */
export function devnetProvider(rpc: string): GasMarginProvider {
  return new GasMarginProvider(rpc, { chainId: 31337, name: 'localhost' });
}
