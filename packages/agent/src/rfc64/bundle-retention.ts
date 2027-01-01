// SPDX-License-Identifier: Apache-2.0
import { lstat, opendir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { assertCanonicalDigest } from '@origintrail-official/dkg-core';
import { assertRfc64ExistingDirectoryV1 } from './durable-file-store-v1.js';

const GRACE_MS = 86_400_000;
const MAX_FILES = 2048;
const MAX_UNLINKS = 256;

/** Run only while opening the owned persistence root, before returning its handles. */
export async function sweepOldBundles(root: string, references: () => AsyncIterable<string>, now = Date.now()): Promise<number> {
  const directory = join(root, 'bundles');
  const check = (path: string) => assertRfc64ExistingDirectoryV1(path, 'bundle directory', { access: 'owner-only' });
  await check(root);
  await check(directory);
  const candidates = new Map<string, string>();
  let budget = MAX_FILES;
  // Rotate the first digest prefix so a large retained prefix cannot starve the rest.
  const shards: string[] = [];
  for await (const dir of await opendir(directory)) {
    if (dir.isDirectory() && /^[0-9a-f]{2}$/.test(dir.name)) shards.push(dir.name);
  }
  if (!shards.length) return 0;
  const start = Math.floor(now / 1000) % shards.length;
  for (const prefix of [...shards.slice(start), ...shards.slice(0, start)]) {
    const shard = join(directory, prefix);
    await check(shard);
    for await (const entry of await opendir(shard)) {
      if (--budget < 0) break;
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !/^[0-9a-f]{64}\.bundle$/.test(entry.name)) continue;
      const path = join(shard, entry.name);
      const file = await lstat(path);
      if (file.isFile() && file.nlink === 1 && file.mtimeMs <= now - GRACE_MS) {
        candidates.set('0x' + entry.name.slice(0, 64), path);
      }
    }
    if (budget <= 0) break;
  }
  if (!candidates.size) return 0;
  // No unlink until the last scope has been read successfully.
  for await (const digest of references()) {
    assertCanonicalDigest(digest, 'listed bundle');
    candidates.delete(digest);
  }
  let removed = 0;
  for (const path of candidates.values()) {
    await unlink(path);
    if (++removed === MAX_UNLINKS) break;
  }
  return removed;
}
