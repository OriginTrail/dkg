// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fsyncRfc64DirectoryV1 } from './rfc64/secure-filesystem-policy-v1.js';

/** Rename committed the new contents, but crash durability is uncertain. */
export class PrivateFileReplacedError extends Error {
  constructor(cause: unknown) {
    super('Private JSON file replaced but directory sync failed', { cause });
    this.name = 'PrivateFileReplacedError';
  }
}

/**
 * Replace `path` with `value` as owner-only JSON, all or nothing: the bytes go
 * to a sibling temp file, created 0600 and synced, which is renamed over
 * `path`; the directory is then synced so the rename survives a power loss.
 * A failed write removes its temp file and leaves the previous file as it was,
 * except that a failed directory sync rejects with the new file in place.
 * A crash can leave a `<file>.<random>.tmp` sibling, which nothing reads.
 */
export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  let file: FileHandle | undefined;
  try {
    file = await open(temporary, 'wx', 0o600);
    await file.chmod(0o600);
    await file.writeFile(JSON.stringify(value, null, 2));
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temporary, path);
  } catch (error) {
    await file?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    await fsyncRfc64DirectoryV1(directory);
  } catch (cause) {
    throw new PrivateFileReplacedError(cause);
  }
}
