// SPDX-License-Identifier: Apache-2.0
import type { JsonRpcProvider } from 'ethers';
import { AbortableKeyedSingleFlight } from './keyed-ttl-single-flight-cache.js';
import { CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS } from './evm-adapter-constants.js';
import {
  activeRpcRequestAbortSignal, activeRpcRequestContext, withOwnedRpcRequestContext,
  withRpcRequestTimeout, type RpcRequestClass,
} from './rpc-request-transport.js';

export interface RpcEndpoint {
  readonly rpcUrl: string;
  providerForRequest(): Promise<JsonRpcProvider>;
}

/** Owns endpoint identity and its static-network validation, independently of domain operations. */
export class ValidatedRpcEndpoint implements RpcEndpoint {
  private cached: { value: bigint; cachedAt: number } | undefined;
  // Admission classes cannot borrow each other's physical validation work.
  private readonly flights: Readonly<Record<RpcRequestClass, AbortableKeyedSingleFlight<object, bigint>>> = {
    foreground: new AbortableKeyedSingleFlight(),
    background: new AbortableKeyedSingleFlight(),
  };

  constructor(
    readonly provider: JsonRpcProvider,
    readonly rpcUrl: string,
    private readonly expectedChainId?: bigint,
    private readonly ttlMs = 60 * 60 * 1000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Obtain a provider only after this endpoint's configured identity is proven. */
  async providerForRequest(): Promise<JsonRpcProvider> {
    await this.validate();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    return this.provider;
  }

  async validate(): Promise<bigint> {
    if (this.expectedChainId === undefined) return 0n; // ethers owns dynamic-network detection.
    if (this.cached && this.now() - this.cached.cachedAt < this.ttlMs) return this.cached.value;
    const requestClass = activeRpcRequestContext().requestClass;
    return this.flights[requestClass].run(
      this,
      (signal) => withOwnedRpcRequestContext({ requestClass, signal }, () => withRpcRequestTimeout(
        CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS,
        'configured chainId validation',
        async () => {
          const live = BigInt(await this.provider.send('eth_chainId', []));
          if (live !== this.expectedChainId) {
            throw new Error(`Configured chainId ${this.expectedChainId} does not match RPC chainId ${live}`);
          }
          return live;
        },
      )),
      activeRpcRequestAbortSignal(),
      (value) => { this.cached = { value, cachedAt: this.now() }; },
      'Configured chainId validation has no active waiters',
    );
  }

  invalidate(): void {
    this.cached = undefined;
    for (const flight of Object.values(this.flights)) {
      flight.invalidateAll('Configured chainId validation was invalidated');
    }
  }
}

/** Retain the same validation owner across live endpoint-list snapshots. */
export class ValidatedRpcEndpointPool {
  private readonly endpoints = new Map<JsonRpcProvider, ValidatedRpcEndpoint>();
  constructor(private readonly expectedChainId?: bigint, private readonly ttlMs?: number) {}

  get(provider: JsonRpcProvider, rpcUrl: string): ValidatedRpcEndpoint {
    let endpoint = this.endpoints.get(provider);
    if (!endpoint || endpoint.rpcUrl !== rpcUrl) {
      endpoint?.invalidate();
      endpoint = new ValidatedRpcEndpoint(provider, rpcUrl, this.expectedChainId, this.ttlMs);
      this.endpoints.set(provider, endpoint);
    }
    return endpoint;
  }

  invalidate(): void {
    for (const endpoint of this.endpoints.values()) endpoint.invalidate();
  }
}
