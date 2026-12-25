// SPDX-License-Identifier: Apache-2.0

/**
 * Low-level RPC plumbing extracted from evm-adapter.ts: timing helpers
 * (`sleep` / `withTimeout`), RPC URL normalisation (`resolveRpcUrls`),
 * the bounded-retry `FetchRequest` factory, transient-error
 * classification (`isRetryableRpcError`), and receipt / known-tx
 * assertions. Bodies are a 1:1 move from the original module.
 */
import { ethers } from 'ethers';
import {
  enrichEvmError,
  errorCode,
  errorMessage,
  errorName,
  errorStatus,
  isInsufficientFundsError,
} from './evm-adapter-errors.js';
import { createRpcTimeoutError, type RpcEndpointsExhaustedErrorLike } from './chain-rpc-transport-error.js';
import { noteRefusalAfterPossibleAcceptance } from './rpc-failover-log.js';
import { isNonceTooLowError } from './transaction-lookup.js';
import { RPC_ENDPOINT_SET_RETRIES, RPC_ENDPOINT_SET_RETRY_BACKOFF_MS } from './evm-adapter-constants.js';
import { ContextGraphAuthorityIndexBootstrapUnavailableError } from
  './context-graph-authority-index-snapshot.js';
import { EvmLogRangeUnavailableError } from './evm-log-range.js';
export { boundedRetryFetchRequest } from './rpc-request-transport.js';

/**
 * Per-request retry bound for ethers' built-in `FetchRequest`. ethers v6
 * retries HTTP 429 / 5xx responses with exponential backoff via
 * `FetchRequest.retryFunc`; the default keeps retrying for far longer than any
 * caller-side timeout, so a perpetually rate-limited (429) RPC makes a plain
 * read (e.g. `Hub.getContractAddress` inside `init()`, which sits on the
 * critical path of `createOnChainContextGraph` / context-graph register) hang
 * for minutes — register then never returns its `RPC_ENDPOINTS_EXHAUSTED`→503
 * in bounded time (#894 follow-up: surfaced once the boot timeout stopped the
 * daemon hanging at startup). Bounding the retry lets a sustained RPC error
 * surface as a normal (retryable) RPC error, so the adapter's own multi-RPC
 * failover + `RPC_ENDPOINTS_EXHAUSTED` wrapping kick in within seconds instead
 * of stalling. A transient single 429 is still retried (resilience preserved);
 * only a perpetually-failing endpoint gives up fast.
 *
 * The bound is the per-request RETRY COUNT (`attempt`), NOT a wall-clock
 * deadline. ethers resets `attempt` to 0 for every new top-level request and
 * increments it per retry, so an attempt-count cap is inherently per-request —
 * unlike a `Date.now()`-based deadline captured at provider construction, which
 * would (once the node had been up longer than the budget) instantly disable
 * retries for the rest of the process lifetime (Codex PR #901 round-3 :125).
 * With the capped backoff below, `RPC_REQUEST_MAX_RETRIES` retries span roughly
 * `RPC_REQUEST_MAX_RETRIES * backoffCap` ≈ 7.5s of wall time under a fast-
 * failing endpoint — bounded, and well under the daemon route / test ceilings.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry a signer-free broadcast pass after transient exhaustion of its endpoint set.
 *
 * #3591 — a refusal for funds proves the transaction never took effect only while no earlier attempt
 * at the same bytes may have been accepted. After a pass that may have left it with an endpoint, a
 * later refusal proves nothing about that attempt, so the earlier unknown outcome stands. The same
 * goes for a nonce that is used by then: `broadcast` learns that an earlier pass may have been
 * accepted, looks the transaction up, and passes the refusal on only when no endpoint has it.
 */
export async function retryBroadcastEndpointSet(broadcast: (sentBefore: boolean) => Promise<void>): Promise<void> {
  let unknownOutcome: unknown;
  for (let pass = 0; ; pass += 1) {
    try {
      await broadcast(unknownOutcome !== undefined);
      return;
    } catch (err) {
      const nonceUsed = isNonceTooLowError(err);
      if (unknownOutcome !== undefined && (nonceUsed || isInsufficientFundsError(err))) {
        noteRefusalAfterPossibleAcceptance('broadcast retry', (unknownOutcome as RpcEndpointsExhaustedErrorLike).txHash, nonceUsed);
        throw unknownOutcome;
      }
      if (errorCode(err) === 'RPC_ENDPOINTS_EXHAUSTED' && pass < RPC_ENDPOINT_SET_RETRIES) {
        if ((err as RpcEndpointsExhaustedErrorLike).mayHaveBeenAccepted) unknownOutcome = err;
        await sleep(RPC_ENDPOINT_SET_RETRY_BACKOFF_MS);
        continue;
      }
      throw err;
    }
  }
}

/**
 * #3591 — may a failed `eth_sendRawTransaction` attempt have left the transaction with the endpoint?
 * A throttled request did not, and neither did a connection that never opened. Anything else, such
 * as a timeout, an abort, a reset or a 5xx, can follow an acceptance whose answer was lost. This
 * reads the error as being about the send itself, which holds because the adapter's providers send
 * nothing else in `broadcastTransaction` (see `createRpcRequestProvider`).
 */
