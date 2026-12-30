// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { isAddressResolutionFailure } from '../src/transport-failure.js';
import { shouldTriggerDhtWalk } from '../src/p2p/messenger.js';

it.each([
  ['The dial request has no valid addresses for peer abc', true],
  ['relay: NO_RESERVATION', true],
  ['All multiaddr dials failed', true],
  ['ECONNRESET', false],
  ['stream reset', false],
  ['deadline exceeded', false],
] as const)('classifies %s independently of outbox retries', (message, missing) => {
  expect(isAddressResolutionFailure(new Error(message))).toBe(missing);
  expect(isAddressResolutionFailure(message)).toBe(missing);
  expect(shouldTriggerDhtWalk(message)).toBe(missing);
});
