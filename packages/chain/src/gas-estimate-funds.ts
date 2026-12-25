// SPDX-License-Identifier: Apache-2.0

/**
 * go-ethereum and its relatives cap a gas estimate at what the sender's balance buys at the offered
 * fee, and answer `gas required exceeds allowance (N)` when the call does not fit into N gas. An
 * empty wallet gets that answer (N is 0) instead of `insufficient funds`. The same words follow when
 * the block's gas limit or the endpoint's own cap is N, for a call that is too large or fails by
 * using up any gas, so the text alone says nothing about the wallet. The balance does: the wallet is
 * what holds the call back only if it buys no more than those N gas.
 */
import { statedGasAllowance } from './evm-adapter-errors.js';
import type { ethers } from 'ethers';
import type { EvmSigner } from './evm-signer.js';

/** The least gas any transaction uses. No block limit and no endpoint's cap is lower, only a balance is. */
const LEAST_TRANSACTION_GAS = 21_000n;

/**
 * The error of a gas estimate, as a refusal for funds when the signer's balance is what the estimate
 * failed on, and unchanged otherwise. `request` is what was estimated: with no fee in it, or a fee of
 * zero, no endpoint looks at the balance. Costs one balance read, and only after the text above.
 * An estimate precedes the signature, so a transaction refused here was never sent.
 */
export async function explainGasEstimateFailure(
  error: unknown,
  signer: EvmSigner,
  request: ethers.TransactionRequest,
): Promise<unknown> {
  const allowance = statedGasAllowance(error);
  const feePerGas = BigInt(request.maxFeePerGas ?? request.gasPrice ?? 0);
  if (allowance === undefined || feePerGas <= 0n) return error;
  const balance = await readBalance(signer);
  const walletIsShort = balance === undefined
    ? allowance < LEAST_TRANSACTION_GAS
    : (balance - BigInt(request.value ?? 0)) / feePerGas <= allowance;
  if (!walletIsShort) return error;
  return Object.assign(
    new Error(
      `insufficient funds for gas: the wallet's balance pays for at most ${allowance} gas at the current fee, and the transaction needs more`,
      { cause: error },
    ),
    { code: 'INSUFFICIENT_FUNDS' as const },
  );
}

async function readBalance(signer: EvmSigner): Promise<bigint | undefined> {
  try {
    return await signer.provider?.getBalance(signer.address);
  } catch {
    return undefined;
  }
}
