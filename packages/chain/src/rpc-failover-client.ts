// SPDX-License-Identifier: Apache-2.0

/**
 * `RpcFailoverClient` — the pure per-endpoint RPC transport mechanism extracted
 * from `EVMChainAdapterBase`. It owns the read-failover loop, the contract
 * rebind helper, the contract-view retryable classifier, the named
 * timeout-policy matrix, and the typed-exhaustion / host-only-logging concerns.
 *
 * SAFETY BOUNDARY: this module holds NO transaction-safety state — no WAL, no
 * per-wallet serializer, no approval latch. The adapter's tx-orchestration owns
 * all of that and calls into this surface. Endpoint identity validation belongs
 * to `ValidatedRpcEndpoint`; ordering preferences are delegated to the
 * `EndpointStickiness` state machine (see endpoint-stickiness.ts): a "prefer the
 * last-good backend, re-probe the primary at most once per TTL" model, keyed on
 * `rpcUrl` (survives a live pool rebind), that also tracks whether the preference
 * is nonce-safe for writes (a read-only-established backend must not drive a
 * write's nonce). Each loop asks it for an order (by intent) and reports success.
 * That is pure ordering — it only decides which endpoint each loop TRIES FIRST;
 * it never signs, never gates a broadcast, never re-orders the tx-safety
 * guards, and every loop still falls through to the full endpoint set. The
 * read loop keeps one more piece of ordering state beside it, of the same
 * kind: which endpoint refused which read (`EndpointReadRefusals`, see
 * endpoint-read-refusals.ts), so that read starts at the others. The
 * module never references the adapter; it is constructed with one required
 * capability and optional hooks (`RpcFailoverClientOptions`):
 *   1. `getEndpoints()` — a LIVE thunk over the RPC endpoints, each a
 *      capability supplying its URL and a validated provider for each request.
 *      Endpoint construction owns static validation or dynamic network detection.
 *      Reading the capabilities live lets a
 *      mid-flight rebind of the pool take effect. The `rpcUrl` is
 *      host-only-reduced before it reaches any log or error message.
 *   2. `prepareForSigning` — the adapter's signer-side preparation (nonce, gas
 *      and fee reads, fee cap), which `prepareTransaction` runs under the
 *      per-endpoint deadline. This module holds no signer state and NEVER signs:
 *      it returns a prepared transaction with its endpoint-bound signer, and the
 *      caller signs it once, outside every retry.
 *
 * The read family (`read` / `readContract`) and receipt lookups share one private
 * `runAcrossProviders` core. Transaction preparation and broadcast stay explicit
 * so their tx-critical divergences remain visible. Receipt-specific behavior is
 * expressed as policy on that same provider loop (absolute deadline, benign-null
 * handling, write stickiness, and the receipt exhaustion code); direct CLI waits
 * construct this concrete transport too, so endpoint ordering, failover, and
 * telemetry have one owner.
 */

import { type RpcReadDescriptor, createRpcReadDescriptor, type RpcReadDescriptorInput, type ReadOpts } from './rpc-read-descriptor.js';
export { type RpcReadDescriptor, createRpcReadDescriptor, rpcReadDescriptor, type RpcReadDescriptorInput, type ReadOpts } from './rpc-read-descriptor.js';
import { bufferedGasLimit, wantsGasLimitBuffer, type GasLimitBufferOptions } from './gas-limit-buffer.js';
import { WalletCountBehindError, type NonceWait } from './sent-nonces.js';
import { endpointsHoldTransaction, isNonceTooLowError } from './transaction-lookup.js';
import { JsonRpcProvider, Contract, ethers } from 'ethers';
import type { EvmSigner } from './evm-signer.js';
import { withSpan, getMetrics } from '@origintrail-official/dkg-core';
import {
  broadcastAttemptMayHaveBeenAccepted,
  classifyRpcRetryDisposition,
  isRpcEndpointFailoverEligible,
  isRetryableRpcError,
  isThrottleRpcError,
  isKnownTransactionError,
  sleep,
} from './evm-adapter-rpc.js';
import { errorCode, errorMessage, errorRetryAfterMs, isInsufficientFundsError } from './evm-adapter-errors.js';
import {
  hostOnlyRpcText,
  noteRefusalAfterPossibleAcceptance,
  noteRpcFailover,
  noteRpcExhaustion,
  notePreferredEndpoint,
  noteRpcServed,
  rpcHost,
} from './rpc-failover-log.js';
import { EndpointStickiness, type ReadStickinessIntent } from './endpoint-stickiness.js';
import { EndpointReadRefusals } from './endpoint-read-refusals.js';
import { localWaitUsedUpAttempt, resolveCapMs, type ReadPolicy } from './rpc-read-timeout-policy.js';
import { runRpcProviderPass } from './rpc-provider-pass.js';
export { resolveCapMs, type ReadPolicy } from './rpc-read-timeout-policy.js';
import {
  ChainRpcTransportError,
  RpcEndpointsExhaustedError,
  createRpcTimeoutError,
  type RpcEndpointExhaustionKind,
} from './chain-rpc-transport-error.js';
import { withRpcUsageConsumer } from './rpc-usage.js';
import {
  waitForActiveRpcRequest,
  withRpcRequestContext,
  withRpcRequestTimeout,
  type RpcRequestWindow,
} from './rpc-request-transport.js';
import {
  RPC_BROADCAST_ATTEMPT_TIMEOUT_MS,
  RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS,
  RPC_RECEIPT_ATTEMPT_TIMEOUT_MS,
  STICKY_PREFERRED_TTL_MS,
} from './evm-adapter-constants.js';

import type { RpcEndpoint } from './validated-rpc-endpoint.js';
export { type RpcEndpoint } from './validated-rpc-endpoint.js';

/** Optional absolute deadline and low-cardinality label for one receipt pass. */
export interface ReceiptLookupOptions {
  deadlineMs?: number;
  /** Defaults to `receipt lookup`; direct transports use their caller label. */
  logLabel?: string;
  /** Cancels the active raw ethers FetchRequest for this receipt lookup. */
  signal?: AbortSignal;
}

