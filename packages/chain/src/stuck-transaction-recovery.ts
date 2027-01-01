// SPDX-License-Identifier: Apache-2.0

/**
 * Speed-up of a broadcast transaction that stays unmined while it holds its
 * account's next nonce.
 *
 * Such a transaction blocks every later transaction of the same wallet, so
 * abandoning it at the receipt deadline leaves the wallet stuck for as long as
 * the fee market stays above it: on 2026-10-20 six Gnosis publishes signed at
 * 614-736 wei sat behind a base fee of 4.9M-36M wei and kept three wallets'
 * later transactions queued for hours. Instead, while the receipt wait runs,
 * the transaction is re-signed at its own nonce with higher fees and
 * broadcast again, and the wait then accepts the receipt of whichever of the
 * hashes is mined; same calldata, so either one is the same operation.
 *
 * Each check reads the account's mined nonce count ("latest") and the latest
 * base fee from one endpoint:
 *
 * | account nonce vs ours | before the deadline           | at the deadline                     |
 * |-----------------------|-------------------------------|-------------------------------------|
 * | equal: next to mine   | replace if priced below base, | replace and renew the deadline      |
 * |                       | send again if forgotten       |                                     |
 * | lower: queued behind  | wait                          | renew the deadline (still ours)     |
 * | higher: slot consumed | wait (our receipt may follow) | look every hash up once more, then  |
 * |                       |                               | give up: the timeout surfaces       |
 *
 * An endpoint can accept a transaction and forget it. Nothing would mine it then until the deadline
 * replaces it, and every later write of the wallet would wait for that. So a write that holds its
 * wallet's lane is sent again as soon as a check finds that the endpoint doesn't count it (its
 * pending count is not above our nonce). The same signed bytes go out: they have the same hash, and
 * the chain takes them once, so sending them too often costs nothing. The lane itself is never given
 * up earlier: the next write would get the number of a transaction that may still be mined. Outside
 * the lane another write of the wallet may have that number by now, so nothing is sent again there.
 *
 * Replacing does not change the nonce, so it never races the wallet's nonce
 * lane: every later transaction already holds a higher one. A replacement that
 * cannot be made or sent is logged and never becomes the operation's error;
 * the original may still be mined, so the outcome stays the receipt wait's.
 * Once its broadcast starts, a replacement counts as possibly sent, whatever
 * the broadcast reports: an endpoint that took it can lose its answer and a
 * later one then reject it, so its hash is polled and waited for.
 */

import type { JsonRpcProvider, TransactionReceipt } from 'ethers';
import type { ReplacementBroadcastSignal } from './chain-adapter.js';
import { errorMessage } from './evm-adapter-errors.js';
import { assertSuccessfulReceipt } from './evm-adapter-rpc.js';
import { RPC_READ_STALL_TIMEOUT_MS, RPC_RECEIPT_POLL_INTERVAL_MS } from './evm-adapter-constants.js';
import { applyTransactionFeeCap } from './evm-fee-cap.js';
import {
  type ChainFeeFloor,
  type Eip1559Fees,
  isAcceptedReplacement,
  priceEip1559Fees,
  readSuggestedPriorityFee,
  replacementFees,
  replacementTransactionRequest,
  signedEip1559Fees,
} from './evm-fee-policy.js';
import { signTransactionOnce, type EvmSigner } from './evm-signer.js';
import { shortRpcText } from './rpc-failover-log.js';
import { waitForReceiptWithDeadline, type ReceiptRecoveryOutcome, type WaitForReceiptWithDeadlineOptions } from './receipt-wait.js';

/** How often a pending transaction is checked against the account nonce and base fee. */
export const STUCK_TRANSACTION_CHECK_INTERVAL_MS = 30_000;

/**
 * Absolute budget of each recovery read, also after the receipt deadline: the
 * receipt wait awaits its checks, so a stalled read on a single-RPC node (whose
 * reads are otherwise uncapped) must not hold up the wait or a wallet lane.
 */
export const STUCK_TRANSACTION_READ_BUDGET_MS = RPC_READ_STALL_TIMEOUT_MS;

/** Most same-nonce replacements one transaction gets. */
export const MAX_STUCK_TRANSACTION_REPLACEMENTS = 5;

/**
 * Most times the receipt deadline is renewed for a transaction that still
 * holds its nonce, so a wait lasts at most three receipt timeouts.
 */
export const MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS = 2;

/**
 * The check interval for a receipt timeout: the default for real timeouts,
 * and a quarter of the timeout for one shorter than four intervals.
 */
