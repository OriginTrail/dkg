// SPDX-License-Identifier: Apache-2.0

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

import { errorMessage } from './evm-adapter-errors.js';
import { classifyRpcRetryDisposition } from './evm-adapter-rpc.js';
import { decodeContractResult, staticAggregate3 } from './evm-multicall-wire.js';
import { isContractViewRetryable } from './rpc-failover-client.js';
import { hostOnlyRpcText } from './rpc-failover-log.js';
import { activeRpcRequestAbortSignal, withRpcRequestTimeout } from './rpc-request-transport.js';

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

/** Too few endpoints answered for an id: a missing answer, not a contradiction. */
export class ContextGraphNameHashQuorumError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ContextGraphNameHashQuorumError';
  }
}

/**
 * Require a strict majority of the endpoints at or above the slot to respond,
 * while every response agrees (including null). A transiently unavailable
 * backend is not conflicting chain evidence; a deterministic failure is.
 * `unavailableProviderCount` are the endpoints that may cover the slot but
 * gave no answer that could be read here.
 */
export function agreedContextGraphNameHash(
  contextGraphId: bigint,
  reads: readonly PromiseSettledResult<string | null>[],
  unavailableProviderCount: number,
): string | null {
  const observed = new Set(reads.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : []));
  const failures = reads.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  const nonRetryableFailures = failures.filter(
    (failure) => !isContractViewRetryable(failure.reason),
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
  const fulfilledCount = reads.length - failures.length;
  const coveringProviderCount = reads.length + unavailableProviderCount;
  const requiredQuorum = Math.floor(coveringProviderCount / 2) + 1;
  if (fulfilledCount < requiredQuorum) {
    throw new ContextGraphNameHashQuorumError(
      `resolveContextGraphIdByNameHash: insufficient covering RPC quorum for ` +
      `current slot ${contextGraphId.toString()}; ${fulfilledCount} of ` +
      `${coveringProviderCount} backends responded, need ${requiredQuorum}`,
      { cause: failures[0]?.reason },
    );
  }
  return observed.values().next().value ?? null;
}

export interface ContextGraphNameHashBatchReads {
  readonly storageAddress: string;
  readonly storageInterface: Interface;
  readonly endpoints: readonly {
    /** The registry counter this endpoint reported before. It is asked for no id above it. */
    readonly highWater: bigint;
    /** Multicall3, bound to this endpoint alone. */
    readonly multicall3: Contract;
  }[];
  /** Endpoints that did not report their registry counter. */
  readonly unavailableProviderCount: number;
  readonly timeoutMs: number;
  /** The most ids that may be read one by one instead. */
  readonly maxSingleReads: number;
}

/**
 * Read the names of `ids` in shared requests, in order, as far as that works,
 * and return how many were read. The caller reads the rest one by one. Throws
 * the quorum error when more ids are left than may be read that way. Every id
 * passed to `onName` is a graph that was there when it was read: `null` means
 * that it has no name.
 */
export async function readContextGraphNameHashesTogether(
  reads: ContextGraphNameHashBatchReads,
  ids: readonly bigint[],
  onName: (contextGraphId: bigint, nameHash: string | null) => void,
): Promise<number> {
  let done = 0;
  while (done < ids.length) {
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const run = ids.slice(done, done + CONTEXT_GRAPH_NAME_HASH_IDS_PER_REQUEST);
    let names: readonly (string | null)[];
    try {
      names = await readContextGraphNameHashBatch(reads, run);
    } catch (error) {
      if (!(error instanceof ContextGraphNameHashQuorumError)
        || ids.length - done > reads.maxSingleReads) throw error;
      warnNamesNotReadTogether(error, 'reading them one by one');
      return done;
    }
    run.forEach((id, index) => onName(id, names[index]!));
    done += run.length;
  }
  return done;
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
  { storageAddress, storageInterface, endpoints, unavailableProviderCount, timeoutMs }: ContextGraphNameHashBatchReads,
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
      } else if (counter.value < id) {
        unavailable += 1;
        behind = true;
      } else {
        reads.push(own.get(id)!);
      }
    });
    try {
      return agreedContextGraphNameHash(id, reads, unavailable);
    } catch (error) {
      if (!(error instanceof ContextGraphNameHashQuorumError)) throw error;
      if (behind) {
        wentBack ??= new Error(
          `resolveContextGraphIdByNameHash: the registry went back below current slot ${id.toString()}, `
          + 'or an RPC backend is behind, and too few of the others answered',
          { cause: error },
        );
      }
      missing ??= failures.length > 0
        ? new ContextGraphNameHashQuorumError(error.message, { cause: failures[0] }) : error;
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
