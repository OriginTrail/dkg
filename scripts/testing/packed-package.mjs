import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Packs a package with npm and extracts the tarball. `workDir` must be fresh:
 * it receives the tarball and the extracted files. Returns the directory with
 * the package contents.
 */
export function packAndExtract({ sourcePackageDir, workDir, npmArguments = [] }) {
  const packDir = path.join(workDir, 'pack');
  const extractedDir = path.join(workDir, 'extracted');
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(extractedDir, { recursive: true });
  const packed = spawnSync('npm', [
    'pack',
    sourcePackageDir,
    '--pack-destination',
    packDir,
    '--json',
    ...npmArguments,
  ], {
    cwd: workDir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(packed.status, 0, `npm pack failed for ${sourcePackageDir}: ${packed.stderr}`);
  // Lifecycle scripts may write to stdout even with npm's --json flag, so
  // inspect the actual packed artifact in the fresh destination.
  const tarballs = fs.readdirSync(packDir).filter((entry) => entry.endsWith('.tgz'));
  assert.equal(tarballs.length, 1, `expected one tarball for ${sourcePackageDir}`);
  // Relative paths: GNU tar on Windows reads `C:` as a remote host.
  const extracted = spawnSync('tar', ['-xzf', `pack/${tarballs[0]}`, '-C', 'extracted'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(extracted.status, 0, `tar extraction failed for ${sourcePackageDir}: ${extracted.stderr}`);
  return path.join(extractedDir, 'package');
}
