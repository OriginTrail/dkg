import type { Contract } from 'ethers';
import type { ContractCache } from './evm-adapter-types.js';
import { SingleFlightInvalidatedError } from './keyed-ttl-single-flight-cache.js';
import { activeRpcRequestAbortSignal } from './rpc-request-transport.js';

const NAMES = {
  identityStorage: 'IdentityStorage',
  stakingStorage: 'StakingStorage',
  convictionStakingStorage: 'ConvictionStakingStorage',
  chronos: 'Chronos',
  knowledgeAssetsLifecycle: 'KnowledgeAssetsLifecycle',
} as const;

/** Lazy writes obey the same reset, shutdown and caller fences as initialization. */
export class LazyContractBindings {
  constructor(private readonly host: {
    bindings(): ContractCache;
    generation(): number;
    assertAlive(): void;
    resolve(name: string): Promise<Contract>;
  }) {}

  async get(key: keyof typeof NAMES, options: { refresh?: boolean } = {}): Promise<Contract> {
    const signal = activeRpcRequestAbortSignal();
    signal?.throwIfAborted();
    this.host.assertAlive();
    const bindings = this.host.bindings();
    const cached = bindings[key];
    if (cached && !options.refresh) return cached;
    const generation = this.host.generation();
    const resolved = await this.host.resolve(NAMES[key]);
    signal?.throwIfAborted();
    this.host.assertAlive();
    if (this.host.generation() !== generation) {
      throw new SingleFlightInvalidatedError('lazy contract binding was reset', { retryable: true });
    }
    // The fence and the write are synchronous; a retired lookup cannot replace
    // a new binding, including when the address rotated away and back (ABA).
    bindings[key] = resolved;
    return resolved;
  }
}