export function stuckTransactionCheckIntervalMs(receiptTimeoutMs: number): number {
  return Math.min(STUCK_TRANSACTION_CHECK_INTERVAL_MS, Math.max(1, Math.floor(receiptTimeoutMs / 4)));
}

export type StuckTransactionDecision =
  | { readonly action: 'wait' }
  | { readonly action: 'give-up' }
  | { readonly action: 'final-lookup' }
  | { readonly action: 'renew-deadline' }
  | { readonly action: 'send-again' }
  | { readonly action: 'replace'; readonly reason: 'underpriced' | 'unmined'; readonly renewDeadline: boolean };

/** What one check does; see the table in the module comment. */
export function decideStuckTransaction(input: {
  /** The nonce the transaction and its replacements carry. */
  readonly nonce: number;
  /** The account's mined nonce count at the chain head. */
  readonly latestNonce: number;
  /** The same count with the endpoint's waiting transactions, where it was read and answered. */
  readonly pendingNonce?: number;
  /** The latest block's base fee, or null when the chain reports none. */
  readonly baseFeePerGas: bigint | null;
  /** Fee cap of the latest accepted version, the one eligible for an identical resend. */
  readonly maxFeePerGas: bigint;
  readonly deadlineReached: boolean;
  readonly replacementsLeft: number;
  readonly renewalsLeft: number;
}): StuckTransactionDecision {
  if (input.latestNonce > input.nonce) {
    if (!input.deadlineReached) return { action: 'wait' };
    return { action: 'final-lookup' };
  }
  if (input.latestNonce < input.nonce) {
    if (!input.deadlineReached) return { action: 'wait' };
    return { action: input.renewalsLeft > 0 ? 'renew-deadline' : 'give-up' };
  }
  if (input.deadlineReached) {
    return input.replacementsLeft > 0 && input.renewalsLeft > 0
      ? { action: 'replace', reason: 'unmined', renewDeadline: true }
      : { action: 'give-up' };
  }
  const underpriced = input.baseFeePerGas !== null && input.maxFeePerGas < input.baseFeePerGas;
  if (underpriced) return input.replacementsLeft > 0
    ? { action: 'replace', reason: 'underpriced', renewDeadline: false }
    : { action: 'wait' };
  return input.pendingNonce !== undefined && input.pendingNonce <= input.nonce ? { action: 'send-again' } : { action: 'wait' };
}

/** One signed version of the transaction. */
export interface TrackedTransaction {
  readonly txHash: string;
  readonly signedTx: string;
  readonly fees: Eip1559Fees;
}

/** What a recovery needs from the chain; every method may throw. */
export interface StuckTransactionPort {
  /** One endpoint's account nonce count at `latest` and that block's base fee; `pendingNonce` only with `sendAgain`. */
  readChainHead(): Promise<{ latestNonce: number; pendingNonce?: number; baseFeePerGas: bigint | null }>;
  /** Fees a transaction signed now would carry, given the latest base fee. */
  priceFees(baseFeePerGas: bigint): Promise<Eip1559Fees>;
  sign(request: ReturnType<typeof replacementTransactionRequest>): Promise<{ signedTx: string; txHash: string }>;
  /**
   * Durable checkpoint awaited before a replacement is broadcast; a throw
   * means the replacement is not sent. Absent when nothing needs recording.
   */
  beforeBroadcast?: (signal: ReplacementBroadcastSignal, signedTx: string) => Promise<void> | void;
  broadcast(signedTx: string, txHash: string): Promise<void>;
  /** Send a version that was sent before once more. Only for a write that holds its wallet's lane. */
  sendAgain?: (signedTx: string, txHash: string) => Promise<void>;
  /** Called after a replacement was accepted by an endpoint. */
  onReplaced?: () => void;
}

export interface StuckTransactionRecoveryOptions {
  readonly original: TrackedTransaction;
  readonly nonce: number;
  /** Names the operation in log lines, e.g. `V10 publish`. */
  readonly label: string;
  readonly receiptTimeoutMs: number;
  readonly checkIntervalMs: number;
  /** The operator's `chain.maxFeePerGasWei`, which a replacement never exceeds. */
  readonly maxFeePerGasCap?: bigint;
  readonly maxReplacements?: number;
  readonly maxDeadlineRenewals?: number;
  readonly port: StuckTransactionPort;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

/**
 * The speed-up state of one receipt wait: the hashes it polls and its
 * `onPending` step (see `waitForReceiptWithDeadline`).
 */
export class StuckTransactionRecovery {
  private readonly tracked: TrackedTransaction[];
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly maxReplacements: number;
  private readonly maxDeadlineRenewals: number;
  private replacements = 0;
  private renewals = 0;
  /** The latest hash an endpoint accepted; the original until a replacement is. */
  private acceptedTxHash: string;
  private nextCheckAtMs: number;

