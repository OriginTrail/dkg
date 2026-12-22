// SPDX-License-Identifier: Apache-2.0
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

// --out expands %v even in a parent path. Identify the one new artifact
// in the literal destination whether or not previous packages share it.
export async function packWorkspacePackage(pkg, destination, run) {
  const before = new Set(readdirSync(destination));
  await run('pnpm', ['pack', '--pack-destination', destination], dirname(pkg.packageJsonPath));
  const added = readdirSync(destination).filter(name => !before.has(name));
  if (added.length !== 1 || !added[0].endsWith('.tgz')) {
    throw new Error('expected exactly one packed artifact for ' + pkg.name);
  }
  return join(destination, added[0]);
}
