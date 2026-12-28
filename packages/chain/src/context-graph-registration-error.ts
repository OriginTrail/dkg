// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import { isChainRpcTransportError } from './chain-rpc-transport-error.js';
import { enrichEvmError, errorCode, isInsufficientFundsError } from './evm-adapter-errors.js';
import { isTransactionNotSubmitted } from './transaction-submission.js';

const DEFINITIVE_CONTEXT_GRAPH_REGISTRATION_ERROR_CODES = new Set([
  'ACTION_REJECTED',
  'CALL_EXCEPTION',
  'INSUFFICIENT_FUNDS',
  'INVALID_ARGUMENT',
  'UNPREDICTABLE_GAS_LIMIT',
]);

export type ContextGraphRegistrationFailureDisposition =
  | 'definitive-failure'
  | 'outcome-ambiguous';

interface ContextGraphRegistrationFailureLike {
  code?: unknown;
  txHash?: unknown;
  receipt?: { status?: unknown };
  contextGraphRegistrationSubmitted?: unknown;
}

/**
 * Classify a failed Context Graph registration at the chain boundary.
 *
 * The agent owns the durable transition, but it must not interpret provider or
 * EVM error shapes. Only a chain-owned definitive verdict permits the durable
 * pending fence to return to `unregistered`.
 */
export function classifyContextGraphRegistrationFailure(
  error: unknown,
): ContextGraphRegistrationFailureDisposition {
  if (!error || typeof error !== 'object') return 'outcome-ambiguous';
  const record = error as ContextGraphRegistrationFailureLike;
  // The registration, or the create transaction itself, was never sent: a
  // failure before the broadcast, such as a signer refusing to sign it.
  if (record.contextGraphRegistrationSubmitted === false || isTransactionNotSubmitted(error)) {
    return 'definitive-failure';
  }
  if (record.receipt?.status === 0) return 'definitive-failure';
  const code = typeof record.code === 'string' ? record.code : '';
  if (DEFINITIVE_CONTEXT_GRAPH_REGISTRATION_ERROR_CODES.has(code)) {
    return 'definitive-failure';
  }
  // A transport failure before the adapter has a signed/broadcast transaction
  // hash is pre-submission. Once a hash exists, or receipt lookup itself
  // failed, the registration outcome remains ambiguous.
  if (isChainRpcTransportError(error)) {
    return error.code !== 'RPC_RECEIPT_LOOKUP_FAILED'
      && typeof error.txHash !== 'string'
      ? 'definitive-failure'
      : 'outcome-ambiguous';
  }
  return 'outcome-ambiguous';
}

/** Mark a preparatory failure as occurring before registration submission. */
export function markContextGraphRegistrationNotSubmitted(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  if (Object.isExtensible(failure)) {
    Object.defineProperty(failure, 'contextGraphRegistrationSubmitted', {
      configurable: true,
      enumerable: false,
      value: false,
    });
    return failure;
  }
  return Object.assign(
    new Error(failure.message, { cause: error }),
    { contextGraphRegistrationSubmitted: false as const },
  );
}

/**
 * A registration refused for lack of funds names the wallet that was to pay for it. That is the
 * adapter's primary signer, while the publication waiting for the registration may be paid by
 * another wallet, whose funds this refusal says nothing about. The address is a non-enumerable
 * property and stays out of the message.
 *
 * Without native gas the node or the adapter refuses the transaction, and the error is not replaced,
 * so {@link classifyContextGraphRegistrationFailure} reads it as before. Without TRAC for the
 * deposit the contract reverts `TooLowBalance` when the gas is estimated, before anything is signed.
 * That becomes a refusal for funds as well, with the revert as its cause. It says that only the
 * deposit is missing: the wallet may still have what other transactions cost. Any other error is
 * untouched, also the same revert as the answer to a send: an earlier endpoint may have taken that
 * registration, and paying for it can be what emptied the wallet.
 */
export function nameRefusedRegistrationWallet<T>(error: T, walletAddress: string): T | Error {
  const deposit = depositShortfall(error);
  if (deposit) {
    return Object.defineProperties(
      Object.assign(new Error(
        `${CANNOT_PAY}: insufficient funds, TRAC is missing. The registration deposit is `
        + `${ethers.formatEther(deposit.required)} TRAC, and the wallet holds ${ethers.formatEther(deposit.held)} TRAC.`,
        { cause: error },
      ), { code: 'INSUFFICIENT_FUNDS' as const }),
      { refusedWalletAddress: hidden(walletAddress), refusedForDeposit: hidden(true) },
    );
  }
  if (!(error instanceof Error) || !Object.isExtensible(error) || !isInsufficientFundsError(error)) return error;
  Object.defineProperty(error, 'refusedWalletAddress', hidden(walletAddress));
  try {
    error.message = `${CANNOT_PAY}: ${error.message}`;
  } catch {
    // A read-only message stays as it is.
  }
  return error;
}

const CANNOT_PAY = 'The node\'s primary wallet cannot pay for registering the Context Graph';

const hidden = (value: unknown): PropertyDescriptor => ({ configurable: true, enumerable: false, value });

/**
 * What the contract found in the wallet and what it wanted, from its `TooLowBalance(token, balance, expected)`.
 * Only an estimate's revert is a `CALL_EXCEPTION` with that data; ethers gives a refused send another code.
 */
function depositShortfall(error: unknown): { held: bigint; required: bigint } | undefined {
  if (errorCode(error) !== 'CALL_EXCEPTION' || enrichEvmError(error) !== 'TooLowBalance') return undefined;
  const { args } = (error as { revert: { args: ArrayLike<unknown> } }).revert;
  return { held: BigInt(args[1] as bigint), required: BigInt(args[2] as bigint) };
}
