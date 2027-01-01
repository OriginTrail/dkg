// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { RFC64_SECURE_FILE_MODE_V1, applyRfc64OwnerOnlyPermissionsV1, fsyncRfc64DirectoryV1 } from './secure-filesystem-policy-v1.js';

/** Internal only. The caller owns the directory and supplies a trusted filename. */
export async function replaceFile(directory: string, file: string, bytes: Uint8Array): Promise<void> {
  const temporary = join(directory, `.${file}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const handle = await open(temporary, 'wx', RFC64_SECURE_FILE_MODE_V1);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await applyRfc64OwnerOnlyPermissionsV1(temporary, RFC64_SECURE_FILE_MODE_V1, { entryKind: 'file' });
    await rename(temporary, join(directory, file));
  } catch (cause) {
    await unlink(temporary).catch(() => undefined);
    throw cause;
  }
  await fsyncRfc64DirectoryV1(directory);
}
