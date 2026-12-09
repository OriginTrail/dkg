#!/usr/bin/env node
// Resolve manifest-only workspace tarballs with npm itself. No package code,
// lifecycle scripts, native builds or workspace symlinks participate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALL_ROOT_PACKAGE, LIBP2P_FAMILY, lockfileFamily } from './lib/libp2p-pins.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(tmpdir(), 'dkg-libp2p-npm-'));
try {
  const manifests = new Map();
  for (const directory of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    let manifest;
    try { manifest = JSON.parse(readFileSync(join(root, 'packages', directory.name, 'package.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!manifest.private) manifests.set(manifest.name, manifest);
  }
  const tarballs = new Map([...manifests.keys()].map((name, index) => [name, join(scratch, `${index}.tgz`)]));
  for (const [name, source] of manifests) {
    const manifest = { ...source };
    delete manifest.scripts;
    delete manifest.devDependencies;
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      if (!source[field]) continue;
      manifest[field] = Object.fromEntries(Object.entries(source[field]).map(([dependency, spec]) => {
        if (!spec.startsWith('workspace:')) return [dependency, spec];
        assert(tarballs.has(dependency), `Published ${name} references unpublished workspace ${dependency}`);
        return [dependency, `file:${tarballs.get(dependency)}`];
      }));
    }
    const directory = join(scratch, `manifest-${manifests.size}-${[...manifests.keys()].indexOf(name)}`);
    mkdirSync(join(directory, 'package'), { recursive: true });
    writeFileSync(join(directory, 'package/package.json'), JSON.stringify(manifest));
    execFileSync('tar', ['-czf', tarballs.get(name), '-C', directory, 'package/package.json']);
  }
  const { versions } = lockfileFamily(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));
  for (const strategy of ['hoisted', 'shallow']) {
    const consumer = join(scratch, strategy);
    mkdirSync(consumer);
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({
      name: `dkg-resolution-${strategy}`, version: '1.0.0', private: true,
      dependencies: { [INSTALL_ROOT_PACKAGE]: `file:${tarballs.get(INSTALL_ROOT_PACKAGE)}` },
    }));
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund',
      `--install-strategy=${strategy}`], { cwd: consumer, stdio: 'inherit', timeout: 600_000 });
    const installed = JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'));
    let count = 0;
    for (const [path, entry] of Object.entries(installed.packages)) {
      const name = path.split('node_modules/').at(-1);
      if (!LIBP2P_FAMILY.test(name)) continue;
      count++;
      assert(versions.get(name)?.has(entry.version), `${strategy}: ${path}@${entry.version} differs from pnpm-lock.yaml`);
    }
    assert(count > 0, `${strategy}: no libp2p family packages were resolved`);
    console.log(`libp2p npm resolution: ${strategy}, ${count} package instances match the tested versions`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
