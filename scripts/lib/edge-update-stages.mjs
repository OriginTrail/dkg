// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { packWorkspacePackage } from './pack-workspace-package.mjs';
import { accessSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownProcessGroup } from '../testing/owned-process.mjs';
import { discoverPublishablePackages } from './release-policy.mjs';

const cli = '@origintrail-official/dkg';
const log = message => console.log('[edge-update] ' + message);

async function pack({ repo, root, run }) {
  accessSync(join(repo, 'packages/cli/dist/cli.js'));
  const packages = discoverPublishablePackages(repo);
  const artifacts = [];
  for (const pkg of packages) {
    const destination = join(root, 'release-' + artifacts.length);
    mkdirSync(destination);
    const tarball = await packWorkspacePackage(pkg, destination, run);
    artifacts.push({ ...pkg, tarball, tag: 'latest' });
  }
  const original = artifacts.find(pkg => pkg.name === cli);
  if (!original) throw new Error('Missing release package ' + cli);
  // Derive the test release from the packed CLI, retaining resolved workspace dependencies.
  const extracted = join(root, 'cli-v2');
  mkdirSync(extracted);
  await run('tar', ['-xzf', original.tarball, '-C', extracted]);
  const packageJsonPath = join(extracted, 'package/package.json');
  const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const update = { name: cli, packageJsonPath, version: original.version + '-edge-update-test.1',
    tarball: join(root, 'edge-update.tgz'), tag: 'edge-update-test' };
  writeFileSync(packageJsonPath, JSON.stringify({ ...manifest, version: update.version }, null, 2) + '\n');
  await run('tar', ['-czf', update.tarball, '-C', extracted, 'package']);
  artifacts.push(update);
  return { artifacts, original, update };
}

export function runStage(command, args, { cwd, env, signal, timeoutMs = 1_200_000 }) {
  signal.throwIfAborted();
  const child = spawn(command, args, { detached: true, cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return ownProcessGroup(child, { label: command + ' ' + args[0] }).waitForExit(timeoutMs, signal);
}

export async function exerciseEdgeUpdate({ repo, root, url, env, signal }) {
  const home = env.DKG_HOME;
  const binary = join(env.NPM_CONFIG_PREFIX, 'bin/dkg');
  const run = (command, args, cwd = root) => runStage(command, args, { cwd, env, signal });
  log('scratch root: ' + root);
  log('verdaccio ready at ' + url);
  const { artifacts, original, update } = await pack({ repo, root, run });
  log('publishing ' + artifacts.length + ' tarballs');
  for (const { tarball, tag } of artifacts) {
    await run('npm', ['publish', '--registry', url, tarball, '--tag', tag]);
  }
  const response = await fetch(url + cli.replace('/', '%2F'), { signal });
  if (!response.ok) throw new Error('Reading CLI metadata failed: ' + response.status);
  const metadata = await response.json();
  for (const { tag, version } of [original, update]) {
    if (metadata['dist-tags']?.[tag] !== version || !metadata.versions?.[version]) {
      throw new Error('Missing CLI release ' + version + ' at ' + tag);
    }
  }
  log('verdaccio knows CLI v1 + v2');
  const stages = [];
  const verify = async (id, version, stage, suffix = '') => {
    const { stdout } = await run(binary, ['--version']);
    const actual = stdout.trim().split(/\r?\n/).at(-1);
    if (actual !== version) throw new Error(stage + ': expected ' + version + ', got ' + actual);
    log(stage + actual + suffix);
    stages.push({ stage: id, version: actual });
  };
  await run('npm', ['install', '-g', cli + '@' + original.version]);
  await verify('installed', original.version, 'v1 installed and reports version ');
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    name: 'dkg-edge-update-test', nodeRole: 'edge', apiPort: 8901,
    autoUpdate: { enabled: false, source: 'npm' }, auth: { enabled: false },
  }));
  await run(binary, ['update', update.version]);
  const previous = readFileSync(join(home, 'previous-version'), 'utf8').trim();
  if (previous !== original.version) throw new Error('Unexpected previous-version: ' + previous);
  stages.push({ stage: 'previous', version: previous });
  log('previous-version=' + previous + ' (matches v1)');
  await verify('upgraded', update.version, 'binary now reports ');
  await run(binary, ['rollback']);
  await verify('rolledBack', original.version, 'binary back to ', ' after rollback — round-trip complete');
  return { target: update.version, stages };
}
