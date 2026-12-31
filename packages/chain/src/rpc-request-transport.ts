// SPDX-License-Identifier: Apache-2.0

import { captureRpcActivityObserver, notifyRpcActivity, withRpcActivityObserver, type RpcActivityObserver } from './rpc-activity-observer.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chainRpcFetch } from './rpc-http1-dispatcher.js';
import {
  FetchRequest,
  JsonRpcProvider,
  Transaction,
} from 'ethers';
import type {
  FetchCancelSignal,
  FetchGetUrlFunc,
  JsonRpcApiProviderOptions,
  JsonRpcPayload,
  JsonRpcResult,
  Network,
  Networkish,
  TransactionResponse,
  TransactionResponseParams,
} from 'ethers';
import { errorCode, errorMessage } from './evm-adapter-errors.js';
import {
  createRpcAdmissionTimeoutError,
  createRpcTimeoutError,
} from './chain-rpc-transport-error.js';
import {
  captureRpcUsageIssuerContext,
  withRpcUsageIssuerContext,
  type RpcUsageIssuerContext,
} from './rpc-usage.js';
import { rpcRequestAbortReason } from './rpc-request-abort.js';
import { recordRpcAdmissionWait, recordFailedRpcAdmissionWait, recordRpcEndpointLatency } from './rpc-request-timing.js';

export type RpcRequestClass = 'foreground' | 'background';

/**
 * Internal admission priority for a read that must complete before its
 * fail-closed security deadline. It changes queue order inside the request's
 * own class, and in the background class the request is not held by the
 * start-up delay. The request still consumes that class's ordinary rate
 * budget.
 *
 * `awaited` marks background work that somebody is waiting for. It may also
 * take a permit that would otherwise go unused; see `RpcRequestGovernor`.
 * In the foreground class it changes nothing.
 */
export type RpcRequestAdmissionPriority = 'authority' | 'awaited';

/**
 * What one deadline-bound attempt is doing at the HTTP boundary: requests still
 * waiting for local admission, and requests awaiting an endpoint response. A nested
 * deadline (a shared chainId validation inside an endpoint attempt) reports to
 * every enclosing attempt as well.
 */
interface RpcAttemptProgress {
  waitingForAdmission: number;
  inFlight: number;
  /** Time spent only waiting for admission, up to `changedAt`. */
  localWaitMs: number;
  changedAt: number;
  readonly timeoutSignal: AbortSignal;
  readonly enclosing?: RpcAttemptProgress;
}

/** Requests are queued locally and no endpoint has one: whatever time passes now is this node's own. */
function onlyWaitsForAdmission(attempt: RpcAttemptProgress): boolean {
  return attempt.inFlight === 0 && attempt.waitingForAdmission > 0;
}

function settleLocalWait(attempt: RpcAttemptProgress): void {
  const now = performance.now();
  if (onlyWaitsForAdmission(attempt)) attempt.localWaitMs += now - attempt.changedAt;
  attempt.changedAt = now;
}

function noteAttemptProgress(
  progress: RpcAttemptProgress | undefined,
  update: (attempt: RpcAttemptProgress) => void,
): void {
  for (let attempt = progress; attempt !== undefined; attempt = attempt.enclosing) {
    settleLocalWait(attempt);
    update(attempt);
  }
}

/** How one {@link withRpcRequestTimeout} window ended. */
export interface RpcRequestWindow {
  /** Its own deadline ended it, not a nested or enclosing deadline and not the caller. */
  readonly expired: boolean;
  /** How long its requests only waited for local admission, with none at an endpoint. */
  readonly localWaitMs: number;
}

/** A response deadline starts after admission and includes the complete body. */
export interface RpcResponseStallPolicy {
  readonly timeoutMs: number;
  readonly onTimeout?: (error: Error) => void;
}

/** One raw-RPC policy context: priority and cancellation cannot drift apart. */
export interface RpcRequestContext {
  /** A sealed job requires live identity on every contributing endpoint. */
  readonly expectedChainId?: bigint;
  readonly recoveryLifecycle?: string;
  readonly requestClass: RpcRequestClass;
  readonly admissionPriority?: RpcRequestAdmissionPriority;
  readonly signal?: AbortSignal;
  readonly responseStallPolicy?: RpcResponseStallPolicy;
  /** Set by {@link withGroupedContractReads}; nested scopes inherit it, owned and detached work does not. */
  readonly groupsContractReads?: true;
  /** Set by {@link withRpcRequestTimeout}; nested scopes inherit it. */
  readonly attemptProgress?: RpcAttemptProgress;
}

