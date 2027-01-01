// SPDX-License-Identifier: Apache-2.0
/** One wallet identity for the queue, pending spends and accepted nonces. */
export function signerWalletKey(address: string): string {
  return address.toLowerCase();
}
