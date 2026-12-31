// SPDX-License-Identifier: Apache-2.0

/** A missing address, a missing reservation or an exhausted address set.
 * A reset after opening a stream does not by itself invalidate its route. */
export function isAddressResolutionFailure(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return message.includes('no valid addresses') || message.includes('no_reservation')
    || message.includes('all multiaddr dials failed');
}
