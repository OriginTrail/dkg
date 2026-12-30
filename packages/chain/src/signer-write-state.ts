// SPDX-License-Identifier: Apache-2.0
import { SignerTxLanes } from './signer-tx-serializer.js';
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
