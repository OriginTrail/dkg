// SPDX-License-Identifier: Apache-2.0
import { signerWalletKey } from './signer-wallet-key.js';

/**
 * TRAC that this node's own transactions will take from an allowance once they are mined.
 *
 * A wallet's next write is prepared as soon as an endpoint accepts the last one. The endpoint then
 * counts that transaction, but answers the allowance and the gas estimate from the latest block,
 * where nothing is spent yet. A second publish would find the allowance of the first, pass its
 * estimate, and revert once both are mined, for gas.
 *
 * So the allowance a write reads is taken as lower by what is on its way. If that is too little, the
 * write approves for itself. Its approval has the higher nonce, so the first publish is mined before
 * it and spends the old allowance; the write is prepared after the approval's receipt, which also
 * proves that everything before it is mined.
 */

import type { Contract, ethers } from 'ethers';
import type { EvmSigner } from './evm-signer.js';
import type { BeforeRegistrationBroadcast } from './context-graph-registration-transaction.js';
import type { GasLimitBufferOptions } from './gas-limit-buffer.js';
import { isInsufficientFundsError } from './evm-adapter-errors.js';
import { isTransactionNotSubmitted } from './transaction-submission.js';
import { isChainWriteAheadHookError } from './write-ahead-hook-error.js';

export type ContractWriteSender = (
  contract: Contract,
  method: string,
  args: readonly unknown[],
  signer: EvmSigner,
  label: string,
  opts?: ContractWriteOptions,
) => Promise<ethers.TransactionReceipt>;

export interface ContractWriteOptions extends GasLimitBufferOptions {
  /** The most TRAC the called contract may take from the wallet's allowance for it. */
  spendsTrac?: bigint;
  /** Runs in the wallet's lane before the write is prepared, with the lane's own sender. */
  approveFirst?: (send: ContractWriteSender) => Promise<void>;
  /** Runs once this write is signed, before it is sent; not for the approval. If it fails, nothing is sent. */
  beforeBroadcast?: BeforeRegistrationBroadcast;
}

/** Did this error end the write before an endpoint can have taken it? A used nonce doesn't prove that. */
export function isSurelyNotSent(err: unknown): boolean {
  const { mayHaveBeenAccepted } = (err ?? {}) as { mayHaveBeenAccepted?: unknown };
  if (mayHaveBeenAccepted !== undefined) return mayHaveBeenAccepted === false;
  return isTransactionNotSubmitted(err) || isChainWriteAheadHookError(err) || isInsufficientFundsError(err);
}

interface Spend {
  readonly spender: string;
  readonly amount: bigint;
  /** The lane that prepared it has ended, and it is sent or may be. */
  sent: boolean;
}

export class UnminedSpends {
  private readonly byWallet = new Map<string, Map<number, Spend>>();

  /**
   * A write is prepared; the contract it calls is the one that spends. Kept from here on, not from
   * the accepted broadcast, so that a send with an unknown outcome counts, too.
   */
  record(wallet: string, transaction: ethers.TransactionRequest, amount = 0n): void {
    if (amount === 0n || transaction.nonce == null) return;
    const spends = this.byWallet.get(signerWalletKey(wallet)) ?? new Map<number, Spend>();
    this.byWallet.set(signerWalletKey(wallet), spends.set(transaction.nonce, {
      spender: String(transaction.to).toLowerCase(), amount, sent: false,
    }));
  }

  /** Run a wallet's lane, and forget the write it prepared when that was surely never sent. */
  async inLane<T>(wallet: string, lane: () => Promise<T>): Promise<T> {
    let notSent = false;
    try {
      return await lane();
    } catch (err) {
      notSent = isSurelyNotSent(err);
      throw err;
    } finally {
      const spends = this.byWallet.get(signerWalletKey(wallet));
      for (const [nonce, spend] of spends ?? []) {
        if (notSent && !spend.sent) spends!.delete(nonce);
        else spend.sent = true;
      }
    }
  }

  /** What this wallet's transactions without a receipt may still take from `spender`'s allowance. */
  total(wallet: string, spender: string): bigint {
    let total = 0n;
    for (const spend of this.byWallet.get(signerWalletKey(wallet))?.values() ?? []) {
      if (spend.spender === spender.toLowerCase()) total += spend.amount;
    }
    return total;
  }

  /** Pass on the end of a receipt wait. With a receipt, reverted or not, every lower nonce is mined, too. */
  async settledBy<T>(wallet: string, nonce: number | undefined, wait: Promise<T>): Promise<T> {
    let receipt: unknown;
    try {
      const mined = await wait;
      receipt = mined;
      return mined;
    } catch (err) {
      receipt = (err as { receipt?: unknown } | undefined)?.receipt;
      throw err;
    } finally {
      if (receipt && nonce !== undefined) this.mined(wallet, nonce);
    }
  }

  private mined(wallet: string, nonce: number): void {
    const spends = this.byWallet.get(signerWalletKey(wallet));
    for (const spent of spends?.keys() ?? []) {
      if (spent <= nonce) spends!.delete(spent);
    }
  }
}
