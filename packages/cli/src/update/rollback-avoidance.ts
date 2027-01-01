// SPDX-License-Identifier: Apache-2.0
import { writeFileAtomicWith } from '../daemon/atomic-write.js';
import { join } from 'node:path';
import { _autoUpdateIo } from '../daemon/manifest.js';
import { isValidSemver } from './npm-registry.js';

const marker = () => join(_autoUpdateIo.dkgDir(), 'rolled-back-npm-version');

/** Called only after activation succeeds. An explicit update can still retry any version. */
export async function rememberRollback(version: string, log: (message: string) => void): Promise<void> {
  const file = marker();
  try {
    if (!isValidSemver(version)) throw new Error('unknown installed version');
    await writeFileAtomicWith({
      writeFile: (path, data) => _autoUpdateIo.writeFile(path, data, { flag: 'wx', mode: 0o600 }),
      rename: _autoUpdateIo.rename,
      unlink: _autoUpdateIo.unlink,
    }, file, version);
    log(`Auto-update will skip npm version ${version} after rollback. An explicit update can retry it.`);
  } catch (error) {
    log(`WARNING: rollback succeeded but could not save the version to skip. Disable automatic updates before restarting. ${error}`);
  }
}

export async function rolledBackVersion(): Promise<string | undefined> {
  let version: string;
  try {
    version = (await _autoUpdateIo.readFile(marker(), 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!isValidSemver(version)) throw new Error('invalid rolled-back-npm-version');
  return version;
}
