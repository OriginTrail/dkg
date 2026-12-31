// SPDX-License-Identifier: Apache-2.0

import { createRpcTimeoutError, isChainRpcTransportError } from './chain-rpc-transport-error.js';
import { isRetryableRpcError, sleep } from './evm-adapter-rpc.js';

/** Part of a publish's or an update's result when an early lookup found its receipt. */
export interface ReceiptFoundEarly {
  /**
   * When it was found (`Date.now()`). The endpoints of other nodes may not show
   * the transaction yet, so whoever tells them about it should wait a moment.
   */
  receiptFoundEarlyAtMs?: number;
}

const foundEarlyAtMs = new WeakMap<object, number>();

/** For the result made from `receipt`: empty unless an early lookup found it. */
export function receiptFoundEarly(receipt: object): ReceiptFoundEarly {
  const atMs = foundEarlyAtMs.get(receipt);
  return atMs === undefined ? {} : { receiptFoundEarlyAtMs: atMs };
}

export interface ReceiptWaitTimeoutContext {
  txHash: string;
  receiptTimeoutMs: number;
  lastError: unknown;
}

/** Recovery requests an action; the waiter owns deadlines and lookup/sleep ordering. */
export type ReceiptRecoveryOutcome =
  | { readonly action: 'continue-polling' }
  | { readonly action: 'stop' }
  /** A possibly sent hash must be polled immediately, with at least this much grace. */
  | { readonly action: 'replacement-broadcast'; readonly pollForMs: number }
  | { readonly action: 'renew-deadline'; readonly pollForMs: number }
  /** One final concurrent receipt/eligibility pass, then terminate if none is eligible. */
  | { readonly action: 'final-poll'; readonly pollForMs: number };

export interface WaitForReceiptWithDeadlineOptions<TReceipt> {
  txHash: string;
  /**
   * Every hash that may carry this operation's receipt, looked up together on
   * each tick, so a slow lookup for one cannot starve the others; read again on
   * every tick, so it may grow while the wait runs (a stuck transaction's
   * same-nonce replacements join the original). The first eligible receipt to
   * come back decides the outcome: an ineligible one (not yet final, or no
   * longer canonical) does not hide the others. Defaults to `[txHash]`.
   */
  txHashes?: () => readonly string[];
  /** The hash the timeout names; defaults to the last of `txHashes`. */
  timeoutTxHash?: () => string;
  receiptTimeoutMs: number;
  pollIntervalMs: number;
  /**
   * Moments, counted from the first empty lookup and ascending, at which the
   * first poll interval is used to look already (receipt-poll-cadence.ts). They
   * are extra: the lookup at the end of that interval stays where it was. An
   * early lookup can only bring a receipt; what else it runs into is left to
   * the regular one, and a slow or failing endpoint set gets no more of them.
   */
  earlyLookupsMs?: readonly number[];
  /**
   * Fetch one receipt across the configured endpoint set. The absolute
   * deadline is required here so the endpoint pass cannot outlive this wait.
   */
  getReceipt: (
    txHash: string,
    options: { deadlineMs: number },
  ) => Promise<TReceipt | null>;
  /**
   * Optional policy gate for a mined receipt. A false result keeps polling.
   * EVM writes use this to wait for the operator-selected canonical depth.
   */
  isReceiptEligible?: (
    receipt: TReceipt,
    options: { deadlineMs: number },
  ) => Promise<boolean>;
  assertSuccessfulReceipt: (receipt: TReceipt) => void;
  /**
   * Called after each tick that found no eligible receipt, and once more when
   * the deadline is reached (`deadlineReached: true`) before the wait gives up.
   * It may replace a stuck transaction or request renewal/final polling.
   * Every requested pass runs before any sleep; only the waiter schedules it.
   */
  onPending?: (context: { deadlineMs: number; deadlineReached: boolean }) => Promise<ReceiptRecoveryOutcome>;
  formatTimeoutMessage: (context: ReceiptWaitTimeoutContext) => string;
}

/**
 * Canonical operation-level receipt wait used by adapter-backed and direct CLI
 * writes. This primitive owns only the absolute deadline, polling cadence,
 * retryable-error handling, and final typed `RPC_TIMEOUT` creation. Endpoint
 * ordering/failover belongs to `RpcFailoverClient`; every pass receives this
 * same operation deadline. What happens to a transaction that stays unmined
 * (speed-up, deadline renewal) belongs to the caller's `onPending`.
 */
