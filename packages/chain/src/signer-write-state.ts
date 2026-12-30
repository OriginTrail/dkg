// SPDX-License-Identifier: Apache-2.0
import { SignerTxLanes } from './signer-tx-serializer.js';
import { SentNonces } from './sent-nonces.js';

export class SignerWriteState {
  readonly lanes = new SignerTxLanes();
  readonly sent = new SentNonces();
}

// The daemon injects the same RPC admission owner into its main and
// publisher adapters. Let that runtime own both the in-flight writes and
// the accepted nonce evidence, including between bursts. Independent
// runtimes (including local chains reusing a network ID) stay isolated.
const runtimes = new WeakMap<object, Map<bigint, SignerWriteState>>();

export function signerWritesFor(runtime: object, chain: bigint): SignerWriteState {
  let networks = runtimes.get(runtime);
  if (!networks) runtimes.set(runtime, networks = new Map());
  let state = networks.get(chain);
  if (!state) networks.set(chain, state = new SignerWriteState());
  return state;
}
