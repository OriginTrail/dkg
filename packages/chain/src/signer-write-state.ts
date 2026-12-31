// SPDX-License-Identifier: Apache-2.0
import { UnminedSpends } from './unmined-spends.js';
import { SignerTxLanes, type SignerTxSerializer, type SignerTxSerializerOptions } from './signer-tx-serializer.js';
import { SentNonces } from './sent-nonces.js';

export class SignerWriteState {
  readonly lanes = new SignerTxLanes();
  readonly sent = new SentNonces();
  readonly spends = new UnminedSpends();
}

/** Bind once per node runtime. Never share across independent nodes or forks. */
export class SignerWriteRegistry {
  private readonly networks = new Map<bigint, SignerWriteState>();

  forChain(chain: bigint): SignerWriteState {
    let state = this.networks.get(chain);
    if (!state) this.networks.set(chain, state = new SignerWriteState());
    return state;
  }
}

export interface BoundSignerWrites {
  serializer: SignerTxSerializer;
  sent: SentNonces;
  spends: UnminedSpends;
}

/** Bind nonce evidence and queue ownership together. Network discovery
 * happens once on first use and may be retried after an RPC failure. */
export class SignerWriteBinding {
  private pending?: Promise<BoundSignerWrites>;
  private bound?: BoundSignerWrites;

  constructor(
    private readonly options: SignerTxSerializerOptions,
    private readonly registry: SignerWriteRegistry | undefined,
    network: bigint | undefined,
    private readonly discover: () => Promise<bigint>,
  ) {
    if (!registry) this.bound = this.bind(new SignerWriteState());
    else if (network !== undefined) this.bound = this.bind(registry.forChain(network));
  }

  /** Invoke immediately when bound so a known-chain write enqueues synchronously. */
  async withState<T>(use: (state: BoundSignerWrites) => T | Promise<T>): Promise<T> {
    if (this.bound) return use(this.bound);
    const registry = this.registry!;
    this.pending ??= this.discover().then(id => {
      this.bound = this.bind(registry.forChain(id));
      return this.bound;
    }).finally(() => { this.pending = undefined; });
    return use(await this.pending);
  }

  /** Acquire the lane and its pending-spend scope as one write. */
  run<T>(address: string, label: string, write: (state: BoundSignerWrites, markProgress: () => void) => Promise<T>): Promise<T> {
    return this.withState(state => state.serializer.run(address, markProgress =>
      state.spends.inLane(address, () => write(state, markProgress)), label));
  }

  private bind(state: SignerWriteState) {
    return { serializer: state.lanes.create(this.options), sent: state.sent, spends: state.spends };
  }
}
