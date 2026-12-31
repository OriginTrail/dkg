// SPDX-License-Identifier: Apache-2.0
import { EVMChainAdapter } from '../../src/evm-adapter.js';
import type { SignerTxSerializerOptions } from '../../src/signer-tx-serializer.js';
import { SignerWriteRegistry } from '../../src/signer-write-state.js';

export class WalletTestAdapter extends EVMChainAdapter {
  hold(address: string, gate: Promise<void>, label: string) {
    return this.signerWrites.withState(({ serializer }) => serializer.run(address, () => gate, label));
  }

  serializer() {
    return this.signerWrites.withState(({ serializer }) => serializer);
  }
}

/** Control the test clock at lane creation, before any adapter acquires it. */
export function walletRegistry(overrides: Partial<SignerTxSerializerOptions> = {}) {
  const signerWrites = new SignerWriteRegistry();
  const lanes = signerWrites.forChain(31337n).lanes;
  const create = lanes.create.bind(lanes);
  let configured: SignerTxSerializerOptions | undefined;
  lanes.create = options => {
    configured = options;
    return create({ ...options, ...overrides });
  };
  return { signerWrites, configured: () => configured };
}
