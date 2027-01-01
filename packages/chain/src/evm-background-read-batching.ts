// SPDX-License-Identifier: Apache-2.0

import { captureRpcActivityObserver, notifyRpcActivity } from './rpc-activity-observer.js';
/**
 * Background contract views, and grouped foreground ones, through Multicall3.
 *
 * Background work (the chain-driven VM catch-up above all) reads the same few
 * views for one Knowledge Asset after another, and each read is one request
 * against the node's background request budget. Here those reads leave in one
 * `aggregate3` call: one request, every inner view evaluated at one block.
 *
 * What is batched is deliberately narrow:
 * - only descriptors with an explicit batchable capability: plain
 *   storage reads that do not depend on the caller's address;
 * - only in the background request class, or inside
 *   `withGroupedContractReads`, so any other foreground read (a publish,
 *   an API request) is issued on its own;
 * - only with the default read policy, since a batch is one request with one
 *   policy;
 * - only where the canonical Multicall3 bytecode is deployed. The address is
 *   the same on every chain that has it, and the code there is checked by hash
 *   before the first batch. A chain without it, or with something else at
 *   that address, keeps the direct reads and is looked at again every ten
 *   minutes.
 *
 * Everything the batch cannot answer with a decoded value is answered by the
 * direct read itself (see `contract-read-batcher.ts`).
 *
 * Each request class has a batch queue of its own: a request is admitted and
 * counted in the class of the reads it carries, and neither class waits behind
 * the other's request or pauses for its failures. Awaited background reads
 * have one more, for the same reason.
 *
 * A background caller whose reads cannot share a batch (they are pinned to a
 * block, or carry their own request policy) sends one aggregate request of its
 * own through {@link BackgroundContractReadBatching.aggregateAtBlock}, behind
 * the same kill switch and bytecode check. A caller that asks every endpoint
 * on its own, in any request class, takes the checked contract from
 * {@link BackgroundContractReadBatching.checkedMulticall3}.
 */

import { type Contract, ethers } from 'ethers';
import type { ContractViewDescriptor } from './evm-contract-view.js';
import type { JsonRpcProvider } from 'ethers';

import {
  ContractReadBatcher,
  type BatchedContractCall,
  type BatchedContractCallResult,
  type ContractReadBatchObservation,
} from './contract-read-batcher.js';
import {
  createRpcReadDescriptor,
  type ReadOpts,
  type RpcReadDescriptor,
} from './rpc-failover-client.js';
import { PAST_REFUSING_ENDPOINTS } from './evm-context-graph-name-hash-batch.js';
import { isRpcRequestGovernorQueueFullError } from './rpc-request-governor.js';
import {
  activeRpcRequestContext,
  bindActiveRpcRequestScope,
  waitForActiveRpcRequest,
  withDetachedRpcRequestContext,
  type RpcRequestClass,
  type RpcRequestContext,
} from './rpc-request-transport.js';

import { MULTICALL3_ADDRESS, MULTICALL3_RUNTIME_CODE_HASH, createMulticall3, staticAggregate3, decodeContractResult } from './evm-multicall-wire.js';
export { MULTICALL3_ADDRESS, MULTICALL3_RUNTIME_CODE_HASH } from './evm-multicall-wire.js';

/** The physical request's label and usage consumer. */
export const MULTICALL3_AGGREGATE_READ = 'multicall3.aggregate3';
const MULTICALL3_CODE_READ = 'multicall3.getCode';

/** How long a bytecode check that could not be read waits before the next one. */
const MULTICALL3_CHECK_RETRY_MS = 60_000;
/**
 * How long an answer of "not there" stands. One endpoint that answered for a
 * state it does not hold must not switch batching off for the process's
 * lifetime, and a chain without the contract pays one read per interval.
 */
const MULTICALL3_ABSENT_RECHECK_MS = 10 * 60_000;

export interface RpcReadBatchingWindow {
  /** Aggregate requests that answered. */
  readonly batches: number;
  /** Aggregate requests that failed; their reads went out directly. */
  readonly failedBatches: number;
  /** Aggregate requests the node's own request admission refused. */
  readonly refusedBatches: number;
  /** Inner calls carried by the requests that answered. */
  readonly calls: number;
  /** Reads handed to their direct path after a request. */
  readonly directReads: number;
  /** Reads sent in a request, by read label. */
  readonly readsByLabel: Readonly<Record<string, number>>;
}

interface MutableReadBatchingWindow {
  batches: number;
  failedBatches: number;
  refusedBatches: number;
  calls: number;
  directReads: number;
  readsByLabel: Map<string, number>;
}

function emptyReadBatchingWindow(): MutableReadBatchingWindow {
  return {
    batches: 0, failedBatches: 0, refusedBatches: 0, calls: 0, directReads: 0,
    readsByLabel: new Map(),
  };
}

