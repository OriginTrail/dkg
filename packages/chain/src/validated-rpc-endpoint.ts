// SPDX-License-Identifier: Apache-2.0
import type { JsonRpcProvider } from 'ethers';
import { AbortableKeyedSingleFlight } from './keyed-ttl-single-flight-cache.js';
import { CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS } from './evm-adapter-constants.js';
import {
  activeRpcRequestAbortSignal, activeRpcRequestContext, withOwnedRpcRequestContext,
  withRpcRequestTimeout, type RpcRequestClass,
} from './rpc-request-transport.js';

export class SealedEndpointMismatch extends Error {}

export interface RpcEndpoint {
  readonly rpcUrl: string;
  providerForRequest(): Promise<JsonRpcProvider>;
}

/** Owns endpoint identity and its static-network validation, independently of domain operations. */
export class ValidatedRpcEndpoint implements RpcEndpoint {
  private validatedAt: number | undefined;
  // Admission classes cannot borrow each other's physical validation work.
  private readonly flights = new AbortableKeyedSingleFlight<RpcRequestClass, void>();

  constructor(
    private readonly provider: JsonRpcProvider,
    readonly rpcUrl: string,
    private readonly expectedChainId?: bigint,
    private readonly ttlMs = 60 * 60 * 1000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Obtain a provider only after this endpoint's configured identity is proven. */
  async providerForRequest(): Promise<JsonRpcProvider> {
    const { expectedChainId } = activeRpcRequestContext();
    if (expectedChainId === undefined) await this.validate();
    else {
      // Sealed recovery must fence dynamic-network backups too. A cached
      // configuration check cannot attest to a particular job's network.
      if (this.expectedChainId !== undefined && this.expectedChainId !== expectedChainId) {
        throw new SealedEndpointMismatch('Sealed chainId conflicts with configured chainId');
      }
      const live = await withRpcRequestTimeout(CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS, 'sealed chainId validation',
        async () => BigInt(await this.provider.send('eth_chainId', [])));
      if (live !== expectedChainId) {
        throw new SealedEndpointMismatch(`Sealed chainId ${expectedChainId} does not match RPC chainId ${live}`);
      }
    }
    activeRpcRequestAbortSignal()?.throwIfAborted();
    return this.provider;
  }

  private async validate(): Promise<void> {
    if (this.expectedChainId === undefined) return; // ethers owns dynamic-network detection.
    if (this.validatedAt !== undefined && this.now() - this.validatedAt < this.ttlMs) return;
    const requestClass = activeRpcRequestContext().requestClass;
    return this.flights.run(
      requestClass,
      (signal) => withOwnedRpcRequestContext({ requestClass, signal }, () => withRpcRequestTimeout(
        CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS,
        'configured chainId validation',
        async () => {
          const live = BigInt(await this.provider.send('eth_chainId', []));
          if (live !== this.expectedChainId) {
            throw new Error(`Configured chainId ${this.expectedChainId} does not match RPC chainId ${live}`);
          }
        },
      )),
      activeRpcRequestAbortSignal(),
      () => { this.validatedAt = this.now(); },
      'Configured chainId validation has no active waiters',
    );
  }

  invalidate(): void {
    this.validatedAt = undefined;
    this.flights.invalidateAll('Configured chainId validation was invalidated');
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
