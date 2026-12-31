// SPDX-License-Identifier: Apache-2.0

/**
 * A publish whose wallet turns out to be short of gas money while another wallet of this node can pay.
 *
 * What a publish costs in gas is known only once its transaction is prepared, long after its wallet
 * was chosen. So the prepared cost is compared with the wallet's balance before anything is signed.
 * If the wallet can't pay, nothing of the publish has left the node: the wallet's lane ends, its nonce
 * was only read, and another wallet can send the same publish. The confirmations of the storage nodes
 * and the author's signature name no payer.
 *
 * A refusal by the send itself is different. The transaction is signed and its hash recorded by then,
 * and an endpoint asked before may have taken it. Such a publish stays with its wallet, and so does
 * one that ends in a timeout or a lost connection. For the wallet's next own attempt there is a note,
 * {@link ShortWallets}: it lets wallets that can pay go first, and never rules this one out.
 */
import { ethers } from 'ethers';
import {
  enrichEvmError, errorCode, errorMessage, isCausedByRemoteSigner, isInsufficientFundsError, type PublishGasNeed,
} from './evm-adapter-errors.js';
import { RPC_READ_STALL_TIMEOUT_MS } from './evm-adapter-constants.js';
import { collectEvmErrorText } from './evm-error-text.js';
import type { EvmSigner } from './evm-signer.js';
import { refusedForFunds } from './gas-estimate-funds.js';
import type { PreparedTransaction } from './rpc-failover-client.js';
import { withRpcRequestTimeout } from './rpc-request-transport.js';

/** What a refusal says about the wallet's gas money, in wei. */
export interface GasShortfall {
  readonly balance: bigint;
  /** What the refused transaction can cost at most. */
  readonly cost: bigint;
  /** What the wallet's transactions on their way can cost, where the endpoint counts them. */
  readonly queued: bigint;
}

/** Was a transaction refused because its wallet can't pay the gas? A contract's revert never is that. */
export function isGasRefusal(err: unknown): boolean {
  return isInsufficientFundsError(err) && errorCode(err) !== 'CALL_EXCEPTION'
    && !/\brevert/i.test(errorMessage(err)) && !isCausedByRemoteSigner(err);
}

/** The numbers in a refusal, in the wordings of the endpoints and of our own check. */
export function statedShortfall(err: unknown): GasShortfall | undefined {
  const text = collectEvmErrorText(err);
  const short = /\bhave (\d+) want (\d+)/.exec(text);
  if (short) return { balance: BigInt(short[1]!), cost: BigInt(short[2]!), queued: 0n };
  const long = /\bbalance (\d+)(?:, queued cost (\d+))?, tx cost (\d+)/.exec(text);
  return long ? { balance: BigInt(long[1]!), queued: BigInt(long[2] ?? 0), cost: BigInt(long[3]!) } : undefined;
}

const refusedUnsigned = new WeakSet<object>();

/** Keeps in mind that this refusal came before the signature. Any other error is passed on as it is. */
export function refusedBeforeSigning<T>(err: T): T {
  if (typeof err === 'object' && err !== null && isGasRefusal(err)) refusedUnsigned.add(err);
  return err;
}

const refusedApprovals = new WeakSet<object>();

/** Keeps in mind that this refusal is about a TRAC approval: what it costs is not what the write after it needs. */
export function refusedApproval<T>(err: T): T {
  if (typeof err === 'object' && err !== null && isGasRefusal(err)) refusedApprovals.add(err);
  return err;
}

/** The gas money a refusal asks for, and whether that is for the approval alone. */
export function statedGasNeed(err: unknown): PublishGasNeed | undefined {
  const shortfall = isGasRefusal(err) ? statedShortfall(err) : undefined;
  return shortfall && { costWei: shortfall.cost, approvalOnly: refusedApprovals.has(err as object) };
}

/**
 * Refuse a prepared transaction that its wallet can't pay for. `knownBalance`, of any age, saves the
 * read when it is at least twice the cost. The balance comes from the endpoint that prepared the
 * transaction and would get it first. When it can't be read, the transaction goes on.
 */
export async function refuseWhenShortOfGas(
  { transaction, signer }: PreparedTransaction,
  knownBalance: bigint | null | undefined,
): Promise<void> {
  const feePerGas = transaction.maxFeePerGas ?? transaction.gasPrice;
  if (transaction.gasLimit == null || feePerGas == null) return;
  const cost = BigInt(transaction.gasLimit) * BigInt(feePerGas) + BigInt(transaction.value ?? 0);
  if (knownBalance != null && knownBalance >= 2n * cost) return;
  const balance = await withRpcRequestTimeout(
    RPC_READ_STALL_TIMEOUT_MS, 'publish wallet balance', async () => signer.provider!.getBalance(signer.address),
  ).catch(() => undefined);
  if (balance === undefined || balance >= cost) return;
  throw refusedBeforeSigning(refusedForFunds(balance, cost));
}

