import { ethers } from 'ethers';

/**
 * The devnet's chain, for a suite that sends transactions.
 *
 * ethers puts the exact estimate into a transaction as its gas limit. The devnet mines on
 * a timer and the nodes send transactions of their own, so another transaction can land
 * between the estimate and the block: a staking call then writes storage that the estimate
 * did not count and runs out of gas ("Transaction ran out of gas", `createConviction` in
 * the nightly run of 23 December). A fifth on top was too little when a node's proof landed
 * in between (`withdraw`, 30 December), so it is a half. Unused gas is not charged.
 *
 * Every wallet connected to this provider gets the margin, so no suite has to pass a gas
 * limit of its own.
 */
export class GasMarginProvider extends ethers.JsonRpcProvider {
  override async estimateGas(tx: ethers.TransactionRequest): Promise<bigint> {
    const estimate = await super.estimateGas(tx);
    return estimate + estimate / 2n;
  }
}

/**
 * A provider for the local devnet chain at `rpc`.
 *
 * ethers answers a repeated question from its memory for a quarter of a second. The devnet
 * can mine two transactions of a wallet within that time, and the wallet then sent its next
 * one with the count from before ("nonce has already been used"). So nothing is remembered.
 */
export function devnetProvider(rpc: string): GasMarginProvider {
  return new GasMarginProvider(rpc, { chainId: 31337, name: 'localhost' }, { cacheTimeout: -1 });
}
