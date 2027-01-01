// SPDX-License-Identifier: Apache-2.0
import { assertCanonicalDigest, type Digest32V1 } from '@origintrail-official/dkg-core';
import { join } from 'node:path';

export const BUNDLES_DIRECTORY = 'bundles';
const SUFFIX = '.bundle';

export function shardOf(digest: Digest32V1): string {
  return digest.slice(2, 4);
}
export function isBundleShard(name: string): boolean {
  return /^[0-9a-f]{2}$/.test(name);
}

export function bundleRelativePath(blobDigest: Digest32V1): string {
  const hex = blobDigest.slice(2);
  return join(BUNDLES_DIRECTORY, shardOf(blobDigest), hex + SUFFIX);
}

export function fileDigest(shard: string, name: string): Digest32V1 | null {
  if (!name.endsWith(SUFFIX)) return null;
  const hex = name.slice(0, -SUFFIX.length);
  const digest = parseBundleDigest('0x' + hex);
  return digest && shardOf(digest) === shard ? digest : null;
}

export function parseBundleDigest(value: string): Digest32V1 | null {
  try { assertCanonicalDigest(value); return value; } catch { return null; }
}
