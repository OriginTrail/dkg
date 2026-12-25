// SPDX-License-Identifier: Apache-2.0

/**
 * An endpoint caps a gas estimate at what the sender's balance buys at the offered fee. A wallet that
 * is short of gas money therefore fails the estimate, and the answer seldom says why: `gas required
 * exceeds allowance (0)` when it is empty, `out of gas: gas required exceeds: 30000` or a bare
 * `execution reverted` when it holds a little. A call that is too large or fails by itself gets the
 * same words. So we don't go by them: an estimate without fees looks at no balance. If the call fails
 * there too, the call is the reason. If it passes, its gas says what the wallet has to pay for.
 */
import type { ethers } from 'ethers';
import { enrichEvmError, errorCode, statedGasAllowance } from './evm-adapter-errors.js';
import type { EvmSigner } from './evm-signer.js';

/** The least gas any transaction uses. No block limit and no endpoint's cap is lower, only a balance is. */
const LEAST_TRANSACTION_GAS = 21_000n;

/**
 * `signer.populateTransaction(request)`, which estimates the gas, with a wallet that cannot pay
 * reported as `INSUFFICIENT_FUNDS`. Only an estimate that carries a fee and fails without revert data
 * costs more: one estimate without the fee and, if that passes, one balance read. When one of these
 * two reads fails in transport, that failure is thrown: nothing is decided, so the next endpoint is asked.
 * An estimate precedes the signature, so a transaction refused here was never sent.
 */
export async function populateWithinFunds(
  signer: EvmSigner,
  request: ethers.TransactionRequest,
): Promise<ethers.TransactionLike<string>> {
  try {
    return await signer.populateTransaction(request);
  } catch (error) {
    const feePerGas = BigInt(request.maxFeePerGas ?? request.gasPrice ?? 0);
    if (feePerGas <= 0n || !isUnexplainedEstimateFailure(error)) throw error;
    const allowance = statedGasAllowance(error);
    // Before any read: a top-up since the estimate would make the balance look sufficient.
    if (allowance !== undefined && allowance < LEAST_TRANSACTION_GAS) {
      throw refusedForFunds(`the wallet's balance pays for at most ${allowance} gas at the current fee, and the transaction needs more`, error);
    }
    const gasLimit = await estimateWithoutFees(signer, request, error);
    const balance = await signer.provider!.getBalance(signer.address);
    const cost = gasLimit * feePerGas + BigInt(request.value ?? 0);
    // The publish queue reads the cost from this wording, and waits until the balance covers it.
    if (balance < cost) throw refusedForFunds(`balance ${balance}, tx cost ${cost}`, error);
    // The wallet can pay by now: a top-up since, or an endpoint that was a block behind.
    return signer.populateTransaction({ ...request, gasLimit });
  }
}

/** The gas of the call itself. If it fails as well, with its own reason or, when it has none, as before. */
async function estimateWithoutFees(
  signer: EvmSigner,
  request: ethers.TransactionRequest,
  failure: unknown,
): Promise<bigint> {
  const { type: _type, gasPrice: _gasPrice, maxFeePerGas: _maxFee, maxPriorityFeePerGas: _tip, ...call } = request;
  try {
    return await signer.estimateGas(call);
  } catch (error) {
    throw isUnexplainedEstimateFailure(error) ? failure : error;
  }
}

/** ethers makes a revert without data of every answer to an estimate that it does not know. */
function isUnexplainedEstimateFailure(error: unknown): boolean {
  if (errorCode(error) !== 'CALL_EXCEPTION') return false;
  const { action, data } = error as { action?: unknown; data?: unknown };
  return action === 'estimateGas' && (data ?? '0x') === '0x' && enrichEvmError(error) === null;
}

function refusedForFunds(detail: string, cause: unknown): Error {
  return Object.assign(new Error(`insufficient funds for gas: ${detail}`, { cause }), { code: 'INSUFFICIENT_FUNDS' as const });
}