/**
 * Send with the first wallet, and after a refusal before the signature with the one `next` names, each
 * wallet once at most. Every other failure is final, and so is that of the last wallet; `explain`
 * makes the error for the caller.
 */
export async function sendFromPayingWallet<T>(first: EvmSigner, steps: {
  send: (payer: EvmSigner) => Promise<T>;
  /** Another wallet that can pay, or undefined. If it fails, there is none. */
  next: (tried: readonly EvmSigner[], refusal: unknown) => Promise<EvmSigner | undefined>;
  explain: (err: unknown, payer: EvmSigner) => Promise<unknown>;
}): Promise<{ payer: EvmSigner; sent: T }> {
  const tried = [first];
  for (;;) {
    const payer = tried.at(-1)!;
    try {
      return { payer, sent: await steps.send(payer) };
    } catch (err) {
      const next = refusedUnsigned.has(err as object)
        ? await steps.next(tried, err).catch(() => undefined) : undefined;
      if (!next || tried.includes(next)) throw await steps.explain(err, payer);
      console.warn(
        `[chain] wallet ${payer.address} cannot pay the gas of this publish (${errorMessage(err)}); `
        + `nothing was signed, and wallet ${next.address} sends it instead`,
      );
      tried.push(next);
    }
  }
}

const NOTE_KEPT_MS = 60 * 60_000;

/**
 * Wallets that were just refused for gas money. Selection only asks whether a wallet holds any at all,
 * so without this the next attempt could pick the same one again.
 */
export class ShortWallets {
  private readonly notes = new Map<string, { needs?: bigint; had?: bigint; until: number }>();

  note(address: string, shortfall: GasShortfall | undefined, knownBalance: bigint | null | undefined): void {
    this.notes.set(address.toLowerCase(), {
      needs: shortfall && shortfall.cost + shortfall.queued,
      had: shortfall?.balance ?? knownBalance ?? undefined,
      until: Date.now() + NOTE_KEPT_MS,
    });
  }

  /** The same candidates in their order, those with a note last. A choice by lane still goes by the lane first. */
  preferPaying<T extends { candidate: { address: string }; funding: { native: bigint | null } }>(candidates: T[]): T[] {
    const paying = candidates.filter(({ candidate, funding }) => !this.isShort(candidate.address, funding.native));
    return [...paying, ...candidates.filter((candidate) => !paying.includes(candidate))];
  }

  /** A note ends when the balance covers the cost, or has grown if no cost was stated, and after an hour. */
  private isShort(address: string, balance: bigint | null): boolean {
    const note = this.notes.get(address.toLowerCase());
    if (!note) return false;
    const over = Date.now() >= note.until || (balance !== null
      && (note.needs !== undefined ? balance >= note.needs : note.had !== undefined && balance > note.had));
    if (over) this.notes.delete(address.toLowerCase());
    return !over;
  }
}

/**
 * An update stays with its wallet, so its refusal says which wallet to top up and what it needs. The
 * error keeps its code, its text and its cause. One that isn't about the wallet's funds is untouched.
 */
export function nameWalletShortForUpdate(err: unknown, address: string): unknown {
  if (!(err instanceof Error)) return err;
  const missing = missingForUpdate(err);
  if (missing === undefined) return err;
  try {
    err.message = `Wallet ${address} cannot pay for this update: ${missing}. `
      + `Top up this wallet and try again. (${err.message})`;
  } catch {
    // A read-only message stays as it is.
  }
  return err;
}

function missingForUpdate(err: Error): string | undefined {
  if (isGasRefusal(err)) {
    const shortfall = statedShortfall(err);
    if (!shortfall) return 'it has too little of the network\'s gas token';
    const needs = ethers.formatEther(shortfall.cost + shortfall.queued);
    return `it holds ${ethers.formatEther(shortfall.balance)} of the network's gas token, and ${refusedApprovals.has(err)
      ? `the TRAC approval alone needs up to ${needs}, with the update itself on top` : `the transaction needs up to ${needs}`}`;
  }
  // The contract's TooLowBalance(token, balance, expected); an estimate's revert comes before the signature.
  if (errorCode(err) !== 'CALL_EXCEPTION' || enrichEvmError(err) !== 'TooLowBalance') return undefined;
  const { args } = (err as unknown as { revert: { args: ArrayLike<bigint> } }).revert;
  return `it holds ${ethers.formatEther(args[1]!)} TRAC, and the update needs ${ethers.formatEther(args[2]!)} TRAC`;
}
