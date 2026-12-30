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

/** Bind nonce evidence and queue ownership together. Network discovery
 * happens once on first use and may be retried after an RPC failure. */
export class SignerWriteBinding {
  private pending?: Promise<void>;
  private bound?: { serializer: SignerTxSerializer; sent: SentNonces; spends: UnminedSpends };
  private discover?: () => Promise<bigint>;

  constructor(
    private readonly options: SignerTxSerializerOptions,
    private readonly registry: SignerWriteRegistry | undefined,
    network: bigint | undefined,
    discover: () => Promise<bigint>,
  ) {
    if (!registry) this.bound = this.bind(new SignerWriteState());
    else if (network !== undefined) this.bound = this.bind(registry.forChain(network));
    else this.discover = discover;
  }

  get current() {
    if (!this.bound) throw new Error('Signer network has not been resolved');
    return this.bound;
  }

  async resolvedSpends(): Promise<UnminedSpends> {
    const binding = this.ensureBound();
    if (binding) await binding;
    return this.current.spends;
  }

  private bind(state: SignerWriteState) {
    return { serializer: state.lanes.create(this.options), sent: state.sent, spends: state.spends };
  }

  /** No await point on an already-bound lane: callers enqueue synchronously. */
  ensureBound(): Promise<void> | undefined {
    if (!this.discover || !this.registry) return;
    const registry = this.registry;
    this.pending ??= this.discover().then(id => {
      this.bound = this.bind(registry.forChain(id));
      this.discover = undefined;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
}
