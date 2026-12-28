// SPDX-License-Identifier: Apache-2.0

/**
 * Context Graph names that are read one by one, without Multicall3.
 *
 * The registry counter and a name are two requests then, and one RPC address
 * can stand for several servers. When the first knows the newest graph and the
 * next is a block behind, the name of that graph reads as empty, like the name
 * of a graph that has none. So an empty name counts only when the endpoint gives
 * it in a block in which its registry has the graph.
 */

import type { JsonRpcProvider } from 'ethers';

import { contextGraphNameHashOvertakenError, isContextGraphNameHashOvertaken } from './context-graph-name-hash-resolver.js';
import { classifyRpcRetryDisposition } from './evm-adapter-rpc.js';
import { agreedContextGraphNameHash, ContextGraphNameHashQuorumError, gaveNoAnswer } from './evm-context-graph-name-hash-batch.js';
import { isEvmBlockUnavailableError } from './evm-error-text.js';
import { activeRpcRequestAbortSignal } from './rpc-request-transport.js';

/** A block of one endpoint, and the registry counter in it. */
interface EndpointBlock {
  readonly blockNumber: number;
  readonly counter: bigint;
}

/** The block in which each endpoint gives its empty names. One lookup shares it, so that every further name takes one request. */
export type ContextGraphEndpointBlocks = Map<JsonRpcProvider, Promise<EndpointBlock>>;

/** The reads of one endpoint. */
export interface ContextGraphEmptyNameReads {
  readonly latestBlockNumber: () => Promise<number>;
  readonly counterAt: (blockNumber: number) => Promise<bigint>;
  readonly nameAt: (blockNumber: number) => Promise<string | null>;
}

/**
 * Read a name that came back empty once more, in one block with the counter.
 * `null`: the graph has no name. Throws the "overtaken" error when the endpoint
 * is behind the graph or behind its own block, also with a newer block.
 */
export async function rereadEmptyContextGraphName(
  contextGraphId: bigint,
  provider: JsonRpcProvider,
  blocks: ContextGraphEndpointBlocks,
  reads: ContextGraphEmptyNameReads,
): Promise<string | null> {
  let cause: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let block = blocks.get(provider);
    if (block === undefined) {
      block = reads.latestBlockNumber().then(async (blockNumber) => ({ blockNumber, counter: await reads.counterAt(blockNumber) }));
      blocks.set(provider, block);
    }
    try {
      const { blockNumber, counter } = await block;
      if (counter >= contextGraphId) return await reads.nameAt(blockNumber);
    } catch (error) {
      activeRpcRequestAbortSignal()?.throwIfAborted();
      const silent = classifyRpcRetryDisposition(error) === 'retry-later' || gaveNoAnswer(error);
      if (silent && !isEvmBlockUnavailableError(error)) throw error;
      cause = error;
    }
    if (blocks.get(provider) === block) blocks.delete(provider);
  }
  throw contextGraphNameHashOvertakenError(
    `resolveContextGraphIdByNameHash: an RPC backend is behind current slot ${contextGraphId.toString()}`,
    { cause },
  );
}

/**
 * The name the endpoints agree on. One that is behind the graph has said nothing
 * about it. When the others are too few without it, a new lookup can answer.
 */
export function agreedNameOfEndpointsThatHaveTheGraph(
  contextGraphId: bigint,
  reads: readonly PromiseSettledResult<string | null>[],
  unavailableProviderCount: number,
  silentRpcUrls: readonly string[],
): string | null {
  const isBehind = (read: PromiseSettledResult<string | null>): read is PromiseRejectedResult =>
    read.status === 'rejected' && isContextGraphNameHashOvertaken(read.reason);
  const behind = reads.find(isBehind);
  const spoke = reads.filter((read) => !isBehind(read));
  try {
    return agreedContextGraphNameHash(contextGraphId, spoke, unavailableProviderCount + reads.length - spoke.length, silentRpcUrls);
  } catch (error) {
    if (behind !== undefined && error instanceof ContextGraphNameHashQuorumError) throw behind.reason;
    throw error;
  }
}

/** The result of `work`, or the reason of `signal` as soon as it aborts. */
export function waitForContextGraphSlotRead<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return work;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Context Graph slot read aborted'), { name: 'AbortError' }),
    );
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
