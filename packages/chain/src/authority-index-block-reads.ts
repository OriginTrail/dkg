// SPDX-License-Identifier: Apache-2.0
import type { Block, Contract, JsonRpcProvider } from 'ethers';
import { ContextGraphLiveAuthorityCoalescer } from './context-graph-live-authority-coalescer.js';
import { readEvmContextGraphAuthorityIndexRpcV1 } from './evm-context-graph-authority-index-rpc.js';
import { activeRpcRequestContext } from './rpc-request-transport.js';

interface AuthorityIndexReadOwner {
  lifecycleSignal(): AbortSignal;
  track<T>(read: () => Promise<T>): Promise<T>;
}

/**
 * Share a physical read only among callers enrolled BEFORE dispatch. No result
 * is retained. Later callers join a successor cohort under their own original
 * cancellation/deadline.
 */
function createAuthorityIndexCohortReadV1<T>(owner: AuthorityIndexReadOwner) {
  const generations = new WeakMap<AbortSignal, WeakMap<JsonRpcProvider, ContextGraphLiveAuthorityCoalescer<T>>>();
  return (
    provider: JsonRpcProvider, target: string | number, operation: string, read: () => Promise<T>, signal?: AbortSignal,
  ): Promise<T> => {
    const lifecycle = owner.lifecycleSignal();
    const context = activeRpcRequestContext();
    const signals = [lifecycle, signal, context.signal].filter((value): value is AbortSignal => value !== undefined);
    const waiter = AbortSignal.any(signals);
    waiter.throwIfAborted();
    let providers = generations.get(lifecycle);
    if (!providers) { providers = new WeakMap(); generations.set(lifecycle, providers); }
    let flights = providers.get(provider);
    if (!flights) {
      // The enclosing provider loop owns failure classification and failover.
      // Share only physical work here, without a second joiner retry policy.
      flights = new ContextGraphLiveAuthorityCoalescer({ shouldShareError: () => true });
      providers.set(provider, flights);
    }
    // Foreground/background partitioning belongs to the coalescer; authority
    // priority is also part of the key so an ordinary caller cannot own it.
    const key = JSON.stringify([target, context.admissionPriority ?? null]);
    return flights.run(key, physicalSignal => readEvmContextGraphAuthorityIndexRpcV1(
      // Drain the actual provider promise on close, even if its timeout/abort
      // wrapper has already rejected and the provider ignores cancellation.
      operation, () => owner.track(read), physicalSignal,
    ), { signal: waiter, requestClass: context.requestClass });
  };
}

/**
 * Block reads, shared as above. In particular a post-scan stabilization read
 * cannot reuse the read that supplied its pre-scan anchor.
 */
export function createAuthorityIndexBlockReadV1(owner: AuthorityIndexReadOwner) {
  const read = createAuthorityIndexCohortReadV1<Block | null>(owner);
  return (provider: JsonRpcProvider, block: number | 'latest', operation: string, signal?: AbortSignal): Promise<Block | null> =>
    read(provider, block, operation, () => provider.getBlock(block), signal);
}

/** The number of the newest Context Graph at the chain's head, shared as above. */
export function createAuthorityIndexNewestGraphReadV1(owner: AuthorityIndexReadOwner) {
  const read = createAuthorityIndexCohortReadV1<unknown>(owner);
  return async (provider: JsonRpcProvider, storage: Contract, operation: string, signal?: AbortSignal): Promise<unknown> => {
    const address = (await storage.getAddress()).toLowerCase();
    return read(provider, address, operation, () => (storage.connect(provider) as Contract).getLatestContextGraphId(), signal);
  };
}
