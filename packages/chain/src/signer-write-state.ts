// SPDX-License-Identifier: Apache-2.0
import { UnminedSpends } from './unmined-spends.js';
import { SignerTxLanes, type SignerTxSerializer, type SignerTxSerializerOptions } from './signer-tx-serializer.js';
import { SentNonces, type NonceWait } from './sent-nonces.js';

export class SignerWriteState {
  readonly lanes = new SignerTxLanes();
  readonly sent = new SentNonces();
  readonly spends = new UnminedSpends();
}

/** Bind once per node runtime. Never share across independent nodes or forks. */
export class SignerWriteRegistry {
  private readonly networks = new Map<bigint, SignerWriteState>();

  constructor(private readonly configure: (options: SignerTxSerializerOptions) => SignerTxSerializerOptions = options => options) {}

  bind(options: SignerTxSerializerOptions, network: bigint | undefined, discover: () => Promise<bigint>): SignerWriteBinding {
    const configured = this.configure(options);
    const connect = (chain: bigint): BoundSignerWrites => {
      const { lanes, sent, spends } = this.forChain(chain);
      return { serializer: lanes.create(configured), sent, spends };
    };
    return new SignerWriteBinding(network === undefined ? undefined : connect(network), async () => connect(await discover()));
  }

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

// Capture the address at acquisition. A later receipt must settle that
// same wallet even if the adapter now prefers another signer.
export function walletScope({ sent, spends }: Pick<BoundSignerWrites, 'sent' | 'spends'>, address: string) {
  return {
    address,
    accepted: (nonce: number | undefined) => sent.accepted(address, nonce),
    acceptedRegistration: (nonce: number | undefined, data: string) => sent.acceptedRegistration(address, nonce, data),
    usedByAnother: (nonce: number, data: string) => sent.usedByAnother(address, nonce, data),
    prepare: <T>(label: string, run: (wait?: NonceWait) => Promise<T>) => sent.prepare(address, label, run),
    record: (transaction: Parameters<UnminedSpends['record']>[1], amount?: bigint) => spends.record(address, transaction, amount),
    settledBy: <T>(nonce: number | undefined, wait: Promise<T>) => spends.settledBy(address, nonce, wait),
  };
}
export type WalletWrites = ReturnType<typeof walletScope>;

/** Bind nonce evidence and queue ownership together. Network discovery
 * happens once on first use and may be retried after an RPC failure. */
export class SignerWriteBinding {
  private pending?: Promise<BoundSignerWrites>;
  constructor(private bound: BoundSignerWrites | undefined, private readonly connect: () => Promise<BoundSignerWrites>) {}

  async withState<T>(use: (state: BoundSignerWrites) => T | Promise<T>): Promise<T> {
    if (this.bound) return use(this.bound);
    this.pending ??= this.connect().then(state => this.bound = state).finally(() => { this.pending = undefined; });
    return use(await this.pending);
  }

  run<T>(address: string, label: string, write: (wallet: WalletWrites, markProgress: () => void) => Promise<T>): Promise<T> {
    return this.withState(state => state.serializer.run(address, markProgress =>
      state.spends.inLane(address, () => write(walletScope(state, address), markProgress)), label));
  }
}
