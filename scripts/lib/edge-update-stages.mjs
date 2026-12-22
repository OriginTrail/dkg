// SPDX-License-Identifier: Apache-2.0
import { accessSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runOwnedCommand } from '../testing/owned-process.mjs';
import { discoverPublishablePackages } from './release-policy.mjs';

const cli = '@origintrail-official/dkg';
const log = message => console.log('[edge-update] ' + message);

async function pack({ repo, root, run }) {
  accessSync(join(repo, 'packages/cli/dist/cli.js'));
  const packages = discoverPublishablePackages(repo);
  const artifacts = [];
  for (const pkg of packages) {
    const tarball = join(root, 'release-' + artifacts.length + '.tgz');
    await run('pnpm', ['pack', '--out', tarball], dirname(pkg.packageJsonPath));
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

export async function exerciseEdgeUpdate({ repo, root, url, env, signal }) {
  const prefix = env.NPM_CONFIG_PREFIX;
  const home = join(root, 'dkg-home');
  mkdirSync(home);
  const binary = join(prefix, 'bin/dkg');
  const client = { ...env, DKG_HOME: home, PATH: join(prefix, 'bin') + ':' + env.PATH };
  const run = (command, args, cwd = root) =>
    runOwnedCommand(command + ' ' + args[0], command, args, { cwd, env: client }, signal, 1_200_000);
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
  const verify = async (version, stage) => {
    const { stdout } = await run(binary, ['--version']);
    const actual = stdout.trim().split(/\r?\n/).at(-1);
    if (actual !== version) throw new Error(stage + ': expected ' + version + ', got ' + actual);
    log(stage + ': ' + actual);
  };
  await run('npm', ['install', '-g', cli + '@' + original.version]);
  await verify(original.version, 'initial install');
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    name: 'dkg-edge-update-test', nodeRole: 'edge', apiPort: 8901,
    autoUpdate: { enabled: false, source: 'npm' }, auth: { enabled: false },
  }));
  await run(binary, ['update', update.version]);
  const previous = readFileSync(join(home, 'previous-version'), 'utf8').trim();
  if (previous !== original.version) throw new Error('Unexpected previous-version: ' + previous);
  log('previous-version=' + previous);
  await verify(update.version, 'updated');
  await run(binary, ['rollback']);
  await verify(original.version, 'rolled back');
  log('PASS — Edge npm-only update + rollback round-trip');
}
