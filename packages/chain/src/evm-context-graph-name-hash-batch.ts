// SPDX-License-Identifier: Apache-2.0
import { EvmLogRangeUnavailableError } from './evm-log-range.js';

/**
 * Current Context Graph names, many ids per request.
 *
 * The name lookup asks every endpoint on its own and compares the answers id
 * by id. One request per id and endpoint is more than the free endpoints
 * accept once a chain has some dozens of graphs, so the ids travel together
 * in one Multicall3 `aggregate3` request per endpoint. Only the transport is
 * shared: which endpoints may speak about an id, and how many of them have to
 * agree on it, is the same rule for both kinds of read and lives here.
 *
 * Every shared request also reads the registry counter, so the counter and the
 * names come from the same block of the same endpoint. That tells a graph
 * without a name from an id the registry has not given out: both read as zero.
 */

import type { Contract, Interface } from 'ethers';

import { ChainRpcTransportError, createRpcTimeoutError } from './chain-rpc-transport-error.js';
import { contextGraphNameHashOvertakenError } from './context-graph-name-hash-resolver.js';
import { CONTEXT_GRAPH_NAME_HASH_LATE_COUNTER_WAIT_MS } from './evm-adapter-constants.js';
import { errorMessage, errorStatus } from './evm-adapter-errors.js';
import { classifyRpcRetryDisposition, isRpcEndpointFailoverEligible } from './evm-adapter-rpc.js';
import { decodeContractResult, staticAggregate3 } from './evm-multicall-wire.js';
import { isContractViewRetryable } from './rpc-failover-client.js';
import { hostOnlyRpcText, noteTooFewRpcAnswers } from './rpc-failover-log.js';
import { activeRpcRequestAbortSignal, withRpcRequestContext, withRpcRequestTimeout } from './rpc-request-transport.js';

/** Ids one request carries: about 230 KB out and 160 KB back as JSON. */
export const CONTEXT_GRAPH_NAME_HASH_IDS_PER_REQUEST = 500;

/**
 * How much longer a lookup that can also read its names one by one waits for
 * the check that Multicall3 is there, once it knows the registry counter.
 */
export const CONTEXT_GRAPH_NAME_HASH_MULTICALL3_WAIT_MS = 1_000;