// One process-wide window, like the request governor's: a daemon can own
// several adapters and reports them as one node.
let processWindow = emptyReadBatchingWindow();

function recordReadBatch(observation: ContractReadBatchObservation): void {
  if (observation.outcome === 'served') {
    processWindow.batches += 1;
    processWindow.calls += observation.calls;
  } else if (observation.outcome === 'failed') {
    processWindow.failedBatches += 1;
  } else {
    processWindow.refusedBatches += 1;
  }
  processWindow.directReads += observation.directReads;
  for (const [label, count] of observation.readsByLabel) {
    processWindow.readsByLabel.set(label, (processWindow.readsByLabel.get(label) ?? 0) + count);
  }
}

/** Read batching since the previous drain, for the daemon's usage log. */
export function drainRpcReadBatchingWindow(): RpcReadBatchingWindow {
  const drained = processWindow;
  processWindow = emptyReadBatchingWindow();
  return Object.freeze({
    batches: drained.batches,
    failedBatches: drained.failedBatches,
    refusedBatches: drained.refusedBatches,
    calls: drained.calls,
    directReads: drained.directReads,
    readsByLabel: Object.freeze(Object.fromEntries(drained.readsByLabel)),
  });
}

/** True for the canonical Multicall3 runtime bytecode and nothing else. */
export function isCanonicalMulticall3Code(code: unknown): boolean {
  if (typeof code !== 'string' || !ethers.isHexString(code) || code.length <= 2) return false;
  return ethers.keccak256(code) === MULTICALL3_RUNTIME_CODE_HASH;
}

// Every new ReadOpts key requires a batching decision.
const batchingPolicy = {
  signal: 'batch', snapshotIdentity: 'direct', policy: 'direct', isRetryable: 'direct',
  rpcUsageConsumer: 'direct', skipPreferred: 'direct', isEmptyResult: 'direct',
  endpointSetRetry: 'direct', deadlineMs: 'direct',
} satisfies Record<keyof ReadOpts, 'batch' | 'direct'>;

/** The read options a batch can honour: cancellation only. */
const directOnlyKeys = (Object.keys(batchingPolicy) as (keyof ReadOpts)[])
  .filter(key => batchingPolicy[key] === 'direct');

function hasUnknownReadPolicy(opts: ReadOpts): boolean {
  for (let current: object | null = opts; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
    if (Reflect.ownKeys(current).some(key => !Object.hasOwn(batchingPolicy, key) && Reflect.get(opts, key) !== undefined)) return true;
  }
  return false;
}

function hasDefaultReadPolicy(opts: ReadOpts | undefined): boolean {
  return opts === undefined || (directOnlyKeys.every(key => opts[key] === undefined) && !hasUnknownReadPolicy(opts));
}

export interface BackgroundContractReadBatchingDeps {
  /** The adapter's failover contract read. */
  readonly readContract: <T>(
    descriptor: RpcReadDescriptor,
    contract: Contract,
    fn: (contract: Contract) => Promise<T>,
    opts?: ReadOpts,
  ) => Promise<T>;
  /** The adapter's failover provider read. */
  readonly readProvider: <T>(
    label: string,
    fn: (provider: JsonRpcProvider) => Promise<T>,
    opts?: ReadOpts,
  ) => Promise<T>;
  /** Kill switch, read on every call. */
  readonly isEnabled: () => boolean;
  readonly now?: () => number;
}

export interface BackgroundContractRead<T> {
  readonly view: ContractViewDescriptor;
  readonly args: readonly unknown[];
  readonly opts?: ReadOpts;
  /** The read as the adapter issues it without batching. */
  readonly direct: () => Promise<T>;
}

/**
 * Capped on every node: see the aggregate request. The wait for the node's own
 * request admission counts against the cap. A foreground read on a node with
 * one endpoint has none of its own, so its group gets one that outlasts a full
 * queue of the default request budget: otherwise a busy node would let no group
 * through.
 */
const MULTICALL3_AGGREGATE_READ_OPTS: Readonly<Record<RpcRequestClass, ReadOpts>> = Object.freeze({
  foreground: Object.freeze({ policy: 'sharedPointRead' }),
  background: Object.freeze({ policy: 'watchdogPointRead' }),
});

/**
 * The bytecode check waits for the background request budget like any other
 * background request: behind what is queued ahead of it, and at start behind
 * a budget that stays closed for a while. The point-read cap would end the
 * check there, unsent, and a caller waiting for the answer would be turned
 * away. This cap outlasts an ordinary wait, and holds on every node, so that
 * caller is not held by one stuck connection either.
 *
 * An endpoint that refuses the read says nothing about the contract: the next is asked.
 */