  constructor(private readonly options: StuckTransactionRecoveryOptions) {
    this.tracked = [options.original];
    this.acceptedTxHash = options.original.txHash;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.warn(message));
    this.maxReplacements = options.maxReplacements ?? MAX_STUCK_TRANSACTION_REPLACEMENTS;
    this.maxDeadlineRenewals = options.maxDeadlineRenewals ?? MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS;
    this.nextCheckAtMs = this.now() + options.checkIntervalMs;
  }

  /** Every hash that may carry the receipt, oldest first. */
  txHashes(): readonly string[] {
    return this.tracked.map((tx) => tx.txHash);
  }

  /** The latest hash an endpoint accepted: the one most likely to be mined. */
  latestTxHash(): string {
    return this.acceptedTxHash;
  }

  /**
   * A suffix for the timeout message: the other hashes it was sent as, and how
   * many times the deadline was renewed. Empty when neither happened.
   */
  describeTimeout(): string {
    const parts: string[] = [];
    const others = this.txHashes().filter((txHash) => txHash !== this.acceptedTxHash);
    if (others.length > 0) parts.push(`also sent as ${others.join(', ')}`);
    if (this.renewals > 0) parts.push(`deadline renewed ${this.renewals}x`);
    return parts.length === 0 ? '' : ` (nonce ${this.options.nonce}; ${parts.join('; ')})`;
  }

  /**
   * One recovery decision after a receipt pass. Relative polling budgets are
   * requests to the waiter; recovery never marks a receipt lookup as performed.
   */
  async onPending(context: { deadlineMs: number; deadlineReached: boolean }): Promise<ReceiptRecoveryOutcome> {
    const now = this.now();
    if (!context.deadlineReached && now < this.nextCheckAtMs) return { action: 'continue-polling' };
    this.nextCheckAtMs = now + this.options.checkIntervalMs;

    let head: Awaited<ReturnType<StuckTransactionPort['readChainHead']>>;
    try {
      head = await this.options.port.readChainHead();
    } catch (err) {
      this.log(`[chain] ${this.options.label} tx ${this.latestTxHash()}: stuck-transaction check failed: ${describeError(err)}`);
      return { action: context.deadlineReached ? 'stop' : 'continue-polling' };
    }
    const newest = this.tracked[this.tracked.length - 1];
    const decision = decideStuckTransaction({
      nonce: this.options.nonce,
      latestNonce: head.latestNonce,
      pendingNonce: this.options.port.sendAgain && head.pendingNonce,
      baseFeePerGas: head.baseFeePerGas,
      maxFeePerGas: this.accepted().fees.maxFeePerGas,
      deadlineReached: context.deadlineReached,
      replacementsLeft: this.maxReplacements - this.replacements,
      renewalsLeft: this.maxDeadlineRenewals - this.renewals,
    });
    switch (decision.action) {
      case 'wait':
        return { action: 'continue-polling' };
      case 'give-up':
        return { action: 'stop' };
      case 'final-lookup':
        return { action: 'final-poll', pollForMs: this.options.checkIntervalMs };
      case 'renew-deadline':
        this.renewals += 1;
        this.log(
          `[chain] ${this.options.label} tx ${newest.txHash} is unmined at the receipt deadline behind an ` +
          `earlier nonce (account nonce ${head.latestNonce}, ours ${this.options.nonce}); waiting again`,
        );
        return { action: 'renew-deadline', pollForMs: this.options.receiptTimeoutMs };
      case 'send-again':
        await this.sendAgain();
        return { action: 'continue-polling' };
      case 'replace': {
        const sent = await this.replace(newest, head.baseFeePerGas, decision.reason);
        if (!sent) return { action: context.deadlineReached ? 'stop' : 'continue-polling' };
        if (decision.renewDeadline) this.renewals += 1;
        return {
          action: 'replacement-broadcast',
          pollForMs: decision.renewDeadline ? this.options.receiptTimeoutMs : this.options.checkIntervalMs,
        };
      }
    }
  }

  private accepted() {
    return this.tracked.find(tx => tx.txHash === this.acceptedTxHash)!;
  }

  /** The version an endpoint accepted last, byte for byte. A failure changes nothing: the wait goes on. */
  private async sendAgain(): Promise<void> {
    const { label, nonce, port } = this.options;
    const { signedTx, txHash } = this.accepted();
    try {
      await port.sendAgain!(signedTx, txHash);
      this.log(`[chain] ${label} tx ${txHash} at nonce ${nonce} was not counted by the endpoint any more; sent it again`);
    } catch (err) {
      this.log(`[chain] ${label} tx ${txHash} at nonce ${nonce} is not counted by the endpoint and could not be sent again: ${describeError(err)}`);
    }
  }