export interface RpcRequestContextInput {
  /** A sealed job requires live identity on every contributing endpoint. */
  readonly expectedChainId?: bigint;
  readonly recoveryLifecycle?: string;
  readonly requestClass?: RpcRequestClass;
  readonly admissionPriority?: RpcRequestAdmissionPriority;
  readonly signal?: AbortSignal;
  /** Compatibility input; normalized into the separate activity scope. Null explicitly clears it. */
  readonly onProgress?: RpcActivityObserver | null;
  readonly responseStallPolicy?: RpcResponseStallPolicy;
}

const rpcRequestContext = new AsyncLocalStorage<RpcRequestContext>();

function inheritChainId(input: RpcRequestContextInput, parent: RpcRequestContext) {
  const expectedChainId = input.expectedChainId ?? parent.expectedChainId;
  if (parent.expectedChainId !== undefined && expectedChainId !== parent.expectedChainId) {
    throw new Error('Conflicting RPC chain bindings');
  }
  return expectedChainId;
}

export function activeRpcRequestContext(): RpcRequestContext {
  return rpcRequestContext.getStore() ?? { requestClass: 'foreground' };
}

/**
 * Establish one compositional request policy boundary. Nested scopes inherit
 * priority and cancellation, composing an explicit child signal when present.
 */
export function withRpcRequestContext<T>(input: RpcRequestContextInput, fn: () => T): T {
  const parent = activeRpcRequestContext();
  const expectedChainId = inheritChainId(input, parent);
  const admissionPriority = input.admissionPriority ?? parent.admissionPriority;
  const inheritedSignal = parent.signal;
  const signal = inheritedSignal === undefined
    ? input.signal
    : input.signal === undefined || input.signal === inheritedSignal
      ? inheritedSignal
      : AbortSignal.any([inheritedSignal, input.signal]);
  const observer = input.onProgress === undefined ? captureRpcActivityObserver() : input.onProgress ?? undefined;
  const responseStallPolicy = input.responseStallPolicy ?? parent.responseStallPolicy;
  return withRpcActivityObserver(observer, () => rpcRequestContext.run({
    requestClass: input.requestClass ?? parent.requestClass,
    ...(expectedChainId === undefined ? {} : { expectedChainId }),
    recoveryLifecycle: parent.recoveryLifecycle ?? input.recoveryLifecycle,
    ...(admissionPriority === undefined ? {} : { admissionPriority }),
    ...(signal === undefined ? {} : { signal }),
    ...(responseStallPolicy === undefined ? {} : { responseStallPolicy }),
    ...(parent.groupsContractReads === undefined ? {} : { groupsContractReads: true }),
    ...(parent.attemptProgress === undefined ? {} : { attemptProgress: parent.attemptProgress }),
  }, fn));
}

/**
 * Let the batchable views `fn` reads share requests in the foreground class as
 * well (see `evm-background-read-batching.ts`). For a caller that needs its
 * answers soon, but asks for so many that one request each is a burden:
 * background reads already share theirs, under a budget that can hold them
 * back for longer than such a caller has.
 *
 * It changes how a read travels, not what it answers. A shared request serves
 * several callers, so none of them cancels it; each caller's wait still ends
 * on its own signals.
 */
export function withGroupedContractReads<T>(fn: () => T): T {
  return rpcRequestContext.run({ ...activeRpcRequestContext(), groupsContractReads: true }, fn);
}

/**
 * Establish a lifecycle-owned request boundary. Priority still inherits when
 * omitted, while cancellation belongs exclusively to the explicit owner.
 * Shared physical work uses this boundary so its first waiter cannot cancel it.
 */
export function withOwnedRpcRequestContext<T>(
  input: RpcRequestContextInput,
  fn: () => T,
): T {
  return runOwnedRpcRequestContext(input, activeRpcRequestContext().attemptProgress, fn);
}

