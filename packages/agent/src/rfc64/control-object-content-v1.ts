// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';

import { CONTROL_OBJECT_DIGEST_DOMAIN, type Digest32V1 } from '@origintrail-official/dkg-core';

/** What a stored control object says, without the proof of who signed it. */
export interface StoredControlObjectContentV1 {
  readonly issuer: string;
  readonly objectType: string;
  readonly payload: unknown;
}

/**
 * The object in a stored file, whose bytes are exactly what its digest is made
 * of. Undefined if they are not. It is enough for an object that is named by its
 * digest in one that this node has verified: it took the file in only after the
 * checks of form and signature, which walk every row several times.
 */
export function parseStoredControlObjectContentV1(bytes: Uint8Array, objectDigest: Digest32V1): StoredControlObjectContentV1 | undefined {
  const digest = createHash('sha256').update(CONTROL_OBJECT_DIGEST_DOMAIN).update(bytes).digest('hex');
  if (`0x${digest}` !== objectDigest) return undefined;
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as StoredControlObjectContentV1;
}

export function deepFreezePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreezePlain(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) {
    deepFreezePlain((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}