  /** Sign, checkpoint and broadcast one replacement; true once its broadcast started. */
  private async replace(
    previous: TrackedTransaction,
    baseFeePerGas: bigint | null,
    reason: 'underpriced' | 'unmined',
  ): Promise<boolean> {
    const { label, nonce, port } = this.options;
    const why = reason === 'underpriced'
      ? `its maxFeePerGas ${previous.fees.maxFeePerGas} is below the base fee ${baseFeePerGas}`
      : `it is unmined after the receipt timeout`;
    let fees: Eip1559Fees;
    let signed: { signedTx: string; txHash: string };
    try {
      const market = baseFeePerGas === null ? previous.fees : await port.priceFees(baseFeePerGas);
      const cap = this.options.maxFeePerGasCap;
      fees = cap === undefined
        ? replacementFees(previous.fees, market)
        : applyTransactionFeeCap(replacementFees(previous.fees, market), cap);
      if (!isAcceptedReplacement(previous.fees, fees)) {
        this.log(
          `[chain] ${label} tx ${previous.txHash} at nonce ${nonce} is stuck (${why}) but cannot be ` +
          `replaced: chain.maxFeePerGasWei ${this.options.maxFeePerGasCap} leaves no room for a fee bump`,
        );
        return false;
      }
      signed = await port.sign(replacementTransactionRequest(previous.signedTx, fees));
      await port.beforeBroadcast?.({
        txHash: signed.txHash,
        nonce,
        replacesTxHashes: this.txHashes(),
      }, signed.signedTx);
    } catch (err) {
      this.log(`[chain] ${label} tx ${previous.txHash} at nonce ${nonce} is stuck (${why}); replacement failed: ${describeError(err)}`);
      return false;
    }
    this.tracked.push({ txHash: signed.txHash, signedTx: signed.signedTx, fees });
    this.replacements += 1;
    try {
      await port.broadcast(signed.signedTx, signed.txHash);
    } catch (err) {
      this.log(
        `[chain] ${label} tx ${previous.txHash} at nonce ${nonce} is stuck (${why}); replacement ` +
        `${signed.txHash} may not have been accepted, still polling it: ${describeError(err)}`,
      );
      return true;
    }
    this.acceptedTxHash = signed.txHash;
    port.onReplaced?.();
    this.log(
      `[chain] ${label} tx ${previous.txHash} at nonce ${nonce} is stuck (${why}); replaced it with ` +
      `${signed.txHash} (maxFeePerGas ${fees.maxFeePerGas}, maxPriorityFeePerGas ${fees.maxPriorityFeePerGas})`,
    );
    return true;
  }
}

/** A broadcast transaction a recovery may speed up, and the hooks around its replacements. */
export interface StuckTransactionTarget {
  /** The wallet that signed it; it signs every replacement too. */
  readonly signer: EvmSigner;
  readonly signedTx: string;
  readonly txHash: string;
  /** The nonce read at signing. Without it nothing can be proven about the slot. */
  readonly nonce: number | undefined;
  readonly label: string;
  readonly beforeBroadcast?: (signal: ReplacementBroadcastSignal, signedTx: string) => Promise<void> | void;
  readonly onReplaced?: () => void;
  /**
   * Only for a write that holds its wallet's lane until the receipt: lets the same signed
   * transaction be sent again when the endpoint has forgotten it. Awaited before each such send; if
   * it fails, that send doesn't happen.
   */
  readonly heldLane?: { readonly beforeSendingAgain?: () => Promise<void> };
  /** Default {@link MAX_STUCK_TRANSACTION_REPLACEMENTS}. */
  readonly maxReplacements?: number;
}

/** The adapter plumbing a recovery runs on. */
export interface StuckTransactionChain {
  readonly receiptTimeoutMs: number;
  readonly maxFeePerGasCap?: bigint;
  readonly feeFloor?: ChainFeeFloor;
  /** A tip-fresh read served by one endpoint, abandoned at `deadlineMs`. */
  readonly readHead: <T>(label: string, read: (provider: JsonRpcProvider) => Promise<T>, deadlineMs: number) => Promise<T>;
  /** A read abandoned at `deadlineMs`. */
  readonly read: <T>(label: string, read: (provider: JsonRpcProvider) => Promise<T>, deadlineMs: number) => Promise<T>;
  readonly broadcast: (signedTx: string, txHash: string, label: string) => Promise<void>;
}