function runOwnedRpcRequestContext<T>(
  input: RpcRequestContextInput,
  attemptProgress: RpcAttemptProgress | undefined,
  fn: () => T,
): T {
  const parent = activeRpcRequestContext();
  const expectedChainId = inheritChainId(input, parent);
  const admissionPriority = input.admissionPriority ?? parent.admissionPriority;
  const observer = input.onProgress ?? undefined;
  return withRpcActivityObserver(observer, () => rpcRequestContext.run({
    requestClass: input.requestClass ?? parent.requestClass,
    ...(expectedChainId === undefined ? {} : { expectedChainId }),
    recoveryLifecycle: parent.recoveryLifecycle ?? input.recoveryLifecycle,
    ...(admissionPriority === undefined ? {} : { admissionPriority }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    // Owned physical/background work cannot keep a first waiter's observer.
    // Shared owners must explicitly choose their own response policy; never
    // inherit a first waiter's endpoint controller or physical deadline.
    ...(input.responseStallPolicy === undefined ? {} : { responseStallPolicy: input.responseStallPolicy }),
    ...(attemptProgress === undefined ? {} : { attemptProgress }),
  }, fn));
}

/**
 * Run adapter-owned shared work outside every caller's request policy: no
 * inherited priority, cancellation, observer, attempt accounting or usage
 * attribution. A request that serves several callers at once has none of
 * theirs; each of them waits for it under its own. Work that serves one kind
 * of caller alone may be given that kind's priority.
 */
export function withDetachedRpcRequestContext<T>(
  requestClass: RpcRequestClass,
  fn: () => T,
  admissionPriority?: RpcRequestAdmissionPriority,
): T {
  return withRpcActivityObserver(undefined, () => rpcRequestContext.run(
    { requestClass, ...(admissionPriority === undefined ? {} : { admissionPriority }) },
    () => withRpcUsageIssuerContext({}, fn),
  ));
}

/**
 * Bind `fn` to the request policy and usage attribution active right now, for
 * work its caller issues but another async context runs later on its behalf.
 */
export function bindActiveRpcRequestScope<T>(fn: () => T): () => T {
  const request = activeRpcRequestContext();
  const usage = captureRpcUsageIssuerContext();
  const observer = captureRpcActivityObserver();
  return () => withRpcActivityObserver(observer, () =>
    rpcRequestContext.run(request, () => withRpcUsageIssuerContext(usage, fn)));
}

export function activeRpcRequestAbortSignal(): AbortSignal | undefined {
  return activeRpcRequestContext().signal;
}

/** Normalize caller/deadline cancellation consistently at every transport gate. */
export function throwRpcRequestAbortReason(signal: AbortSignal): never {
  throw rpcRequestAbortReason(signal);
}

/** Native deadline errors and ethers response timeouts end a stalled endpoint. */
export function isRpcRequestTimeout(error: unknown): boolean {
  return ['RPC_TIMEOUT', 'TIMEOUT', 'TIMEOUT_ERROR'].includes(errorCode(error));
}

/**
 * Run an entire provider attempt inside a cancellable deadline. The signal is
 * visible both to governor admission and to the concrete HTTP transport, while
 * the explicit race keeps the caller's timeout prompt even if third-party code
 * is temporarily between cancellable stages (for example in retry backoff).
 *
 * A deadline that expires while the attempt's request still waits for local
 * governor admission, with no endpoint request still in flight, says nothing about the endpoint:
 * it rejects with the local-capacity code instead of a timeout, so failover
 * neither blames this endpoint nor queues again behind the same governor.
 *
 * A request admitted shortly before the deadline does time out at the endpoint.
 * `onEnd` reports the local wait, so the caller can tell whether that endpoint
 * had a fair chance to answer.
 */
export async function withRpcRequestTimeout<T>(
  timeoutMs: number,
  label: string,
  fn: () => Promise<T>,
  onEnd?: (window: RpcRequestWindow) => void,
): Promise<T> {
  const timeoutController = new AbortController();
  const parentSignal = activeRpcRequestAbortSignal();
  const signal = parentSignal === undefined
    ? timeoutController.signal
    : AbortSignal.any([parentSignal, timeoutController.signal]);
  const timeoutError = createRpcTimeoutError(`${label} timed out after ${timeoutMs}ms`);
  const enclosing = activeRpcRequestContext().attemptProgress;
  const progress: RpcAttemptProgress = {
    waitingForAdmission: 0,
    inFlight: 0,
    localWaitMs: 0,
    changedAt: performance.now(),
    timeoutSignal: timeoutController.signal,
    ...(enclosing === undefined ? {} : { enclosing }),
  };
  const timer = setTimeout(() => timeoutController.abort(timeoutError), timeoutMs);
  timer.unref?.();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      if (timeoutController.signal.aborted && onlyWaitsForAdmission(progress)) {
        reject(createRpcAdmissionTimeoutError(
          `${label} exhausted its ${timeoutMs}ms deadline waiting for local RPC admission with no endpoint request in flight`,
          { cause: timeoutError },
        ));
        return;
      }
      try {
        throwRpcRequestAbortReason(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    const attempt = Promise.resolve(runOwnedRpcRequestContext({
      signal,
      onProgress: captureRpcActivityObserver(),
    }, progress, fn));
    return await Promise.race([attempt, aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    settleLocalWait(progress);
    onEnd?.({ expired: timeoutController.signal.aborted, localWaitMs: progress.localWaitMs });
  }
}

/** Wait for shared physical work without allowing this waiter to cancel it. */
export async function waitForActiveRpcRequest<T>(shared: Promise<T>): Promise<T> {
  const signal = activeRpcRequestAbortSignal();
  if (signal === undefined) return shared;
  if (signal.aborted) throwRpcRequestAbortReason(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      try {
        throwRpcRequestAbortReason(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([shared, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * FetchRequest transport that combines ethers' cancellation signal with the
 * caller-owned signal bound by {@link withRpcRequestContext}. Keeping the
 * bridge here lets JsonRpcProvider retain its native `_send` implementation;
 * this function owns only the HTTP request that can actually close the socket.
 */
export const cancellableRpcGetUrl: FetchGetUrlFunc = async (
  request: FetchRequest,
  signal?: FetchCancelSignal,
) => {
  signal?.checkSignal();
  const callerSignal = activeRpcRequestAbortSignal();
  if (callerSignal?.aborted) throwRpcRequestAbortReason(callerSignal);

  const controller = new AbortController();
  let cancelled = false;
  let callerCancelled = false;
  let timedOut = false;
  signal?.addListener(() => {
    cancelled = true;
    controller.abort();
  });
  const onCallerAbort = () => {
    callerCancelled = true;
    controller.abort();
  };
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  if (callerSignal?.aborted) onCallerAbort();

  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeout);
  try {
    let requestBody: ArrayBuffer | undefined;
    if (request.body) {
      requestBody = new ArrayBuffer(request.body.length);
      new Uint8Array(requestBody).set(request.body);
    }
    const response = await chainRpcFetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: requestBody,
      signal: controller.signal,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    const body = new Uint8Array(await response.arrayBuffer());
    return {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers,
      body: body.length > 0 ? body : null,
    };
  } catch (error) {
    if (callerCancelled && callerSignal) throwRpcRequestAbortReason(callerSignal);
    if (cancelled) {
      throw Object.assign(new Error('RPC request cancelled', { cause: error }), {
        code: 'CANCELLED',
      });
    }
    if (timedOut) {
      throw Object.assign(new Error(`RPC request timed out after ${request.timeout}ms`, {
        cause: error,
      }), { code: 'TIMEOUT' });
    }
    const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    throw Object.assign(
      new Error(`RPC fetch failed: ${errorMessage(error)}`, { cause: error }),
      {
        code: typeof causeCode === 'string' && causeCode.length > 0
          ? causeCode.toUpperCase()
          : 'NETWORK_ERROR',
      },
    );
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
};

const RPC_REQUEST_MAX_RETRIES = 5;
const RPC_REQUEST_RETRY_BACKOFF_CAP_MS = 1_500;

async function waitForRetryBackoff(delayMs: number): Promise<void> {
  const signal = activeRpcRequestAbortSignal();
  if (signal?.aborted) throwRpcRequestAbortReason(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      try {
        throwRpcRequestAbortReason(signal!);
      } catch (error) {
        reject(error);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Bounded ethers retry transport shared by every provider construction path. */
export function boundedRetryFetchRequest(
  url: string,
  maxRetries: number = RPC_REQUEST_MAX_RETRIES,
): FetchRequest {
  const request = new FetchRequest(url);
  request.getUrlFunc = cancellableRpcGetUrl;
  request.retryFunc = async (_attemptRequest, _response, attempt) => {
    if (attempt >= maxRetries) return false;
    await waitForRetryBackoff(
      Math.min(500 * (attempt + 1), RPC_REQUEST_RETRY_BACKOFF_CAP_MS),
    );
    return true;
  };
  return request;
}

export interface RpcRequestAdmission {
  acquireActiveRequest(signal?: AbortSignal): Promise<void>;
}

export interface RpcRequestProviderConfig {
  readonly maxRetries?: number;
  readonly providerOptions?: JsonRpcApiProviderOptions;
  readonly network?: Networkish;
  readonly endpointSlot?: number;
  readonly admission?: RpcRequestAdmission;
  readonly onRequest?: (method: string, endpointSlot?: number) => void;
  /** Provider-owned chain-ID response cap; discovery/validation share no caller owner. */
  readonly discoveryStallTimeoutMs?: number;
}

function methodsFromRequestBody(body: Uint8Array | null | undefined): string[] {
  try {
    if (!body || body.length === 0) return ['other'];
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    const methods = entries.map((entry) => String(
      entry && typeof entry === 'object' && 'method' in entry
        ? (entry as { method?: unknown }).method ?? 'other'
        : 'other',
    ));
    return methods.length > 0 ? methods : ['other'];
  } catch {
    return ['other'];
  }
}

async function admitAndObserveRpcAttempt(
  methods: readonly string[],
  transport: Pick<RpcRequestProviderConfig, 'admission' | 'onRequest' | 'endpointSlot'>,
): Promise<void> {
  const progress = activeRpcRequestContext().attemptProgress;
  if (transport.admission !== undefined) {
    noteAttemptProgress(progress, (attempt) => { attempt.waitingForAdmission += 1; });
    const waitStartedAt = performance.now();
    try {
      for (const _method of methods) await transport.admission.acquireActiveRequest();
      // Observation only: a refused or cancelled wait is not an admitted attempt.
      recordRpcAdmissionWait(activeRpcRequestContext().requestClass, performance.now() - waitStartedAt);
    } catch (error) {
      const signal = activeRpcRequestAbortSignal();
      let deadline = false;
      for (let attempt = progress; attempt !== undefined; attempt = attempt.enclosing) {
        if (attempt.timeoutSignal.aborted && signal?.reason === attempt.timeoutSignal.reason) {
          deadline = true;
          break;
        }
      }
      recordFailedRpcAdmissionWait(activeRpcRequestContext().requestClass,
        performance.now() - waitStartedAt, deadline ? 'deadline'
          : signal?.aborted ? 'cancelled' : 'rejected');
      throw error;
    } finally {
      noteAttemptProgress(progress, (attempt) => { attempt.waitingForAdmission -= 1; });
    }
  }
  try {
    for (const method of methods) {
      transport.onRequest?.(method, transport.endpointSlot);
    }
  } catch {
    /* optional instrumentation must never break transport */
  }
}

function createRpcProviderRequest(
  url: string,
  config: RpcRequestProviderConfig,
): FetchRequest {
  const request = boundedRetryFetchRequest(url, config.maxRetries);
  // FetchRequest invokes getUrlFunc once for every physical HTTP attempt:
  // initial dispatch, ethers retry, redirect, and process retry alike. Owning
  // admission and accounting at this boundary keeps them exact without
  // duplicating ethers' dispatch lifecycle across provider and retry hooks.
  request.getUrlFunc = async (attemptRequest, signal) => {
    const methods = methodsFromRequestBody(attemptRequest.body);
    if (config.admission !== undefined && methods.length > 1) {
      throw new TypeError(
        'Governed RPC transports require single-entry JSON-RPC dispatch',
      );
    }
    await admitAndObserveRpcAttempt(methods, config);
    // Observation only: time the endpoint round trip separately from the local
    // admission wait above so a slow answer is never mistaken for a throttled one.
    const requestClass = activeRpcRequestContext().requestClass;
    const responsePolicy = activeRpcRequestContext().responseStallPolicy
      ?? (methods.length === 1 && methods[0] === 'eth_chainId'
        && config.discoveryStallTimeoutMs !== undefined
        ? { timeoutMs: config.discoveryStallTimeoutMs } : undefined);
    const callerSignal = activeRpcRequestAbortSignal();
    if (callerSignal?.aborted) throwRpcRequestAbortReason(callerSignal);
    const progress = activeRpcRequestContext().attemptProgress;
    noteAttemptProgress(progress, (attempt) => { attempt.inFlight += 1; });
    const sentAt = performance.now();
    let answered = false;
    try {
      const fetchResponse = () => cancellableRpcGetUrl(attemptRequest, signal);
      const response = responsePolicy === undefined
        ? await fetchResponse()
        : await withRpcRequestTimeout(responsePolicy.timeoutMs, 'RPC response', fetchResponse);
      answered = response.statusCode >= 200 && response.statusCode < 300;
      return response;
    } catch (error) {
      if (!callerSignal?.aborted && isRpcRequestTimeout(error) && error instanceof Error) {
        responsePolicy?.onTimeout?.(error);
      }
      throw error;
    } finally {
      noteAttemptProgress(progress, (attempt) => { attempt.inFlight -= 1; });
      recordRpcEndpointLatency(requestClass, performance.now() - sentAt, answered);
    }
  };
  return request;
}

function configuredProviderOptions(
  config: RpcRequestProviderConfig,
  providerOptions: JsonRpcApiProviderOptions | undefined,
): JsonRpcApiProviderOptions | undefined {
  if (config.network == null) return providerOptions;
  return {
    ...providerOptions,
    staticNetwork: config.network as JsonRpcApiProviderOptions['staticNetwork'],
  };
}

/**
 * JSON-RPC provider that dispatches each payload in its ISSUER's request
 * context.
 *
 * `JsonRpcApiProvider.send` only enqueues; the physical `_send` runs from one
 * shared drain timer created by whichever caller enqueued first. Every payload
 * that lands in that window therefore reaches `getUrlFunc` — where admission
 * priority and cancellation are resolved from {@link rpcRequestContext} — under
 * a FOREIGN caller's context. Cancelling that caller (a read deadline, or
 * shared physical work abandoned by its last waiter) then aborts an unrelated
 * caller's live HTTP attempt; the failover classifier reads the resulting
 * `AbortError` as a transport fault and reports `RPC_ENDPOINTS_EXHAUSTED`
 * carrying the foreign cancellation's message.
 *
 * These transports already disable coalescing (`batchMaxCount: 1`). Record one
 * issuer context for each canonical `send` call and restore it only at the
 * `_send` boundary. Ethers continues to own request IDs, startup, queuing,
 * debug/error events, destruction checks, response matching, and RPC errors.
 */
class RequestContextJsonRpcProvider extends JsonRpcProvider {
  readonly #discoveryAbortController = new AbortController();
  readonly #pendingRequestContexts: Array<{
    readonly request: RpcRequestContext;
    readonly usage: RpcUsageIssuerContext;
    readonly observer: RpcActivityObserver | undefined;
  }> = [];

  override destroy(): void {
    try {
      // Mark ethers destroyed before cancellation resumes its discovery loop.
      super.destroy();
    } finally {
      this.#discoveryAbortController.abort();
    }
  }

  override _detectNetwork(): Promise<Network> {
    // Network discovery belongs to the provider lifecycle. It can be triggered
    // synchronously by the first caller's `_start()`, but must not inherit that
    // caller's deadline or consumer label and leave the shared provider
    // retrying forever inside an already-aborted context (or billing a shared
    // `eth_chainId` probe to that caller). Its own signal retires admission,
    // HTTP, and retry backoff when the provider is destroyed.
    return withRpcActivityObserver(undefined, () => rpcRequestContext.run(
      { requestClass: 'foreground', signal: this.#discoveryAbortController.signal },
      () => withRpcUsageIssuerContext({}, () => super._detectNetwork()),
    ));
  }

  override async getNetwork(): Promise<Network> {
    // Check before starting shared discovery; cancellation belongs to this
    // waiter while the provider continues to own the shared physical request.
    const signal = activeRpcRequestAbortSignal();
    if (signal?.aborted) throwRpcRequestAbortReason(signal);
    return waitForActiveRpcRequest(super.getNetwork());
  }

  /**
   * #3591 — the send and nothing else. ethers' version starts `eth_blockNumber` and a network lookup
   * beside `eth_sendRawTransaction`, each its own request here, and any of them failing rejects the
   * call. A throttled read would then pass for a throttled send although the endpoint took the
   * transaction, and the broadcast loop reads a throttled send as proof that it did not.
   *
   * The response is not replaceable, because that needs the block number: every caller here waits by
   * hash and handles replacements itself.
   */
  override async broadcastTransaction(signedTx: string): Promise<TransactionResponse> {
    const hash: unknown = await this._perform({ method: 'broadcastTransaction', signedTransaction: signedTx });
    const tx = Transaction.from(signedTx);
    if (tx.hash !== hash) throw new Error('the hash the endpoint returned did not match the signed transaction');
    return this._wrapTransactionResponse(tx as unknown as TransactionResponseParams, this._network);
  }

  override async send(
    method: string,
    params: Array<unknown> | Record<string, unknown>,
  ): Promise<unknown> {
    const pending = {
      request: activeRpcRequestContext(),
      usage: captureRpcUsageIssuerContext(),
      observer: captureRpcActivityObserver(),
    };
    // JsonRpcProvider.send performs this same lazy start before delegating. Do
    // it first so bootstrap network detection cannot consume a user payload's
    // queued context, then delegate the complete request lifecycle unchanged.
    await this._start();
    this.#pendingRequestContexts.push(pending);
    try {
      const result = await super.send(method, params);
      notifyRpcActivity(pending.observer, pending.request.signal);
      return result;
    } finally {
      // Destruction can reject a queued request before `_send` consumes it.
      const index = this.#pendingRequestContexts.indexOf(pending);
      if (index >= 0) this.#pendingRequestContexts.splice(index, 1);
    }
  }

  override _send(
    payload: JsonRpcPayload | Array<JsonRpcPayload>,
  ): Promise<Array<JsonRpcResult>> {
    const pending = this.#pendingRequestContexts.shift();
    if (!pending) return super._send(payload);
    return withRpcActivityObserver(pending.observer, () => rpcRequestContext.run(
      pending.request,
      () => withRpcUsageIssuerContext(pending.usage, () => super._send(payload)),
    ));
  }
}

/** The canonical provider factory for tracked adapters and untracked probes. */
export function createRpcRequestProvider(
  url: string,
  config: RpcRequestProviderConfig,
): JsonRpcProvider {
  if (config.discoveryStallTimeoutMs !== undefined
    && (!Number.isFinite(config.discoveryStallTimeoutMs) || config.discoveryStallTimeoutMs <= 0)) {
    throw new RangeError('Discovery response deadline must be positive and finite');
  }
  // Context ownership is defined for one caller per physical request. Do not
  // silently switch to a plain batching provider when a caller changes a
  // throughput option: use createBatchedRpcRequestProvider explicitly when
  // shared batch ownership is intentional.
  if ((config.providerOptions?.batchMaxCount ?? 1) > 1) {
    throw new TypeError(
      'Context-aware RPC transports require providerOptions.batchMaxCount <= 1; '
      + 'use createBatchedRpcRequestProvider for explicit batching',
    );
  }
  // Ethers batches by default when the option is omitted. A governor accounts
  // and paces billable JSON-RPC entries, so governed providers must disable
  // coalescing at construction rather than acquiring N permits and releasing
  // one N-entry HTTP burst later.
  const normalizedProviderOptions = { ...config.providerOptions, batchMaxCount: 1 };
  return new RequestContextJsonRpcProvider(
    createRpcProviderRequest(url, config),
    config.network,
    configuredProviderOptions(config, normalizedProviderOptions),
  );
}

/**
 * Build an explicitly shared-batch provider for callers that do not need
 * per-caller cancellation or admission ownership.
 *
 * The context-aware factory above deliberately rejects batching so changing a
 * performance option cannot silently change request ownership semantics.
 */
export function createBatchedRpcRequestProvider(
  url: string,
  config: RpcRequestProviderConfig,
): JsonRpcProvider {
  if (config.admission !== undefined) {
    throw new TypeError(
      'Batched RPC transports cannot use request admission; use createRpcRequestProvider',
    );
  }
  return new JsonRpcProvider(
    createRpcProviderRequest(url, config),
    config.network,
    configuredProviderOptions(config, config.providerOptions),
  );
}
