// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { decodePublishPin } from '../src/finalized-publish-pin.js';

it('distinguishes absence from a partial or malformed publish pin', () => {
  const expectedAuthorDigest = '0x' + 'ab'.repeat(32);
  const expectedShareOperationId = 'share-1';
  expect(decodePublishPin(undefined)).toBeUndefined();
  expect(decodePublishPin({})).toBeUndefined();
  for (const input of [
    { expectedAuthorDigest }, { expectedShareOperationId },
    { expectedAuthorDigest, expectedShareOperationId: '  ' },
    { expectedAuthorDigest, expectedShareOperationId: undefined },
    { expectedShareOperationId, expectedAuthorDigest: '0x01' },
  ]) expect(decodePublishPin(input)).toBeNull();
  const pin = { expectedAuthorDigest, expectedShareOperationId };
  expect(decodePublishPin({ ...pin, extra: true })).toEqual(pin);
});