export async function waitForReceiptWithDeadline<TReceipt>(
  options: WaitForReceiptWithDeadlineOptions<TReceipt>,
): Promise<TReceipt> {
  const txHashes = options.txHashes ?? (() => [options.txHash]);
  const startedAtMs = Date.now();
  let deadlineMs = startedAtMs + options.receiptTimeoutMs;
  let lastError: unknown;
  /** Early lookups still to come, and the start of the interval they lie in. */
  let earlyLookupsMs = [...(options.earlyLookupsMs ?? [])];
  let firstIntervalAtMs: number | undefined;
  let inFirstInterval = earlyLookupsMs.length > 0;

  /** The pause before the next lookup, and whether that one is early. */
  const nextLookup = (): { inMs: number; early: boolean } => {
    if (!inFirstInterval) return { inMs: options.pollIntervalMs, early: false };
    const now = Date.now();
    if (firstIntervalAtMs === undefined) {
      firstIntervalAtMs = now;
      // Endpoints this slow would still be answering an early lookup when the regular one is due.
      if (now - startedAtMs >= options.pollIntervalMs / 2) earlyLookupsMs = [];
    }
    const elapsedMs = Math.max(0, now - firstIntervalAtMs);
    earlyLookupsMs = lastError === undefined ? earlyLookupsMs.filter((atMs) => atMs > elapsedMs) : [];
    const nextMs = earlyLookupsMs.shift();
    if (nextMs !== undefined && nextMs < options.pollIntervalMs) {
      return { inMs: nextMs - elapsedMs, early: true };
    }
    inFirstInterval = false;
    return { inMs: Math.max(0, options.pollIntervalMs - elapsedMs), early: false };
  };

  const pollReceipts = async (pollDeadlineMs: number, early = false): Promise<TReceipt | null> => {
    // Each hash is looked up and, once its receipt returns, checked for
    // eligibility on its own, so a slow lookup for one hash delays neither
    // the lookup nor the (deadline-bound) finality check of another.
    return firstEligibleReceipt(txHashes().map(async (txHash) => {
      let found: TReceipt | null;
      try {
        found = await options.getReceipt(txHash, { deadlineMs: pollDeadlineMs });
      } catch (err) {
        // A transport-class failure inside this budgeted wait consumes budget, never the
        // operation: an exhausted endpoint pass (RPC_RECEIPT_LOOKUP_FAILED — classified
        // non-retryable so ONE-SHOT lookups fail fast) or any other chain-namespaced
        // transport code keeps polling until the deadline, exactly like a retryable blip.
        // The tx may already be on the wire, so dying here with budget left would demote a
        // healthy publish into the recovery lane over a single flaky poll tick. Once the
        // deadline is consumed, the operation-level RPC_TIMEOUT below is authoritative,
        // carrying the last transport error as cause. Everything outside the retryable and
        // transport sets (deterministic classifications) still aborts immediately.
        if (!early && !isRetryableRpcError(err) && !isChainRpcTransportError(err)) throw err;
        lastError = err;
        return null;
      }
      if (!found) return null;
      try {
        return (await options.isReceiptEligible?.(found, { deadlineMs: pollDeadlineMs }) ?? true) ? found : null;
      } catch (err) {
        if (!early && !isRetryableRpcError(err)) throw err;
        lastError = err;
        return null;
      }
    }));
  };
  const accept = (receipt: TReceipt): TReceipt => {
    // A deterministic mined revert remains CALL_EXCEPTION even after a deadline.
    options.assertSuccessfulReceipt(receipt);
    return receipt;
  };

  let earlyLookup = false;
  for (;;) {
    const deadlineReached = Date.now() >= deadlineMs;
    if (!deadlineReached) {
      const receipt = await pollReceipts(deadlineMs, earlyLookup);
      if (receipt) {
        if (earlyLookup && typeof receipt === 'object') foundEarlyAtMs.set(receipt, Date.now());
        return accept(receipt);
      }
      earlyLookup = false;
      // A lookup may consume the remaining budget; run the deadline decision next.
      if (Date.now() >= deadlineMs) continue;
    }

    const recovery: ReceiptRecoveryOutcome = await options.onPending?.({ deadlineMs, deadlineReached })
      ?? { action: deadlineReached ? 'stop' : 'continue-polling' };
    switch (recovery.action) {
      case 'stop':
        break;
      case 'final-poll': {
        const receipt = await pollReceipts(Date.now() + recovery.pollForMs);
        if (receipt) return accept(receipt);
        break;
      }
      case 'replacement-broadcast':
        // Preserve the remaining window and guarantee grace for a late broadcast.
        // Poll its new hash immediately, so sleeping cannot consume that grace.
        deadlineMs = Math.max(deadlineMs, Date.now() + recovery.pollForMs);
        continue;
      case 'renew-deadline':
        deadlineMs = Date.now() + recovery.pollForMs;
        continue;
      case 'continue-polling': {
        if (deadlineReached) break;
        const next = nextLookup();
        earlyLookup = next.early;
        const sleepMs = Math.min(next.inMs, deadlineMs - Date.now());
        if (sleepMs > 0) await sleep(sleepMs);
        continue;
      }
    }
    break;
  }

  const waitedHashes = txHashes();
  const txHash = options.timeoutTxHash?.() ?? waitedHashes[waitedHashes.length - 1] ?? options.txHash;
  throw createRpcTimeoutError(
    options.formatTimeoutMessage({
      txHash,
      receiptTimeoutMs: options.receiptTimeoutMs,
      lastError,
    }),
    { cause: lastError, txHash },
  );
}

/**
 * The first receipt any of `checks` settles with, without waiting for the
 * others; null once all of them settled with none. A check that throws ends
 * the wait at once, as a deterministic lookup failure always has.
 */
function firstEligibleReceipt<TReceipt>(checks: Array<Promise<TReceipt | null>>): Promise<TReceipt | null> {
  return new Promise((resolve, reject) => {
    let pending = checks.length;
    if (pending === 0) resolve(null);
    for (const check of checks) {
      check.then((receipt) => {
        if (receipt) resolve(receipt);
        else if (--pending === 0) resolve(null);
      }, reject);
    }
  });
}
