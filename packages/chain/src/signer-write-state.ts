// SPDX-License-Identifier: Apache-2.0
import { SignerTxLanes, SignerTxSerializer, type SignerTxSerializerOptions } from './signer-tx-serializer.js';
import { SentNonces } from './sent-nonces.js';

export class SignerWriteState {
  readonly lanes = new SignerTxLanes();
  readonly sent = new SentNonces();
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
  private bound: { serializer: SignerTxSerializer; sent: SentNonces };
  private discover?: () => Promise<bigint>;

  constructor(
    private readonly options: SignerTxSerializerOptions,
    private readonly registry: SignerWriteRegistry | undefined,
    network: bigint | undefined,
    discover: () => Promise<bigint>,
  ) {
    this.bound = this.bind(network === undefined ? undefined : registry?.forChain(network));
    if (registry && network === undefined) this.discover = discover;
  }

  get current() { return this.bound; }
  get dynamic() { return this.discover !== undefined; }

  private bind(state?: SignerWriteState) {
    return { serializer: new SignerTxSerializer(this.options, state?.lanes), sent: state?.sent ?? new SentNonces() };
  }

  async ensureBound(): Promise<void> {
    if (!this.discover || !this.registry) return;
    const registry = this.registry;
    this.pending ??= this.discover().then(id => {
      this.bound = this.bind(registry.forChain(id));
      this.discover = undefined;
    }).finally(() => { this.pending = undefined; });
    await this.pending;
  }
}