/**
 * Policy for the single provider-pass state machine. Read callers resolve their
 * named timeout policy here; receipt callers add an absolute operation deadline
 * and use `any-empty` because one real `null` response means the transaction is
 * simply not mined yet even if another endpoint had a transient failure.
 */
interface ProviderPassOptions<T> {
  isRetryable: (err: unknown) => boolean;
  intent: ReadStickinessIntent;
  attemptTimeoutMs: (providerCount: number) => number | undefined;
  deadlineMs?: number;
  isEmptyResult?: (value: T) => boolean;
  emptyResultPolicy?: 'all-empty' | 'any-empty';
  onAttempt?: (attempt: number) => void;
  onServed: (endpoint: RpcEndpoint, value: T) => void;
}

/** Internal exhaustion detail used only while deciding whether to retry a pass. */
class ProviderSetExhaustedError extends RpcEndpointsExhaustedError {
  constructor(
    message: string,
    exhaustionKind: RpcEndpointExhaustionKind,
    opts: { cause: unknown; rpcUrls: readonly string[]; retryAfterMs?: number },
  ) {
    super(message, { ...opts, exhaustionKind });
  }
}

/**
 * Signer-side preparation of a transaction the contract populated: the signer's
 * nonce, gas and fee reads, plus any fee cap. It is RPC work on one endpoint,
 * so `prepareTransaction` runs it under the per-endpoint deadline; it never
 * signs. Defaults to the signer's own `populateTransaction`.
 */
export type PrepareForSigningFn = (
  signer: EvmSigner,
  populated: ethers.TransactionRequest,
) => Promise<ethers.TransactionRequest>;

/**
 * A transaction prepared on one endpoint, with the signer bound to that
 * endpoint: everything but the signature, which the caller adds once.
 */
export interface PreparedTransaction {
  readonly transaction: ethers.TransactionRequest;
  readonly signer: EvmSigner;
}

/**
 * Optional transport hooks + config for `RpcFailoverClient`, grouped in ONE
 * object so the constructor boundary stays readable as knobs are added (no
 * positional `undefined` placeholders for unrelated optional concerns).
 */
export interface RpcFailoverClientOptions {
  /** Signer-side preparation run by `prepareTransaction` (see `PrepareForSigningFn`). */
  prepareForSigning?: PrepareForSigningFn;
  /** Endpoint-stickiness configuration (Mechanism B). */
  stickiness?: StickinessOptions;
  /** Full-pool retries after every endpoint reports a transient throttle. */
  readThrottleRetries?: number;
  readThrottleBackoffMs?: number;
}

