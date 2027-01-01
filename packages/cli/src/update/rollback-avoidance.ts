// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { _autoUpdateIo } from '../daemon/manifest.js';
import { isValidSemver } from './npm-registry.js';

const marker = () => join(_autoUpdateIo.dkgDir(), 'rolled-back-npm-version');

/** Called only after activation succeeds. An explicit update can still retry any version. */
export async function rememberRollback(version: string, log: (message: string) => void): Promise<void> {
  const file = marker();
  const tmp = file + '.' + randomUUID();
  try {
    if (!isValidSemver(version)) throw new Error('unknown installed version');
    await _autoUpdateIo.writeFile(tmp, version, { flag: 'wx', mode: 0o600 });
    await _autoUpdateIo.rename(tmp, file);
    log(`Auto-update will skip npm version ${version} after rollback. An explicit update can retry it.`);
  } catch (error) {
    await _autoUpdateIo.unlink(tmp).catch(() => {});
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