/**
 * The recovery for one broadcast transaction, or undefined when it cannot be
 * re-priced: its nonce was not read at signing, or it is not EIP-1559.
 */
export function stuckTransactionRecoveryFor(
  target: StuckTransactionTarget,
  chain: StuckTransactionChain,
): StuckTransactionRecovery | undefined {
  if (target.nonce === undefined) return undefined;
  const fees = signedEip1559Fees(target.signedTx);
  if (!fees) return undefined;
  const { signer, label, heldLane } = target;
  return new StuckTransactionRecovery({
    original: { txHash: target.txHash, signedTx: target.signedTx, fees },
    nonce: target.nonce,
    label,
    receiptTimeoutMs: chain.receiptTimeoutMs,
    checkIntervalMs: stuckTransactionCheckIntervalMs(chain.receiptTimeoutMs),
    maxFeePerGasCap: chain.maxFeePerGasCap,
    maxReplacements: target.maxReplacements,
    port: {
      // One endpoint answers both, so the nonce and base fee describe one head.
      readChainHead: () => {
        const headDeadline = Date.now() + STUCK_TRANSACTION_READ_BUDGET_MS;
        return chain.readHead('stuck transaction check', async (provider) => {
          const [latestNonce, block, pendingNonce] = await Promise.all([
            provider.getTransactionCount(signer.address, 'latest'),
            provider.getBlock('latest'),
            // An endpoint without a pending count must not cost the check its speed-up.
            heldLane && pendingCount(provider, signer.address, headDeadline),
          ]);
          return { latestNonce, pendingNonce, baseFeePerGas: block?.baseFeePerGas ?? null };
        }, headDeadline);
      },
      priceFees: (baseFeePerGas) => chain.read('replacement fee pricing', async (provider) =>
        priceEip1559Fees({
          baseFeePerGas,
          suggestedPriorityFeePerGas: await readSuggestedPriorityFee(provider),
          floor: chain.feeFloor,
        }), Date.now() + STUCK_TRANSACTION_READ_BUDGET_MS),
      sign: async (request) => {
        const { signedTx, parsed } = await signTransactionOnce(signer, request);
        return { signedTx, txHash: parsed.hash ?? '0x' };
      },
      ...(target.beforeBroadcast ? { beforeBroadcast: target.beforeBroadcast } : {}),
      broadcast: (signedTx, txHash) => chain.broadcast(signedTx, txHash, label),
      ...(heldLane ? { sendAgain: async (signedTx: string, txHash: string) => {
        await heldLane.beforeSendingAgain?.();
        await chain.broadcast(signedTx, txHash, label);
      } } : {}),
      ...(target.onReplaced ? { onReplaced: target.onReplaced } : {}),
    },
  });
}

/** Canonical adapter receipt wait, including optional same-nonce recovery. */
export function waitForRecoverableTransactionReceipt(
  options: Pick<WaitForReceiptWithDeadlineOptions<TransactionReceipt>,
    'txHash' | 'receiptTimeoutMs' | 'earlyLookupsMs' | 'getReceipt' | 'isReceiptEligible'> & { label: string },
  recovery?: StuckTransactionRecovery,
): Promise<TransactionReceipt> {
  const { label, receiptTimeoutMs } = options;
  return waitForReceiptWithDeadline({
    ...options,
    ...(recovery ? {
      txHashes: () => recovery.txHashes(),
      timeoutTxHash: () => recovery.latestTxHash(),
      onPending: (context) => recovery.onPending(context),
    } : {}),
    pollIntervalMs: RPC_RECEIPT_POLL_INTERVAL_MS,
    assertSuccessfulReceipt: (receipt) => assertSuccessfulReceipt(receipt, label),
    formatTimeoutMessage: ({ txHash, lastError }) =>
      `${label} tx ${txHash} timed out waiting for a receipt after ${receiptTimeoutMs}ms` +
      (recovery?.describeTimeout() ?? '') +
      (lastError ? ` (last RPC error: ${shortRpcText(errorMessage(lastError))})` : ''),
  });
}

/** An error's text for a log line, without the request URL (it may carry an API key) and the transaction. */
function describeError(err: unknown): string {
  return shortRpcText(errorMessage(err));
}

// Pending counts are optional. Reserve time for the mandatory head reads even on failover.
async function pendingCount(provider: JsonRpcProvider, address: string, deadline: number): Promise<number | undefined> {
  const ms = Math.min(1_000, Math.floor((deadline - Date.now()) / 2));
  if (ms <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | number | undefined;
  try {
    return await Promise.race([
      provider.getTransactionCount(address, 'pending'),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, ms); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