export interface StickinessOptions {
  /** Force stickiness on/off (tests). Ignored if `isEnabled` is given. */
  enabled?: boolean;
  /** Kill-switch predicate, evaluated LIVE per check. OWNERSHIP: the config
   *  boundary owns env resolution — the production adapter injects
   *  `() => process.env.DKG_DISABLE_RPC_STICKINESS !== '1'` here, so the transport
   *  core carries no process-global dependency. Takes precedence over `enabled`.
   *  When NEITHER `isEnabled` nor `enabled` is supplied, stickiness defaults to
   *  ENABLED and the env kill-switch is NOT consulted by the core — only the
   *  adapter-injected predicate honors it (a bare `new RpcFailoverClient(...)` is a
   *  test/non-production path). */
  isEnabled?: () => boolean;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Failover classifier for CONTRACT VIEW reads (`readContract`'s default): the
 * endpoint-failover transient set MINUS `BAD_DATA`. A view `BAD_DATA`
 * ("could not decode result data") is a DETERMINISTIC client-side decode of an
 * empty / wrong-shape return for the ABI type — not an RPC outage — so failing
 * over would re-hit the same decode on every endpoint and mask it as
 * `RPC_ENDPOINTS_EXHAUSTED`; it is rethrown instead. (Direct provider reads —
 * getCode/getBalance/getNetwork — never produce BAD_DATA, so they keep the
 * unmodified endpoint-failover classifier.)
 */
export function isContractViewRetryable(err: unknown): boolean {
  return isRpcEndpointFailoverEligible(err) && errorCode(err) !== 'BAD_DATA';
}

export class RpcFailoverClient {
  /** Transport-ordering preference state machine (see SAFETY BOUNDARY +
   *  endpoint-stickiness.ts). With `readRefusals` below, the only mutable state
   *  this module owns, and both only order the endpoints of a pass. */
  private readonly stickiness: EndpointStickiness;
  /** Which endpoint refused which read (see endpoint-read-refusals.ts). */
  private readonly readRefusals: EndpointReadRefusals;
  /** Signer-side preparation (from `options.prepareForSigning`). */
  private readonly prepareForSigning: PrepareForSigningFn;
  private readonly readThrottleRetries: number;
  private readonly readThrottleBackoffMs: number;

  constructor(
    private readonly getEndpoints: () => RpcEndpoint[],
    // The chain id (e.g. `evm:31337`) carried on every chain-RPC metric label so
    // a multi-chain node's series stay separable. A LIVE thunk so the adapter can
    // construct this client BEFORE its own `chainId` field is assigned and still
    // have the label resolve correctly at metric-record time.
    private readonly chainId: () => string,
    // Optional transport hooks/config in ONE object (signer-side
    // preparation, stickiness) so adding a knob never appends another positional
    // `undefined`.
    options?: RpcFailoverClientOptions,
  ) {
    this.prepareForSigning = options?.prepareForSigning ?? ((signer, populated) => signer.populateTransaction(populated));
    this.readThrottleRetries = options?.readThrottleRetries ?? 2;
    this.readThrottleBackoffMs = options?.readThrottleBackoffMs ?? 250;
    const stickiness = options?.stickiness;
    const isEnabled = stickiness?.isEnabled
      ?? (stickiness?.enabled !== undefined ? () => stickiness.enabled as boolean : () => true);
    this.stickiness = new EndpointStickiness({
      now: stickiness?.now ?? Date.now,
      ttlMs: stickiness?.ttlMs ?? STICKY_PREFERRED_TTL_MS,
      isEnabled,
      onEstablished: (url) => notePreferredEndpoint('rpc failover', url),
    });
    this.readRefusals = new EndpointReadRefusals({ now: stickiness?.now ?? Date.now });
  }

  /**
   * Classify an RPC error for low-cardinality metric labels: `timeout` for the
   * synthetic `withTimeout` TIMEOUT code, else `error`. Keeps the `outcome` label
   * bounded at the metric record sites.
   */
  private rpcOutcome(err: unknown): 'error' | 'timeout' {
    return errorCode(err) === 'TIMEOUT' ? 'timeout' : 'error';
  }

  private servedWriteKey(phase: 'tx-preparation' | 'tx-broadcast' | 'receipt-lookup'): string {
    return `${this.chainId()}|write|${phase}`;
  }

  private servedReadBucketKey(policy: ReadPolicy, skipPreferred: boolean): string {
    const preference = skipPreferred ? 'transparent' : 'sticky';
    return `${this.chainId()}|read-bucket|${policy}|${preference}`;
  }

  private resolveReadDescriptor(
    input: RpcReadDescriptorInput,
    opts?: ReadOpts,
  ): RpcReadDescriptor {
    if (typeof input === 'string') {
      return createRpcReadDescriptor(
        input,
        opts?.rpcUsageConsumer === undefined ? input : opts.rpcUsageConsumer,
      );
    }
    const descriptor = createRpcReadDescriptor(input.label, input.consumer);
    if (opts?.rpcUsageConsumer !== undefined && opts.rpcUsageConsumer !== descriptor.consumer) {
      throw new TypeError(
        `RPC read descriptor consumer conflict for "${descriptor.label}"`,
      );
    }
    return descriptor;
  }

  /**
   * Single chain-RPC outcome boundary: records `dkg.chain.rpc.total` (and the
   * `dkg.chain.rpc.failover.total` exhaustion counter) with ONE identical,
   * bounded label shape `{rpc_method, outcome, retryable, chain_id}` for every
   * method, so broadcast/getReceipt/readContract don't each hand-roll the label
   * object. Duration stays in each method's `finally` (already uniform). The
   * caller decides the per-path outcome (a success vs the receipt null-pending
   * skip vs a typed exhaustion) — this owns only the recording.
   */
  private recordRpcOutcome(
    method: string,
    outcome: 'ok' | 'error' | 'timeout',
    opts?: { retryable?: boolean; exhausted?: boolean },
  ): void {
    const chain_id = this.chainId();
    const m = getMetrics();
    m.chainRpcTotal.add(1, { rpc_method: method, outcome, retryable: opts?.retryable ?? false, chain_id });
    if (opts?.exhausted) {
      m.chainRpcFailoverTotal.add(1, { rpc_method: method, chain_id, reason: 'exhausted' });
    }
  }

  /**
   * Per-endpoint read-failover primitive over the bare endpoints (no
   * FallbackProvider). Runs `fn` against each provider in turn; on a RETRYABLE
   * error advances to the next (host-only `noteRpcFailover` per hop) and, once
   * all are exhausted, throws the typed `RPC_ENDPOINTS_EXHAUSTED` (→ bounded
   * 503). A NON-retryable error is rethrown AT ONCE (failing over a deterministic
   * chain error would only mask it). The default classifier is
   * `isRpcEndpointFailoverEligible`; override it via `opts.isRetryable` for reads whose
   * error shapes carry domain meaning (e.g. `getMaxKaNumberForAuthor`'s
   * absent-view). `fn` receives the active provider (`p => p.getCode(addr)`) and
   * MUST be a PURE read — no sign / broadcast / WAL — since it may execute on
   * more than one provider.
   */
  read<T>(
    descriptorInput: RpcReadDescriptorInput,
    fn: (provider: JsonRpcProvider) => Promise<T>,
    opts?: ReadOpts,
  ): Promise<T> {
    const descriptor = this.resolveReadDescriptor(descriptorInput, opts);
    const { label } = descriptor;
    const policy = opts?.policy ?? 'pointRead';
    const skipPreferred = opts?.skipPreferred ?? false;
    const runPass = () => this.runAcrossProviders(
      label,
      fn,
      {
        isRetryable: error => !opts?.signal?.aborted && (
          opts?.isRetryable ?? isRpcEndpointFailoverEligible
        )(error),
        intent: skipPreferred ? 'transparentRead' : 'stickyRead',
        attemptTimeoutMs: providerCount => resolveCapMs(policy, providerCount),
        ...(opts?.deadlineMs === undefined ? {} : { deadlineMs: opts.deadlineMs }),
        isEmptyResult: opts?.isEmptyResult as ((value: T) => boolean) | undefined,
        onServed: endpoint => noteRpcServed(label, endpoint.rpcUrl, {
          mode: 'read',
          key: this.servedReadBucketKey(policy, skipPreferred),
        }),
      },
    );
    const run = () => this.runReadPasses(label, runPass, opts?.endpointSetRetry);
    const runWithAbort = () => opts?.signal
      ? withRpcRequestContext({ signal: opts.signal }, () => (
          policy === 'durablePagedLogScan'
            ? waitForActiveRpcRequest(run())
            : run()
        ))
      : run();
    return descriptor.consumer !== null
      ? withRpcUsageConsumer(descriptor.consumer, runWithAbort)
      : runWithAbort();
  }

  /**
   * `read` for a CONTRACT VIEW: runs `fn` against `contract` rebound to each
   * provider in turn (failover), leaving the caller's boot-bound handle
   * untouched. `fn` MUST be a pure view read. The default classifier is
   * `isContractViewRetryable` (the transient set MINUS `BAD_DATA`, which on a
   * view is a deterministic decode, not an outage, so it is rethrown rather than
   * failed over and masked as exhaustion); a caller may pass its own
   * `opts.isRetryable`.
   */
  readContract<T>(
    descriptorInput: RpcReadDescriptorInput,
    contract: Contract,
    fn: (c: Contract) => Promise<T>,
    opts?: ReadOpts,
  ): Promise<T> {
    const descriptor = this.resolveReadDescriptor(descriptorInput, opts);
    const { label } = descriptor;
    const chainId = this.chainId();
    const policy = opts?.policy ?? 'pointRead';
    const skipPreferred = opts?.skipPreferred ?? false;
    // Single telemetry choke-point for every CONTRACT VIEW read (eth_call): one
    // `chain.eth_call` span + RPC metric spanning the whole failover sequence.
    // `dkg.read=label` (e.g. 'token.allowance') rides the SPAN only — kept OFF
    // the metric so its label set stays low-cardinality.
    const run = () => withSpan(
      'chain.eth_call',
      async () => {
        const metrics = getMetrics();
        const startedAt = Date.now();
        try {
          const out = await this.runReadPasses(
            label,
            () => this.runAcrossProviders(
              label,
              (p) => fn(this.rebindContract(contract, p)),
              {
                isRetryable: error => !opts?.signal?.aborted && (
                  opts?.isRetryable ?? isContractViewRetryable
                )(error),
                intent: skipPreferred ? 'transparentRead' : 'stickyRead',
                attemptTimeoutMs: providerCount => resolveCapMs(policy, providerCount),
                ...(opts?.deadlineMs === undefined ? {} : { deadlineMs: opts.deadlineMs }),
                isEmptyResult: opts?.isEmptyResult as ((value: T) => boolean) | undefined,
                onServed: endpoint => noteRpcServed(label, endpoint.rpcUrl, {
                  mode: 'read',
                  key: this.servedReadBucketKey(policy, skipPreferred),
                }),
              },
            ),
            opts?.endpointSetRetry,
          );
          this.recordRpcOutcome('eth_call', 'ok');
          return out;
        } catch (err) {
          this.recordRpcOutcome('eth_call', this.rpcOutcome(err), { retryable: isRetryableRpcError(err) });
          throw err;
        } finally {
          metrics.chainRpcDuration.record(Date.now() - startedAt, {
            rpc_method: 'eth_call', chain_id: chainId,
          });
        }
      },
      { attributes: { 'rpc.method': 'eth_call', 'dkg.chain_id': chainId, 'dkg.read': label } },
    );
    const runWithAbort = () => opts?.signal
      ? withRpcRequestContext({ signal: opts.signal }, run)
      : run();
    return descriptor.consumer !== null
      ? withRpcUsageConsumer(descriptor.consumer, runWithAbort)
      : runWithAbort();
  }

  // --- write transport (called by the adapter's tx-orchestration; this layer
  // owns NO WAL / serializer / approval latch — it only runs the bare
  // per-endpoint loop and returns/raises) ---

  /**
   * Per-endpoint transaction preparation, shared by every contract write.
   * Iterates the bare endpoints (signer + contract rebound to each), populates
   * the call (optional OOG-buffer gas estimate), then runs the signer-side
   * preparation (`prepareForSigning`: nonce, gas and fee reads, fee cap), each
   * step under the per-endpoint deadline, and returns the FIRST fully prepared
   * transaction with the signer bound to that endpoint. Advances ONLY on
   * `isRpcEndpointFailoverEligible`; a non-retryable error (a decoded revert —
   * e.g. `TooLowAllowance`) propagates AT ONCE so the caller can react.
   * Exhaustion → typed `RPC_ENDPOINTS_EXHAUSTED`.
   *
   * It NEVER signs: the caller signs the returned transaction once, outside this
   * loop and any retry around it, and broadcasts it (a V10 write fires its WAL
   * checkpoint in between).
   */
  async prepareTransaction(
    contract: Contract,
    method: string,
    args: readonly unknown[],
    signer: EvmSigner,
    label: string,
    opts?: GasLimitBufferOptions,
    nonceWait?: NonceWait, // passes over endpoints that are behind this wallet's own transactions
  ): Promise<PreparedTransaction> {
    const canonical = this.getEndpoints();
    // 'nonceWrite', the nonce-staleness guard: a populate starts on a backend ONLY if a
    // prior write proved it, else primary-first (the authoritative nonce source).
    const attempts = this.stickiness.attempts(canonical, 'nonceWrite');
    let lastRetryable: unknown;
    for (let i = 0; i < attempts.length; i += 1) {
      const attempt = attempts[i];
      const endpoint = attempt.endpoint;
      try {
        const provider = await this.providerForAttempt(endpoint, nonceWait?.limit(RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS)
          ?? RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS, `${label} chainId validation via RPC #${i + 1}`);
        const rpcSigner = this.rebindSigner(signer, provider);
        const nonce = await nonceWait?.readNonce(rpcSigner, `${label} nonce via RPC #${i + 1}`, RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS);
        const connected = this.rebindContract(contract, rpcSigner) as any;
        const populated = await withRpcRequestTimeout<ethers.TransactionRequest>(
          RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS,
          `${label} transaction population via RPC #${i + 1}`,
          () => connected[method].populateTransaction(...args) as Promise<ethers.TransactionRequest>,
        );
        if (nonce !== undefined) populated.nonce = nonce;
        if (wantsGasLimitBuffer(opts) && populated.gasLimit == null) {
          try {
            const est = (await withRpcRequestTimeout<bigint>(
              RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS,
              `${label} gas estimation via RPC #${i + 1}`,
              () => connected[method].estimateGas(...args) as Promise<bigint>,
            ));
            populated.gasLimit = bufferedGasLimit(est, opts);
          } catch (estErr) {
            // A CALL_EXCEPTION is the contract's deterministic answer to THIS exact call. Running
            // `signer.populateTransaction(populated)` after that answer asks for the same gas
            // estimate again (and fetches a nonce that can never be used) before surfacing the
            // same revert. RandomSampling's expected NoEligibleContextGraph result is the dominant
            // idle-path example. Preserve the original error for the feature boundary to translate;
            // no nonce is allocated, nothing is signed, and nothing is broadcast.
            //
            // Keep every other estimate failure on the established policy below: local governor
            // pressure retries later, endpoint failures fail over where possible, and the final
            // endpoint may still use ethers' unbuffered population fallback.
            if (errorCode(estErr) === 'CALL_EXCEPTION') {
              throw estErr;
            }
            // Local governor pressure is caller-level backpressure, not an
            // endpoint defect and not permission to drop the requested OOG
            // headroom. Preserve the original retry-later error unchanged:
            // the caller may retry later, while this transport must neither
            // switch providers nor sign an unbuffered transaction.
            if (classifyRpcRetryDisposition(estErr) === 'retry-later') {
              throw estErr;
            }
            // A RETRYABLE estimate failure must not silently drop the OOG
            // headroom: if another RPC is left, re-throw so the loop fails over
            // to it (it may estimate fine and apply the buffer). Only on the LAST
            // provider — or for a non-retryable estimate error, where failover
            // can't help — fall back to ethers' own unbuffered estimate during
            // the signer-side preparation, leaving a breadcrumb so a recurring
            // OOG isn't a mystery.
            const hasMoreProviders = i < attempts.length - 1;
            if (isRpcEndpointFailoverEligible(estErr) && hasMoreProviders) {
              throw estErr;
            }
            console.warn(
              `[chain] ${label}: buffered gas estimation failed; falling back to ` +
              `ethers' unbuffered estimate (no OOG headroom applied): ` +
              `${hostOnlyRpcText(estErr instanceof Error ? estErr.message : String(estErr))}`,
            );
          }
        }
        const transaction = await withRpcRequestTimeout<ethers.TransactionRequest>(
          RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS,
          `${label} signer population via RPC #${i + 1}`,
          () => this.prepareForSigning(rpcSigner, populated),
        );
        // Prepared (nonce read) on this endpoint → 'nonceWrite' marks it WRITE-proven, so it's preferred for the
        // caller's broadcast, receipt and confirming re-reads AND for subsequent populates.
        attempt.recordSuccess();
        noteRpcServed(`${label} preparation`, endpoint.rpcUrl, { mode: 'read', key: this.servedWriteKey('tx-preparation') });
        return { transaction, signer: rpcSigner };
      } catch (err) {
        if (!(err instanceof WalletCountBehindError) && !isRpcEndpointFailoverEligible(err)) throw err;
        lastRetryable = err;
        attempt.recordFailure(); // de-prefer a failed backend
        if (i < attempts.length - 1) {
          noteRpcFailover(`${label} preparation`, endpoint.rpcUrl, err, attempts[i + 1].endpoint.rpcUrl);
        }
      }
    }
    if (lastRetryable instanceof WalletCountBehindError) throw lastRetryable;
    if (lastRetryable) noteRpcExhaustion(`${label} preparation`, canonical.map((e) => e.rpcUrl));
    // Single provider → the provider's own text; multiple → a host list plus that text. EITHER WAY it passes
    // through `hostOnlyRpcText`: ethers embeds the request URL in an HTTP-level error and a configured rpcUrl may
    // carry an API key, while this message reaches HTTP clients (e.g. the create+publish 207 tail), logs and the
    // publisher's persisted failure records. The original error stays reachable as `cause`.
    const message = canonical.length <= 1
      ? hostOnlyRpcText(errorMessage(lastRetryable))
      : `${label} transaction preparation failed on all configured RPC endpoints ` +
        `(${canonical.map((e) => rpcHost(e.rpcUrl)).join(', ')}): ${hostOnlyRpcText(errorMessage(lastRetryable))}`;
    // Preparation exhausted every endpoint. This is the PREPARE phase
    // (populateTransaction / eth_estimateGas), NOT the broadcast — label it
    // eth_estimateGas so it doesn't collide with the genuine
    // eth_sendRawTransaction failover counter in the broadcast loop.
    getMetrics().chainRpcFailoverTotal.add(1, {
      rpc_method: 'eth_estimateGas', chain_id: this.chainId(), reason: 'exhausted',
    });
    throw new RpcEndpointsExhaustedError(message, {
      cause: lastRetryable,
      rpcUrls: canonical.map((e) => e.rpcUrl),
    });
  }

  /**
   * A wallet's pending nonce, read where a write's preparation reads its nonce: in the 'nonceWrite' order, so on a
   * write-proven backend first. A caller deciding whether a nonce is still free sees the mempool its writes reach.
   * Read only: no outcome is recorded, so it never moves the preference.
   */
  async pendingNonce(address: string, label: string): Promise<number> {
    const attempts = this.stickiness.attempts(this.getEndpoints(), 'nonceWrite');
    let lastRetryable: unknown = new Error(`${label}: no RPC endpoint`);
    for (let i = 0; i < attempts.length; i += 1) {
      const { endpoint } = attempts[i];
      try {
        const provider = await this.providerForAttempt(endpoint, RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS, `${label} chainId validation via RPC #${i + 1}`);
        return await withRpcRequestTimeout<number>(RPC_TRANSACTION_POPULATION_ATTEMPT_TIMEOUT_MS, `${label} via RPC #${i + 1}`,
          () => provider.getTransactionCount(address, 'pending'));
      } catch (err) {
        if (!isRpcEndpointFailoverEligible(err)) throw err;
        lastRetryable = err;
      }
    }
    throw lastRetryable;
  }

  /**
   * Per-endpoint broadcast of an ALREADY-SIGNED tx (signer-free — never
   * re-signs). IDEMPOTENT: an `isKnownTransactionError` (the tx is already
   * known/pending/mined) is treated as success (`return`) so a set-retry
   * re-broadcast of the byte-identical tx cannot fail. A non-retryable error
   * propagates AT ONCE; all-endpoints exhaustion → typed `RPC_ENDPOINTS_EXHAUSTED`
   * (→ retryable 503), mirroring the preparation loop + CLI path.
   *
   * #3591 — callers re-run a job on a refusal for funds, because it proves the transaction never
   * took effect. An endpoint can accept a transaction and lose its answer while the next one, which
   * may lag behind it, still refuses the same bytes. So a refusal surfaces only when no earlier
   * attempt may have been accepted; otherwise the loop goes on and the outcome stays unknown. A nonce
   * refused as used may be this transaction's own, even at the first answer, because a gateway may
   * have sent it to several servers: it counts as sent if an endpoint holds it.
   */
  async broadcast(signedTx: string, txHash: string, label: string): Promise<void> {
    const chainId = this.chainId();
    return withSpan(
      'chain.tx_submit',
      async (span) => {
        const metrics = getMetrics();
        const startedAt = Date.now();
        try {
          const canonical = this.getEndpoints();
          const attempts = this.stickiness.attempts(canonical, 'write');
          let lastRetryable: unknown;
          let mayHaveBeenAccepted = false;
          for (let i = 0; i < attempts.length; i += 1) {
            const attempt = attempts[i];
            const endpoint = attempt.endpoint;
            let sendStarted = false;
            span.addEvent('broadcast.attempt', { attempt: i + 1 });
            try {
              const provider = await this.providerForAttempt(
                endpoint,
                RPC_BROADCAST_ATTEMPT_TIMEOUT_MS,
                `${label} chainId validation via RPC #${i + 1}`,
              );
              sendStarted = true;
              await withRpcRequestTimeout(
                RPC_BROADCAST_ATTEMPT_TIMEOUT_MS,
                `${label} broadcast via RPC #${i + 1}`,
                () => provider.broadcastTransaction(signedTx),
              );
              span.setAttribute('dkg.tx_hash', txHash);
              this.recordRpcOutcome('eth_sendRawTransaction', 'ok');
              attempt.recordSuccess();
              noteRpcServed(`${label} broadcast`, endpoint.rpcUrl, { mode: 'write' });
              return;
            } catch (err) {
              const nonceUsed = isNonceTooLowError(err);
              const held = nonceUsed && await endpointsHoldTransaction(this, txHash);
              if (isKnownTransactionError(err) || held) {
                // Already-known / already-mined tx is success for our purposes.
                span.setAttribute('dkg.tx_hash', txHash);
                span.addEvent('broadcast.already_known', { attempt: i + 1 });
                this.recordRpcOutcome('eth_sendRawTransaction', 'ok');
                attempt.recordSuccess();
                noteRpcServed(`${label} broadcast`, endpoint.rpcUrl, { mode: 'write' });
                return;
              }
              if (classifyRpcRetryDisposition(err) === 'retry-later') {
                this.recordRpcOutcome('eth_sendRawTransaction', this.rpcOutcome(err), { retryable: true });
                if (errorCode(err) === 'RPC_REQUEST_GOVERNOR_QUEUE_FULL') {
                  // This attempt did not start, but an earlier endpoint may have accepted the
                  // same transaction. Keep the hash and an open outcome at the HTTP boundary.
                  throw new ChainRpcTransportError(
                    'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
                    hostOnlyRpcText(errorMessage(err)),
                    { cause: err, txHash },
                  );
                }
                throw err;
              }
              if (held === undefined) mayHaveBeenAccepted = true;
              const refusedAfterPossibleAcceptance = mayHaveBeenAccepted && (nonceUsed || isInsufficientFundsError(err));
              if (!refusedAfterPossibleAcceptance && !isRpcEndpointFailoverEligible(err)) {
                this.recordRpcOutcome('eth_sendRawTransaction', this.rpcOutcome(err), { retryable: false });
                throw err;
              }
              if (refusedAfterPossibleAcceptance) {
                noteRefusalAfterPossibleAcceptance(`${label} broadcast`, txHash, nonceUsed);
                lastRetryable ??= new Error('no endpoint answered whether it has the transaction');
              } else {
                mayHaveBeenAccepted ||= sendStarted && broadcastAttemptMayHaveBeenAccepted(err);
                lastRetryable = err;
                attempt.recordFailure(); // de-prefer a failed backend
              }
              if (i < attempts.length - 1) {
                noteRpcFailover(`${label} broadcast`, endpoint.rpcUrl, err, attempts[i + 1].endpoint.rpcUrl);
              }
            }
          }
          // All configured endpoints exhausted.
          this.recordRpcOutcome('eth_sendRawTransaction', this.rpcOutcome(lastRetryable), { retryable: true, exhausted: true });
          if (lastRetryable) noteRpcExhaustion(`${label} broadcast`, canonical.map((e) => e.rpcUrl));
          // Typed transport error (mirroring the preparation loop + CLI path) so a
          // broadcast-time all-endpoints-exhausted failure maps to a retryable 503 at
          // the HTTP boundary, not a generic 500 — an exhaustion after a provider
          // populated/signed would otherwise surface code-less.
          throw new RpcEndpointsExhaustedError(
            `${label} broadcast failed on all configured RPC endpoints for tx ${txHash}: ${hostOnlyRpcText(errorMessage(lastRetryable))}`,
            { cause: lastRetryable, rpcUrls: canonical.map((e) => e.rpcUrl), txHash, mayHaveBeenAccepted },
          );
        } finally {
          metrics.chainRpcDuration.record(Date.now() - startedAt, {
            rpc_method: 'eth_sendRawTransaction', chain_id: chainId,
          });
        }
      },
      { attributes: { 'rpc.method': 'eth_sendRawTransaction', 'dkg.chain_id': chainId } },
    );
  }

  /**
   * Per-endpoint receipt fetch. A provider that RESPONDS (even with a `null`
   * "not yet mined" receipt) sets `sawNonErrorResponse` and the method yields
   * `null` rather than an exhaustion — only an all-endpoints-ERRORED lookup throws
   * the typed `RPC_RECEIPT_LOOKUP_FAILED` (kept DISTINCT from
   * `RPC_ENDPOINTS_EXHAUSTED` so the shared receipt-wait primitive can tell "no
   * receipt yet" from "transport down"). When supplied, `deadlineMs` caps the
   * COMPLETE endpoint pass so no per-attempt timer outlives the operation.
   */
  async getReceipt(
    txHash: string,
    options: ReceiptLookupOptions = {},
  ): Promise<ethers.TransactionReceipt | null> {
    const chainId = this.chainId();
    const logLabel = options.logLabel ?? 'receipt lookup';
    const run = () => withSpan(
      'chain.tx_wait',
      async (span) => {
        const metrics = getMetrics();
        const startedAt = Date.now();
        try {
          const receipt = await this.runAcrossProviders(
            logLabel,
            provider => provider.getTransactionReceipt(txHash),
            {
              isRetryable: error => !options.signal?.aborted && isRpcEndpointFailoverEligible(error),
              intent: 'receiptRead',
              attemptTimeoutMs: () => RPC_RECEIPT_ATTEMPT_TIMEOUT_MS,
              ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
              isEmptyResult: value => value == null,
              emptyResultPolicy: 'any-empty',
              onAttempt: attempt => span.addEvent('receipt.attempt', { attempt }),
              onServed: endpoint => {
                noteRpcServed(logLabel, endpoint.rpcUrl, {
                  mode: 'read',
                  key: this.servedWriteKey('receipt-lookup'),
                });
              },
            },
          );

          if (receipt) {
            span.setAttribute('dkg.tx_hash', txHash);
            this.recordRpcOutcome('eth_getTransactionReceipt', 'ok');
            return receipt;
          }
          // At least one backend answered but the tx is not yet mined (null
          // receipt). This is a benign poll tick, not a terminal outcome, so we
          // intentionally do NOT emit an outcome metric here (the surrounding
          // poll loop calls this repeatedly until mined/timeout).
          span.setAttribute('dkg.receipt_pending', true);
          return null;
        } catch (err) {
          if (err instanceof ProviderSetExhaustedError) {
            const cause = (err as Error & { cause?: unknown }).cause ?? err;
            noteRpcExhaustion(logLabel, err.rpcUrls ?? []);
            this.recordRpcOutcome('eth_getTransactionReceipt', this.rpcOutcome(cause), {
              retryable: true,
              exhausted: true,
            });
            throw new ChainRpcTransportError(
              'RPC_RECEIPT_LOOKUP_FAILED',
              `Receipt lookup for transaction ${txHash} failed on all configured RPC endpoints: ${hostOnlyRpcText(errorMessage(cause))}`,
              { cause, txHash },
            );
          }
          this.recordRpcOutcome('eth_getTransactionReceipt', this.rpcOutcome(err), {
            retryable: false,
          });
          throw err;
        } finally {
          metrics.chainRpcDuration.record(Date.now() - startedAt, {
            rpc_method: 'eth_getTransactionReceipt', chain_id: chainId,
          });
        }
      },
      { attributes: { 'rpc.method': 'eth_getTransactionReceipt', 'dkg.chain_id': chainId } },
    );
    return options.signal
      ? withRpcRequestContext({ signal: options.signal }, run)
      : run();
  }

  /**
   * Canonical policy for `read`, `readContract`, and `getReceipt`, using the
   * shared ordered provider pass. This wrapper owns endpoint ordering,
   * validation+request attempt budgets, stickiness transitions and exhaustion.
   * Receipt lookups add an absolute deadline and accept any real null response;
   * ordinary nullable reads retain their stricter all-empty contract.
   */
  private async runAcrossProviders<T>(
    label: string,
    fn: (provider: JsonRpcProvider) => Promise<T>,
    options: ProviderPassOptions<T>,
  ): Promise<T> {
    // `canonical` = the configured order (index 0 = primary), used for the cap,
    // the exhaustion aggregate, and the "which is the primary" check. `attempts`
    // = the per-op iteration order (preferred-first when sticky), each entry
    // binding its endpoint + outcome recorders. Same members, possibly reordered —
    // so the cap/exhaustion contract stays canonical while only the try-order changes.
    const canonical = this.getEndpoints();
    // A read that an endpoint has refused by policy starts at the others; the
    // refusing endpoint stays in the pass, last. Stickiness owns the full plan
    // using refusal memory before binding each outcome recorder. A
    // tip-sensitive read keeps the configured order, as it does under
    // stickiness, and so does every read when ordering is switched off.
    const attempts = this.stickiness.readAttempts(canonical, options.intent, {
      label, memory: this.readRefusals,
    });
    const configuredAttemptTimeoutMs = options.attemptTimeoutMs(canonical.length);
    let allEndpointsThrottled = true;
    let retryAfterMs: number | undefined;
    // Attempts that timed out because their requests waited in this node's own admission queue.
    const timedOutOnLocalWait = new Set<(typeof attempts)[number]>();
    const qaAttempts: string[] = [];
    const result = await runRpcProviderPass(attempts, (attempt, index) => {
      // Prepare an immutable budget before observers, then attach it to this
      // attempt's runner so validation and request share the same deadline.
      const attemptStartedAt = Date.now();
      const deadlineRemainingMs = options.deadlineMs === undefined
        ? undefined
        : options.deadlineMs - attemptStartedAt;
      if (deadlineRemainingMs !== undefined && deadlineRemainingMs <= 0) return null;
      const attemptBudgetMs = deadlineRemainingMs === undefined
        ? configuredAttemptTimeoutMs
        : configuredAttemptTimeoutMs === undefined
          ? deadlineRemainingMs
          : Math.min(configuredAttemptTimeoutMs, deadlineRemainingMs);
      const attemptDeadlineMs = attemptBudgetMs === undefined
        ? undefined
        : attemptStartedAt + attemptBudgetMs;
      return async () => {
        const endpoint = attempt.endpoint;
        let localWaitMs = 0;
        const onStageEnd = (stage: RpcRequestWindow) => {
          localWaitMs += stage.localWaitMs;
          qaAttempts.push(`stage took ${Date.now() - attemptStartedAt} ms of ${attemptBudgetMs ?? 'no limit'}, waited ${Math.round(localWaitMs)} ms here, expired=${stage.expired}`);
          if (stage.expired && attemptBudgetMs !== undefined && localWaitUsedUpAttempt(localWaitMs, attemptBudgetMs)) {
            timedOutOnLocalWait.add(attempt);
          }
        };
        const provider = await this.runProviderAttemptStage(
          () => { attempt.recordStart(); return endpoint.providerForRequest(); },
          attemptDeadlineMs,
          `${label} chainId validation via RPC #${index + 1}`,
          onStageEnd,
        );
        return this.runProviderAttemptStage(
          () => { attempt.recordStart(); return fn(provider); },
          attemptDeadlineMs,
          `${label} via RPC #${index + 1}`,
          onStageEnd,
        );
      };
    }, {
      isRetryable: error => options.isRetryable(error),
      onAttempt: (_attempt, index) => options.onAttempt?.(index + 1),
      isEmptyResult: (value) => {
        const empty = options.isEmptyResult?.(value) ?? false;
        // Benign emptiness neither de-prefers a backend nor emits failover.
        if (empty) allEndpointsThrottled = false;
        return empty;
      },
      onServed: (attempt, value) => {
        attempt.recordSuccess();
        options.onServed(attempt.endpoint, value);
      },
      onFailure: (attempt, error, index) => {
        if (!isThrottleRpcError(error)) {
          allEndpointsThrottled = false;
        } else {
          const hint = errorRetryAfterMs(error);
          if (hint !== undefined) retryAfterMs = Math.max(retryAfterMs ?? 0, hint);
        }
        if (timedOutOnLocalWait.has(attempt)) {
          attempt.recordInconclusive(); // #2949: this node was busy, the endpoint did not fail
          return;
        }
        attempt.recordFailure(error); // de-prefer a failed backend; remember a refusal
        const canTryNext = options.deadlineMs === undefined || Date.now() < options.deadlineMs;
        if (index < attempts.length - 1 && canTryNext) {
          noteRpcFailover(label, attempt.endpoint.rpcUrl, error, attempts[index + 1].endpoint.rpcUrl);
        }
      },
    });
    if (result.status === 'served') return result.value;
    const lastRetryable = result.lastError;
    const sawEmpty = result.empty !== null;
    // Ordinary nullable reads require an all-empty pass, so any real transport
    // error still exhausts. Receipt polls opt into `any-empty`: one endpoint's
    // real null response is enough to report "not mined yet" despite a transient
    // peer failure, matching their long-standing saw-non-error contract.
    if (lastRetryable && !(sawEmpty && options.emptyResultPolicy === 'any-empty')) {
      // Single provider → carry the typed code but keep the original message
      // (there is no second endpoint, so the raw message reads cleaner and any
      // message-inspecting caller keeps seeing it). Multiple providers → the
      // host-only "all endpoints" aggregate. Either way every URL in the
      // provider's message is reduced to its host: ethers quotes the full
      // request URL in the message of an HTTP-level error, a configured rpcUrl
      // may carry an API key, and this message reaches logs and HTTP clients via
      // response paths that echo err.message. Mirrors the write preparation
      // loop's single-vs-multi message handling. Built from CANONICAL order so
      // the error's `rpcUrls` stays a stable configured-order contract
      // regardless of the per-op reorder.
      const detail = hostOnlyRpcText(errorMessage(lastRetryable));
      console.warn(`[chain] QA-WHY exhausted ${label}: ${errorCode(lastRetryable)} ${detail.slice(0, 200)} | ${qaAttempts.slice(-4).join(' / ')} | local=${timedOutOnLocalWait.size}`);
      const message = canonical.length <= 1
        ? detail
        : `${label} read failed on all configured RPC endpoints ` +
          `(${canonical.map((e) => rpcHost(e.rpcUrl)).join(', ')}): ${detail}`;
      throw new ProviderSetExhaustedError(message, allEndpointsThrottled ? 'all-throttled' : 'mixed', {
        cause: lastRetryable,
        rpcUrls: canonical.map((e) => e.rpcUrl),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    // Either every endpoint returned empty with no errors, or the caller's
    // `any-empty` policy accepted at least one empty response.
    if (result.empty !== null) return result.empty.value;
    if (result.stopped) {
      throw createRpcTimeoutError(`${label} exceeded its operation deadline`);
    }
    // Unreachable when >=1 endpoint is configured (each iteration returns,
    // continues on empty, or throws / sets lastRetryable). Guard the 0-endpoint case.
    throw new RpcEndpointsExhaustedError(
      `${label} read failed: no configured RPC endpoints`,
      { rpcUrls: [] },
    );
  }

  /**
   * Run one validation/request stage inside the SAME per-attempt budget. The
   * stage thunk is invoked only after checking the remaining budget, so a slow
   * validation can time out without a detached receipt lookup starting later.
   */
  private async runProviderAttemptStage<T>(
    stage: () => Promise<T>,
    attemptDeadlineMs: number | undefined,
    label: string,
    onEnd: (stage: RpcRequestWindow) => void,
  ): Promise<T> {
    if (attemptDeadlineMs === undefined) return stage();
    const remainingMs = attemptDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      onEnd({ expired: true, localWaitMs: 0 });
      throw createRpcTimeoutError(`${label} exceeded its endpoint-attempt deadline`);
    }
    return withRpcRequestTimeout(remainingMs, label, stage, onEnd);
  }

  /**
   * Shared endpoint-set orchestration for provider and contract reads. A
   * recoverable all-throttled pass stays internal; terminal exhaustion is
   * reported exactly once only after the retry policy has settled.
   */
  private async runReadPasses<T>(
    label: string,
    runPass: () => Promise<T>,
    endpointSetRetry?: ReadOpts['endpointSetRetry'],
  ): Promise<T> {
    try {
      return endpointSetRetry === 'all-throttled'
        ? await this.withThrottleRetries(runPass)
        : await runPass();
    } catch (error) {
      if (error instanceof ProviderSetExhaustedError) {
        noteRpcExhaustion(label, error.rpcUrls ?? []);
      }
      throw error;
    }
  }

  private async withThrottleRetries<T>(run: () => Promise<T>): Promise<T> {
    for (let retry = 0; ; retry += 1) {
      try {
        return await run();
      } catch (error) {
        // A raw 429 from a caller-supplied non-retryable classifier must retain
        // its no-failover/no-retry contract. Only retry a typed FULL-POOL
        // exhaustion produced by runAcrossProviders.
        if (!(error instanceof ProviderSetExhaustedError)
          || error.exhaustionKind !== 'all-throttled'
          || retry >= this.readThrottleRetries) throw error;
        await sleep(this.readThrottleBackoffMs * (2 ** retry));
      }
    }
  }

  /**
   * Rebind a CONTRACT to `runner` (a provider for a view read) for one
   * per-endpoint attempt, leaving the caller's boot-bound handle untouched. The
   * `as Contract` recovers the dynamic-method index signature ethers'
   * `BaseContract.connect` drops.
   */
  private rebindContract(contract: Contract, runner: JsonRpcProvider | EvmSigner): Contract {
    return contract.connect(runner) as Contract;
  }

  private async providerForAttempt(
    endpoint: RpcEndpoint,
    timeoutMs: number | undefined,
    timeoutLabel: string,
  ): Promise<JsonRpcProvider> {
    if (timeoutMs == null) return endpoint.providerForRequest();
    return withRpcRequestTimeout(timeoutMs, timeoutLabel, () => endpoint.providerForRequest());
  }

  /** Rebind a SIGNER to `provider` for one per-endpoint preparation attempt. */
  private rebindSigner(signer: EvmSigner, provider: JsonRpcProvider): EvmSigner {
    return signer.connect(provider);
  }
}