export function broadcastAttemptMayHaveBeenAccepted(err: unknown): boolean {
  if (isThrottleRpcError(err)) return false;
  const code = errorCode(err);
  return code !== 'ECONNREFUSED' && code !== 'ENOTFOUND' && code !== 'EAI_AGAIN';
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(createRpcTimeoutError(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

export function resolveRpcUrls(rpcUrl: string, rpcUrls?: string[]): string[] {
  const out: string[] = [];
  for (const candidate of [rpcUrl, ...(rpcUrls ?? [])]) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (!trimmed || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  if (out.length === 0) {
    throw new Error('EVMChainAdapter requires at least one RPC URL');
  }
  return out;
}

/**
 * Build a `FetchRequest` whose retry loop gives up after `maxRetries` retries.
 * A bare string URL would use ethers' unbounded default; we install a bounded
 * `retryFunc` instead. The bound is evaluated from `attempt` (per-request), so
 * every request — no matter how long the node has been running — gets the same
 * fresh retry budget.
 *
 * `maxRetries` is chosen by the adapter from the configured endpoint count
 * (`evm-adapter-base.ts` constructor):
 *   - **Multi-RPC (≥2 endpoints): `0`** — the FIRST retryable failure (429/5xx/
 *     network) propagates immediately so the adapter's explicit per-provider
 *     read/write failover loops advance to the NEXT endpoint at once, instead of
 *     burning ~7.5s of same-endpoint backoff on an endpoint we already know is
 *     failing. With ≥2 endpoints the failover loop IS the resilience.
 *   - **Single-RPC: `RPC_REQUEST_MAX_RETRIES` (5)** — unchanged. There is
 *     nowhere to fail over to, so the bounded same-endpoint retry is the only
 *     resilience and rides out a transient blip while still surfacing a
 *     perpetual error as a bounded `RPC_ENDPOINTS_EXHAUSTED`→503 (#894).
 *
 * `maxRetries = 0` makes `retryFunc` return `false` on attempt 0 with NO sleep,
 * so the failure surfaces synchronously to the failover loop.
 */
/**
 * Is `err` a transient RPC failure worth retrying / failing over (vs a
 * deterministic chain revert / argument error)? Inspects ethers/fetch error
 * shapes thoroughly — top-level AND nested `error.code` / `statusCode` /
 * `response.status` / `error.status` (via `errorCode` / `errorStatus`), plus a
 * message probe — so a 429/5xx buried in a nested field is still recognised.
 * Exported so consumers (e.g. the agent's boot-recovery transient gate) reuse
 * the SAME extraction instead of duplicating a narrower top-level-only subset
 * (Codex PR #901 round-4 :459).
 */
export type RpcRetryDisposition = 'fail' | 'retry-later' | 'failover';

/**
 * Distinguish caller-level retry from endpoint failover. Local governor
 * saturation and an already-exhausted provider set are retryable later, but
 * another endpoint attempt in the same process cannot help them.
 */
export function classifyRpcRetryDisposition(err: unknown): RpcRetryDisposition {
  // A failed trusted-core walk belongs to the bootstrap transport. Another RPC
  // endpoint must not multiply its complete peer/deadline/CAS budget.
  if (err instanceof ContextGraphAuthorityIndexBootstrapUnavailableError) return 'retry-later';
  // One provider cannot serve this eth_getLogs range (history, archive or plan
  // limit, or a span cap too small for the request budget). Another endpoint
  // may: this must fail over whatever the provider's own error code was.
  if (err instanceof EvmLogRangeUnavailableError) return 'failover';
  if (err instanceof Error) enrichEvmError(err);
  const code = errorCode(err);
  const status = errorStatus(err);
  const msg = errorMessage(err).toLowerCase();
  const name = errorName(err);

  if (code === 'CALL_EXCEPTION' || code === 'INSUFFICIENT_FUNDS' || code === 'NONCE_EXPIRED'
    || code === 'RPC_RECEIPT_LOOKUP_FAILED'
    || code === 'REPLACEMENT_UNDERPRICED' || code === 'TRANSACTION_REPLACED'
    || code === 'ACTION_REJECTED' || code === 'INVALID_ARGUMENT' || code === 'UNPREDICTABLE_GAS_LIMIT') {
    return 'fail';
  }
  if (msg.includes('execution reverted') || msg.includes('call exception')
    || msg.includes('insufficient funds') || msg.includes('invalid argument')
    || msg.includes('nonce too low') || msg.includes('replacement transaction underpriced')
    || msg.includes('intrinsic gas too low') || msg.includes('exceeds block gas limit')) {
    return 'fail';
  }

  if (code === 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' || code === 'RPC_ENDPOINTS_EXHAUSTED') {
    return 'retry-later';
  }

  // Node/undici/ethers surface an aborted fetch as DOMException
  // `{ name: 'AbortError' }` (and some Node paths also stamp `ABORT_ERR`).
  // At the chain-RPC boundary this is a transport interruption, not a
  // deterministic EVM result. Treat it like the timeout/network cases below so
  // the SAME signed transaction or point read fails over to another endpoint.
  // This is especially important after `eth_sendRawTransaction`: an RPC can
  // accept the tx and then abort the client response, so fail-fast would report
  // publish failure even though the mint is already on chain.
  if (name === 'AbortError' || code === 'ABORT_ERR') return 'failover';

  if (status === 429 || (typeof status === 'number' && status >= 500)) return 'failover';
  if (code === 'TIMEOUT' || code === 'RPC_TIMEOUT' || code === 'TIMEOUT_ERROR' || code === 'SERVER_ERROR'
    || code === 'NETWORK_ERROR' || code === 'ECONNRESET' || code === 'ECONNREFUSED'
    || code === 'ETIMEDOUT' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
    || code === 'UNKNOWN_ERROR' || code === 'BAD_DATA'
    ) {
    return 'failover';
  }
  // `no runners?!` is ethers' FallbackProvider error (provider-fallback.js)
  // when EVERY configured sub-provider is unavailable — i.e. all RPC endpoints
  // are exhausted. On a multi-RPC node a perpetual 429 surfaces as this rather
  // than a raw `429`/`SERVER_ERROR` (which is what a single-provider config
  // throws), so classify it as retryable too — otherwise `init()`'s Hub reads
  // would propagate it un-coded and `/api/context-graph/register` would 500
  // instead of the bounded 503 (#894 follow-up).
  return /timeout|timed out|network|socket|reset|econnreset|econnrefused|etimedout|enotfound|eai_again|rate limit|too many requests|429|503|502|500|gateway|temporarily unavailable|fetch failed|connection|no runners/i
    .test(msg)
    ? 'failover'
    : 'fail';
}

/** Caller-level retryability (including local capacity retry-later). */
export function isRetryableRpcError(err: unknown): boolean {
  return classifyRpcRetryDisposition(err) !== 'fail';
}

/** True only when another configured endpoint may improve this attempt. */
export function isRpcEndpointFailoverEligible(err: unknown): boolean {
  return classifyRpcRetryDisposition(err) === 'failover';
}

/** Canonical classifier for provider throttling, shared by failover policy. */
export function isThrottleRpcError(err: unknown): boolean {
  if (err instanceof Error) enrichEvmError(err);
  const status = errorStatus(err);
  const message = errorMessage(err).toLowerCase();
  return status === 429 || /\b429\b|too many requests|rate[ -]?limit|throttl/.test(message);
}

export function assertSuccessfulReceipt(receipt: ethers.TransactionReceipt, label: string): void {
  if (receipt.status !== 0) return;
  const err = Object.assign(
    new Error(`${label} tx ${receipt.hash} was mined but reverted (status=0)`),
    {
      code: 'CALL_EXCEPTION' as const,
      receipt,
    },
  );
  throw err;
}

/**
 * Rejection handler for the receipt wait of a transaction this process signed.
 * A receipt carries neither the gas limit nor revert data, so a transaction
 * that ran out of gas reads like any other mined revert. When the failed
 * transaction left at most 1/32 of the limit it was signed with unused, append
 * both numbers to the message.
 *
 * A call hands the contract it calls at most 63/64 of its remaining gas. A
 * callee that runs out therefore leaves its caller 1/64 of what the caller
 * had, and the caller reverts with that much unused. The writes seen running
 * out did so two calls below the transaction's own frame, so two callers each
 * kept 1/64: at most 1/32 of the limit together. A transaction that runs out
 * in its own frame uses the whole limit.
 *
 * All 557 challenge creations that failed in 24 days of one test network's
 * history used 97.91% to 100% of their limit. A 99% test saw 158 of them and
 * 63/64 would see 547. An ordinary revert stops where its check fails and
 * hands back the rest, which is most of a limit that carries headroom. Only a
 * write sent on its bare estimate that reverts in its last steps comes this
 * close. Not recognised: a callee three or more calls deep that runs out
 * early in the transaction, which leaves up to 1/64 per level.
 *
 * Every error, changed or not, is rethrown as the same object.
 */
export function explainOutOfGasRevert(signedTx: string): (err: unknown) => never {
  return (err) => {
    const receipt = (err as { receipt?: { status?: unknown; gasUsed?: unknown } } | null)?.receipt;
    if (err instanceof Error && receipt?.status === 0 && typeof receipt.gasUsed === 'bigint') {
      let gasLimit = 0n;
      try {
        gasLimit = ethers.Transaction.from(signedTx).gasLimit;
      } catch {
        // Not a decodable signed transaction: leave the error as it is.
      }
      if (gasLimit > 0n && receipt.gasUsed * 32n >= gasLimit * 31n) {
        err.message += `; it used ${receipt.gasUsed} of its ${gasLimit} gas limit, so it probably ran out of gas`;
      }
    }
    throw err;
  };
}

export function isKnownTransactionError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return msg.includes('already known')
    || msg.includes('known transaction')
    || msg.includes('already imported')
    || msg.includes('transaction already in mempool')
    || msg.includes('already exists')
    || msg.includes('already have transaction')
    || msg.includes('duplicate transaction');
}
