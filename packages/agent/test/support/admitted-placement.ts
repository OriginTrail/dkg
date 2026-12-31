// SPDX-License-Identifier: Apache-2.0
import type { PrivatePlacementAttemptV1 } from '../../src/internal/finalized-private-placement-owner.js';

/** Model a successful synchronous inventory admission around an async test placement. */
export function admittedPlacement(place: (...args: Parameters<PrivatePlacementAttemptV1>) => Promise<unknown>): PrivatePlacementAttemptV1 {
  return (...args) => ({ kind: 'admitted', completion: place(...args) });
}