/** The answer of `check`, or `undefined` after that wait. The check goes on for the next lookup. */
export async function answeredSoon<T>(check: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, CONTEXT_GRAPH_NAME_HASH_MULTICALL3_WAIT_MS, undefined);
  });
  try {
    return await Promise.race([check, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One read per endpoint. Once more than half have answered, the others get a few
 * seconds more. After that they count as endpoints without an answer, and their
 * requests are cancelled. Fewer answers than that are waited for in full.
 */
export async function settledSoonAfterMajority<T>(
  endpoints: number,
  read: (index: number) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
  const late = new AbortController();
  let answered = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.allSettled(Array.from({ length: endpoints }, async (_, index) => {
      const value = await withRpcRequestContext({ signal: late.signal }, () => read(index));
      answered += 1;
      if (answered > endpoints / 2 && answered < endpoints) {
        timer ??= setTimeout(() => late.abort(createRpcTimeoutError(
          `no answer ${CONTEXT_GRAPH_NAME_HASH_LATE_COUNTER_WAIT_MS}ms after more than half of the endpoints had answered`,
        )), CONTEXT_GRAPH_NAME_HASH_LATE_COUNTER_WAIT_MS);
      }
      return value;
    }));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Too few endpoints answered: a missing answer, not a contradiction, and worth
 * a retry. `rpcUrls` are the endpoints that gave no answer. They are for the
 * log, as hosts, and never part of the message, which the API shows.
 */
export class ContextGraphNameHashQuorumError extends ChainRpcTransportError {
  constructor(message: string, options?: { cause?: unknown; rpcUrls?: readonly string[] }) {
    super('RPC_ENDPOINT_MAJORITY_UNAVAILABLE', message, options);
    this.name = 'ContextGraphNameHashQuorumError';
  }
}

/** The one rule for the names and for the registry counter: more than half of `asked` have to answer. */
function requireMajority(
  what: string,
  answered: number,
  asked: number,
  options: { cause?: unknown; rpcUrls?: readonly string[] },
): void {
  const required = Math.floor(asked / 2) + 1;
  if (answered >= required) return;
  throw new ContextGraphNameHashQuorumError(
    `resolveContextGraphIdByNameHash: ${what}; ${answered} of ${asked} backends responded, need ${required}. ` +
    'Try again, or take the RPC endpoint that is down out of chain.rpcUrls.',
    options,
  );
}

/**
 * Require the registry counter from more than half of the configured endpoints;
 * the highest one counts. When the others are all a block behind, the answer is
 * as old as that block.
 *
 * With `newestId`, more than half of the endpoints that may know that graph have
 * to know it: one with a lower counter has said nothing about it. This is for
 * lookups in which the names do not show it: the log scan, where one endpoint
 * gives all of them, and a registry that seems shorter than it was before.
 */
export function requireRegistryCounterMajority(
  { providerHighWaters, unavailableProviderCount, unavailableRpcUrls, cause }: {
    readonly providerHighWaters: ReadonlyMap<unknown, bigint>;
    readonly unavailableProviderCount: number;
    readonly unavailableRpcUrls?: readonly string[];
    readonly cause?: unknown;
  },
  lane: 'current-slot resolution' | 'historical scan',
  newestId = 0n,
): void {
  if (unavailableProviderCount === 0) return;
  const answered = [...providerHighWaters.values()].filter((counter) => counter >= newestId).length;
  requireMajority(
    `incomplete registry high-water coverage during ${lane}`,
    answered,
    answered + unavailableProviderCount,
    { cause, rpcUrls: unavailableRpcUrls },
  );
}

/** JSON-RPC: method not found, method not supported, limit exceeded. */
const REFUSED_BY_RPC_CODES: readonly unknown[] = [-32601, -32004, -32005];

/**
 * Whether an endpoint has said nothing about the registry: it is down, or it
 * refuses us (no valid key, used-up quota, a web page or another body that is no
 * answer to the request, a method it does not serve). ethers reports a refused
 * `eth_call` like a revert, so the reason is taken from the answer itself. A
 * revert or a result that cannot be decoded is an answer.
 */
export function gaveNoAnswer(error: unknown): boolean {
  if (isContractViewRetryable(error)) return true;
  if ([401, 402, 403, 404].includes(errorStatus(error) ?? 0)) return true;
  const { code, operation, shortMessage, error: direct, info } = (error ?? {}) as {
    code?: unknown; operation?: unknown; shortMessage?: unknown;
    error?: { code?: unknown }; info?: { error?: { code?: unknown } };
  };
  return (code === 'UNSUPPORTED_OPERATION' && operation === 'bodyJson')
    || (code === 'BAD_DATA' && shortMessage === 'missing response for request')
    || REFUSED_BY_RPC_CODES.includes((info?.error ?? direct)?.code);
}

/** For the lookup's reads that take the first endpoint with an answer (blocks, Multicall3): go on past one that refuses. */
export const PAST_REFUSING_ENDPOINTS = Object.freeze({
  isRetryable: (error: unknown): boolean => isRpcEndpointFailoverEligible(error) || gaveNoAnswer(error),
});

/** One line in the log for a lookup that ended because too few endpoints answered. */
export function logTooFewAnswers(error: unknown): never {
  if (error instanceof ContextGraphNameHashQuorumError) {
    noteTooFewRpcAnswers(error.message, error.rpcUrls ?? []);
  }
  throw error;
}

/**
 * Require a strict majority of the endpoints at or above the slot to respond,
 * while every response agrees (including null). A transiently unavailable
 * backend is not conflicting chain evidence; a deterministic failure is.
 * `unavailableProviderCount` are the endpoints that may cover the slot but
 * gave no answer that could be read here, `silentRpcUrls` all without an answer.
 */
export function agreedContextGraphNameHash(
  contextGraphId: bigint,
  reads: readonly PromiseSettledResult<string | null>[],
  unavailableProviderCount: number,
  silentRpcUrls: readonly string[] = [],
): string | null {
  const observed = new Set(reads.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : []));
  const failures = reads.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  const nonRetryableFailures = failures.filter(
    (failure) => !gaveNoAnswer(failure.reason),
  );
  if (nonRetryableFailures.length > 0) {
    throw new Error(
      `resolveContextGraphIdByNameHash: ${nonRetryableFailures.length} of ` +
      `${reads.length} covering RPC backends returned a non-retryable ` +
      `failure for current slot ${contextGraphId.toString()}`,
      { cause: nonRetryableFailures[0]!.reason },
    );
  }
  // Two different answers are a contradiction, also where too few endpoints answered.
  if (observed.size > 1) {
    throw new Error(
      `resolveContextGraphIdByNameHash: RPC backends disagree on current slot ` +
      contextGraphId.toString(),
    );
  }
  requireMajority(
    `insufficient covering RPC quorum for current slot ${contextGraphId.toString()}`,
    reads.length - failures.length,
    reads.length + unavailableProviderCount,
    { cause: failures[0]?.reason, rpcUrls: silentRpcUrls },
  );
  return observed.values().next().value ?? null;
}

export interface ContextGraphNameHashBatchReads {
  readonly storageAddress: string;
  readonly storageInterface: Interface;
  /** The registry counter the lookup started from. */
  readonly latestId: bigint;
  readonly endpoints: readonly {
    /** The registry counter this endpoint reported before. It is asked for no id above it. */
    readonly highWater: bigint;
    /** Multicall3, bound to this endpoint alone. */
    readonly multicall3: Contract;
    readonly rpcUrl?: string;
  }[];
  /** Endpoints that did not report their registry counter. */
  readonly unavailableProviderCount: number;
  readonly unavailableRpcUrls?: readonly string[];
  readonly timeoutMs: number;
}

/**
 * Read the names of all `ids` in shared requests, in order. Throws the quorum
 * error when too few endpoints answered one of them. Every graph was there when
 * it was read: `null` means that it has no name.
 */
export async function readContextGraphNameHashesTogether(
  reads: ContextGraphNameHashBatchReads,
  ids: readonly bigint[],
): Promise<readonly (string | null)[]> {
  const names: (string | null)[] = [];
  while (names.length < ids.length) {
    activeRpcRequestAbortSignal()?.throwIfAborted();
    names.push(...await readContextGraphNameHashBatch(
      reads, ids.slice(names.length, names.length + CONTEXT_GRAPH_NAME_HASH_IDS_PER_REQUEST),
    ));
  }
  return names;
}

/** A graph was registered while the lookup ran, maybe under the same name. */
export function contextGraphRegistryAdvancedError(from: bigint, to: bigint): Error {
  return contextGraphNameHashOvertakenError(
    `resolveContextGraphIdByNameHash: Context Graph registry advanced from ` +
    `${from.toString()} to ${to.toString()} during current-slot resolution`,
  );
}

/** With fewer graphs than the caller knows of, the endpoints are behind, and a name can be missing. */
export function requireRegistryReaches(latestId: bigint, newestId: bigint): void {
  if (latestId >= newestId) return;
  throw contextGraphNameHashOvertakenError(
    `resolveContextGraphIdsByNameHashes: the registry has ${newestId} Context Graphs, but the RPC endpoints know only ${latestId}`,
  );
}

/**
 * The registry gives its numbers without a gap, with one creation event each. An
 * endpoint can leave events out without an error, for example while a server
 * behind it lags. A name could then seem free, or to have only retired
 * registrations, and registering it again costs the deposit.
 */
export function requireAllCreationEvents(found: number, highWater: bigint, newestId = 0n): void {
  requireRegistryReaches(highWater, newestId);
  if (BigInt(found) === highWater) return;
  throw new Error(
    `resolveContextGraphIdsByNameHashes: the registry has ${highWater} Context Graphs, but the creation events of only ${found} came back`,
  );
}

export function warnNamesNotReadTogether(error: Error, next: string): void {
  const cause = error.cause === undefined ? '' : ` (${errorMessage(error.cause)})`;
  console.warn(
    `[chain] Context Graph names could not be read in one request, ${next}: `
      + hostOnlyRpcText(error.message + cause),
  );
}

/**
 * One request per endpoint. An endpoint whose request fails has said nothing
 * about any id and counts as unavailable, whatever it failed with: some
 * endpoints refuse a large call with the same error code as a revert. A view
 * that fails inside an answered request does speak about its id, and is
 * judged like a failed single read; a failed counter does so for every id.
 *
 * An endpoint speaks only about ids up to the counter in its own answer. It
 * has said nothing about an id above that, so one that is a block behind does
 * not contradict the others. When they are too few without it, the registry
 * may have gone back. That ends the lookup: single reads and the log scan
 * cannot tell such an id from a graph without a name.
 */
async function readContextGraphNameHashBatch(
  {
    storageAddress, storageInterface, latestId, endpoints, unavailableProviderCount, unavailableRpcUrls = [], timeoutMs,
  }: ContextGraphNameHashBatchReads,
  contextGraphIds: readonly bigint[],
): Promise<readonly (string | null)[]> {
  const call = (view: string, args: readonly bigint[]) =>
    ({ target: storageAddress, callData: storageInterface.encodeFunctionData(view, args) });
  const answers = await Promise.allSettled(endpoints.map(async ({ highWater, multicall3 }) => {
    const ids = contextGraphIds.filter((id) => id <= highWater);
    if (ids.length === 0) return undefined;
    const [counter, ...names] = await withRpcRequestTimeout(
      timeoutMs,
      'resolveContextGraphIdByNameHash current-slot names',
      () => staticAggregate3(multicall3, [
        call('getLatestContextGraphId', []), ...ids.map((id) => call('getNameHash', [id])),
      ]),
    );
    return {
      counter: decodeView(storageInterface, 'getLatestContextGraphId', counter!, (value) => BigInt(value as bigint)),
      names: new Map(ids.map((id, index) => [id, decodeView(
        storageInterface, 'getNameHash', names[index]!, (value) => normalizeContextGraphNameHash(value as string),
      )] as const)),
    };
  }));
  activeRpcRequestAbortSignal()?.throwIfAborted();

  const failures = answers.flatMap((answer) => answer.status === 'rejected' ? [answer.reason as unknown] : []);
  // Refused by this node's own request limit: asking again id by id would only add to it.
  const refused = failures.find((reason) => classifyRpcRetryDisposition(reason) === 'retry-later');
  if (refused !== undefined) throw refused;

  const silentRpcUrls = [...unavailableRpcUrls, ...endpoints.flatMap(({ rpcUrl }, index) =>
    rpcUrl !== undefined && answers[index]!.status === 'rejected' ? [rpcUrl] : [])];
  // A missing answer lets the caller read the names another way. A contradiction
  // at any id does not, so every id is looked at before the first is reported.
  let missing: ContextGraphNameHashQuorumError | undefined;
  let wentBack: Error | undefined;
  const names = contextGraphIds.map((id) => {
    const reads: PromiseSettledResult<string | null>[] = [];
    let unavailable = unavailableProviderCount;
    let behind = false;
    answers.forEach((answer, index) => {
      if (endpoints[index]!.highWater < id) return;
      if (answer.status === 'rejected') {
        unavailable += 1;
        return;
      }
      const { counter, names: own } = answer.value!;
      if (counter.status === 'rejected') {
        reads.push(counter);
      } else if (counter.value > latestId) {
        throw contextGraphRegistryAdvancedError(latestId, counter.value);
      } else if (counter.value < id) {
        unavailable += 1;
        behind = true;
      } else {
        reads.push(own.get(id)!);
      }
    });
    try {
      return agreedContextGraphNameHash(id, reads, unavailable, silentRpcUrls);
    } catch (error) {
      if (!(error instanceof ContextGraphNameHashQuorumError)) throw error;
      if (behind) {
        wentBack ??= contextGraphNameHashOvertakenError(
          `resolveContextGraphIdByNameHash: the registry went back below current slot ${id.toString()}, `
          + 'or an RPC backend is behind, and too few of the others answered',
          { cause: error },
        );
      }
      missing ??= failures.length > 0
        ? new ContextGraphNameHashQuorumError(error.message, { cause: failures[0], rpcUrls: silentRpcUrls }) : error;
      return null;
    }
  });
  if (wentBack !== undefined) throw wentBack;
  if (missing !== undefined) throw missing;
  return names;
}

function decodeView<T>(
  storageInterface: Interface,
  view: string,
  result: { readonly success: boolean; readonly returnData: string },
  parse: (value: unknown) => T,
): PromiseSettledResult<T> {
  try {
    if (!result.success) {
      throw Object.assign(new Error(`${view} reverted`), { code: 'CALL_EXCEPTION' as const, data: result.returnData });
    }
    return { status: 'fulfilled', value: parse(decodeContractResult(storageInterface, view, result.returnData)) };
  } catch (reason) {
    return { status: 'rejected', reason };
  }
}

/** The zero word means the graph was created without a name commitment. */
export function normalizeContextGraphNameHash(raw: string): string | null {
  return !raw || /^0x0{64}$/.test(raw) ? null : raw.toLowerCase();
}

/** queryEventLogsPage wraps the last endpoint's failure after failover.
 * Only a history refusal justifies switching to the bounded live registry.
 * An invalid answer, lost quorum or locally throttled read still fails.
 */
export function historyUnavailable(error: unknown): boolean {
  const failure = error instanceof EvmLogRangeUnavailableError ? error
    : error instanceof Error ? error.cause : undefined;
  return failure instanceof EvmLogRangeUnavailableError && failure.limit.kind === 'depth';
}