const MULTICALL3_CODE_READ_OPTS: ReadOpts = Object.freeze({ ...PAST_REFUSING_ENDPOINTS, policy: 'watchdogWideLogScan' });

/**
 * Reads that may share a request. Awaited background reads travel apart from
 * the others: a shared request waits for the budget of its lane, and one that
 * waits for the background share would hold back a read that need not.
 */
type ReadLane = RpcRequestClass | 'awaited';

const laneOf = ({ requestClass, admissionPriority }: Pick<RpcRequestContext, 'requestClass' | 'admissionPriority'>): ReadLane =>
  requestClass === 'background' && admissionPriority === 'awaited' ? 'awaited' : requestClass;

/** Run a request that a lane's callers share, under the lane's own policy. */
const inLane = <T>(lane: ReadLane, fn: () => T): T => lane === 'awaited'
  ? withDetachedRpcRequestContext('background', fn, 'awaited')
  : withDetachedRpcRequestContext(lane, fn);

/**
 * Issues a caller-owned aggregate request: `request` run against the
 * Multicall3 contract under the caller's own read policy and attribution.
 */
export type AggregateRequestSender = (
  multicall3: Contract,
  request: (multicall3: Contract) => Promise<readonly BatchedContractCallResult[]>,
) => Promise<readonly BatchedContractCallResult[]>;

export class BackgroundContractReadBatching {
  readonly #deps: BackgroundContractReadBatchingDeps;
  readonly #now: () => number;
  readonly #multicall3 = createMulticall3();
  readonly #descriptor = createRpcReadDescriptor(MULTICALL3_AGGREGATE_READ);
  readonly #batchers: Readonly<Record<ReadLane, ContractReadBatcher>>;
  #multicall3IsPresent = false;
  #checkNotBefore = 0;
  /**
   * The bytecode check of each lane, while it is out. A foreground or awaited
   * caller does not wait for a background check, which the closed background
   * budget can hold for half a minute after start.
   */
  readonly #multicall3Checks: Partial<Record<ReadLane, Promise<void>>> = {};

  constructor(deps: BackgroundContractReadBatchingDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    const batcherFor = (lane: ReadLane) => new ContractReadBatcher({
      aggregate: (calls) => this.#aggregate(lane, calls),
      isLocalRefusal: isRpcRequestGovernorQueueFullError,
      now: this.#now,
      observe: recordReadBatch,
    });
    this.#batchers = {
      foreground: batcherFor('foreground'), background: batcherFor('background'), awaited: batcherFor('awaited'),
    };
  }

  /**
   * Issue the read in a batch, or return `undefined` when it has to go out on
   * its own: the caller then runs `direct` itself, exactly as before.
   */
  tryRead<T>(read: BackgroundContractRead<T>): Promise<T> | undefined {
    const { view } = read;
    if (!view.batchable) return undefined;
    const request = activeRpcRequestContext();
    const { requestClass } = request;
    if (requestClass !== 'background' && request.groupsContractReads === undefined) return undefined;
    if (!hasDefaultReadPolicy(read.opts) || !this.#deps.isEnabled()) return undefined;
    const lane = laneOf(request);
    const batcher = this.#batchers[lane];
    if (!this.#multicall3Present(lane) || !batcher.accepting) return undefined;
    const { target } = view.contract;
    if (typeof target !== 'string') return undefined;
    let fragment: ethers.FunctionFragment | null;
    let callData: string;
    try {
      fragment = view.contract.interface.getFunction(view.method);
      if (fragment === null) return undefined;
      callData = view.contract.interface.encodeFunctionData(fragment, read.args);
    } catch {
      // The direct read reports a bad method or argument as it always has.
      return undefined;
    }
    const observer = captureRpcActivityObserver();
    const contractInterface = view.contract.interface;
    const method = fragment;
    return batcher.read<T>({
      label: view.label,
      target,
      callData,
      decode: (returnData) => {
        // A contract method call unwraps a single output; so does this.
        return decodeContractResult(contractInterface, method, returnData) as T;
      },
      // A fallback runs under its caller's own request policy and attribution.
      direct: bindActiveRpcRequestScope(read.direct),
      signals: [request.signal, read.opts?.signal],
      onBatched: () => {
        notifyRpcActivity(observer, request.signal);
      },
    });
  }

  /**
   * One aggregate request that a single background caller sends for itself: its
   * calls evaluated together at `blockTag`, or at the latest block without one.
   * `send` issues it, so it runs under that caller's own read policy,
   * cancellation and usage attribution, and unlike a shared batch it carries
   * nobody else's reads.
   *
   * Resolves `undefined` when the caller has to issue its reads one by one:
   * outside the background request class, with batching switched off, or
   * where the canonical Multicall3 is not deployed. A bytecode check that has
   * not answered yet is waited for, so the first caller after start is not
   * turned away. `buildCalls` runs only when the request is going to be sent.
   * A request that fails rejects with the request's own error.
   */
  async aggregateAtBlock(
    buildCalls: () => readonly BatchedContractCall[],
    blockTag: number | undefined,
    send: AggregateRequestSender,
  ): Promise<readonly BatchedContractCallResult[] | undefined> {
    const request = activeRpcRequestContext();
    if (request.requestClass !== 'background' || !this.#deps.isEnabled()) {
      return undefined;
    }
    if (!(await this.#multicall3Checked(laneOf(request)))) return undefined;
    const calls = buildCalls();
    const results = await send(
      this.#multicall3,
      (multicall3) => staticAggregate3(multicall3, calls, blockTag),
    );
    if (results.length !== calls.length) {
      throw new Error(`Aggregate call answered ${results.length} of ${calls.length} calls`);
    }
    return results;
  }

  /**
   * The canonical Multicall3 for a caller of any request class that binds it
   * to each endpoint itself. `undefined` with batching switched off, or where
   * the contract is not deployed. Like {@link aggregateAtBlock} it waits for
   * a bytecode check that has not answered yet.
   */
  async checkedMulticall3(): Promise<Contract | undefined> {
    if (!this.#deps.isEnabled()) return undefined;
    const request = activeRpcRequestContext();
    // A read with a security deadline is not held by the start-up delay either.
    const lane = request.admissionPriority === 'authority' ? 'foreground' : laneOf(request);
    return await this.#multicall3Checked(lane) ? this.#multicall3 : undefined;
  }

  /**
   * The canonical Multicall3 when it is known to be there, without waiting. A
   * caller that gets `undefined` reads directly this time; a check that is due
   * starts, for the next one.
   */
  knownMulticall3(): Contract | undefined {
    if (!this.#deps.isEnabled()) return undefined;
    return this.#multicall3Present(laneOf(activeRpcRequestContext())) ? this.#multicall3 : undefined;
  }

  #multicall3Present(lane: ReadLane): boolean {
    if (this.#multicall3IsPresent) return true;
    this.#startMulticall3Check(lane);
    return false;
  }

  /** Present, once a check that is due or already out has answered. */
  async #multicall3Checked(lane: ReadLane): Promise<boolean> {
    const check = this.#multicall3IsPresent ? undefined : this.#startMulticall3Check(lane);
    // The check is shared: this caller may stop waiting, but not cancel it.
    if (check !== undefined) await waitForActiveRpcRequest(check);
    return this.#multicall3IsPresent;
  }

  /** Start the bytecode check when one is due. Returns the check that is out, if any. */
  #startMulticall3Check(lane: ReadLane): Promise<void> | undefined {
    const checks = this.#multicall3Checks;
    if (checks[lane] === undefined && this.#now() >= this.#checkNotBefore) {
      const check = this.#checkMulticall3(lane);
      checks[lane] = check;
      void check.then(() => { checks[lane] = undefined; });
    }
    return checks[lane];
  }

  async #checkMulticall3(lane: ReadLane): Promise<void> {
    let retryAfterMs = MULTICALL3_CHECK_RETRY_MS;
    try {
      // Adapter-owned: the check outlives, and is not cancelled by, the read that started it.
      const code = await inLane(lane, () => this.#deps.readProvider(
        MULTICALL3_CODE_READ,
        (provider) => provider.getCode(MULTICALL3_ADDRESS),
        MULTICALL3_CODE_READ_OPTS,
      ));
      if (isCanonicalMulticall3Code(code)) {
        this.#multicall3IsPresent = true;
        return;
      }
      retryAfterMs = MULTICALL3_ABSENT_RECHECK_MS;
    } catch (error) {
      // Unreadable: nothing is known about the chain yet. A check the node's
      // own request admission refused was never sent, so no endpoint needs
      // sparing: the next read may ask again at once.
      if (isRpcRequestGovernorQueueFullError(error)) retryAfterMs = 0;
    }
    this.#checkNotBefore = this.#now() + retryAfterMs;
  }

  async #aggregate(
    lane: ReadLane,
    calls: readonly BatchedContractCall[],
  ): Promise<readonly BatchedContractCallResult[]> {
    // The request belongs to the adapter. No caller's cancellation, priority
    // or attribution may follow it: its callers wait on their own signals.
    // So nothing but its own policy bounds how long it stays out, and it has
    // somewhere to fall back to (the reads themselves) even on a node with one
    // endpoint, where a plain point read is left uncapped.
    return inLane(lane, () => this.#deps.readContract(
      this.#descriptor,
      this.#multicall3,
      (multicall3) => staticAggregate3(multicall3, calls),
      MULTICALL3_AGGREGATE_READ_OPTS[lane === 'foreground' ? 'foreground' : 'background'],
    ));
  }
}
