// SPDX-License-Identifier: Apache-2.0
import { join } from 'node:path';

export const BUNDLES_DIRECTORY = 'bundles';
const SUFFIX = '.bundle';

export function bundleRelativePath(blobDigest: string): string {
  const hex = blobDigest.slice(2);
  return join(BUNDLES_DIRECTORY, hex.slice(0, 2), hex + SUFFIX);
}

export function fileDigest(shard: string, name: string): string | null {
  if (!name.endsWith(SUFFIX)) return null;
  const hex = name.slice(0, -SUFFIX.length);
  return hex.startsWith(shard) && /^[0-9a-f]{64}$/.test(hex) ? '0x' + hex : null;
}
