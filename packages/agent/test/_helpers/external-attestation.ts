// SPDX-License-Identifier: Apache-2.0
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ethers } from 'ethers';

/** A valid compact signature distinguishable from a daemon signing the same digest. */
export function externalAttestation(digest: string, privateKey: string) {
  const signed = secp256k1.sign(ethers.getBytes(digest), ethers.getBytes(privateKey), {
    format: 'recovered', prehash: false, extraEntropy: true,
  });
  return ethers.Signature.from({
    r: ethers.hexlify(signed.slice(1, 33)), s: ethers.hexlify(signed.slice(33)), v: 27 + signed[0]!,
  });
}
