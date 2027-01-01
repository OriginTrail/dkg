// SPDX-License-Identifier: Apache-2.0
import { writeFileAtomicWith } from '../daemon/atomic-write.js';
import { join } from 'node:path';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { isValidSemver } from './npm-registry.js';

const marker = (home: string) => join(home, 'rolled-back-npm-version');

/** Called only after activation succeeds. An explicit update can still retry any version. */
export async function rememberRollback(home: string, version: string, log: (message: string) => void): Promise<void> {
  const file = marker(home);
  try {
    if (!isValidSemver(version)) throw new Error('unknown installed version');
    await writeFileAtomicWith({
      writeFile: (path, data) => writeFile(path, data, { flag: 'wx', mode: 0o600 }),
      rename, unlink,
    }, file, version);
    log(`Auto-update will skip npm version ${version} after rollback. An explicit update can retry it.`);
  } catch (error) {
    log(`WARNING: rollback succeeded but could not save the version to skip. Disable automatic updates before restarting. ${error}`);
  }
}

export async function rolledBackVersion(home: string): Promise<string | undefined> {
  let version: string;
  try {
    version = (await readFile(marker(home), 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!isValidSemver(version)) throw new Error('invalid rolled-back-npm-version');
  return version;
}
