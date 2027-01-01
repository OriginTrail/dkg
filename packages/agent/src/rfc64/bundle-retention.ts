// SPDX-License-Identifier: Apache-2.0
import { BUNDLES_DIRECTORY, bundleRelativePath, fileDigest, parseBundleDigest } from './bundle-layout.js';
import { replaceFile } from './replace-file.js';
import { lstat, opendir, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { assertCanonicalDigest, type Digest32V1 } from '@origintrail-official/dkg-core';
import { assertRfc64ExistingDirectoryV1 } from './durable-file-store-v1.js';

const GRACE_MS = 86_400_000;
const MAX_FILES = 2048;
const MAX_UNLINKS = 256;

/** Run only while opening the owned persistence root, before returning its handles. */
export async function sweepOldBundles(root: string, references: () => AsyncIterable<Digest32V1>, now = Date.now()): Promise<number> {
  const directory = join(root, BUNDLES_DIRECTORY);
  const check = (path: string) => assertRfc64ExistingDirectoryV1(path, 'bundle directory', { access: 'owner-only' });
  await check(root);
  await check(directory);
  const candidates = new Map<Digest32V1, string>();
  let budget = MAX_FILES;
  // Persist the last name, not a numeric offset that drifts after unlinks.
  // Sorting costs one shard's directory entries. Only the bounded window
  // needs file metadata. Invalid cursor contents can never supply a path.
  const marker = join(root, '.retention-after');
  const state = await lstat(marker).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const cursor = state?.isFile() && state.size === 66 ? await readFile(marker, 'utf8') : '';
  const after = parseBundleDigest(cursor) ?? '';
  let last = '';
  for await (const digest of orderedDigests(directory, after, check)) {
    const path = join(root, bundleRelativePath(digest));
    const file = await lstat(path);
    if (file.isFile() && file.nlink === 1 && file.mtimeMs <= now - GRACE_MS) candidates.set(digest, path);
    if (--budget === 0) { last = digest; break; }
  }
  if (candidates.size) {
    // No unlink until the last scope has been read successfully.
    for await (const digest of references()) {
      assertCanonicalDigest(digest, 'listed bundle');
      candidates.delete(digest);
    }
  }
  let removed = 0, attempts = 0;
  for (const [digest, path] of candidates) {
    try { await unlink(path); removed++; } catch { /* Retry on a future pass. */ }
    if (++attempts === MAX_UNLINKS) {
      // Resume after the last attempted file, including a persistent failure.
      last = digest;
      break;
    }
  }
  if (last || state) await replaceFile(root, '.retention-after', Buffer.from(last));
  return removed;
}

async function* orderedDigests(directory: string, after: string, check: (path: string) => Promise<unknown>) {
  const shards: string[] = [];
  for await (const dir of await opendir(directory)) {
    if (dir.isDirectory() && /^[0-9a-f]{2}$/.test(dir.name) && dir.name >= after.slice(2, 4)) shards.push(dir.name);
  }
  for (const prefix of shards.sort()) {
    const shard = join(directory, prefix);
    await check(shard);
    for (const name of (await readdir(shard)).sort()) {
      const digest = fileDigest(prefix, name);
      if (!digest || digest <= after) continue;
      yield digest;
    }
  }
}
