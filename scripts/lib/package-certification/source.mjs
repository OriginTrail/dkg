import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cliReleaseAssets, discoverPublishablePackages, findReleaseVersionMismatches } from '../release-policy.mjs';
import { run } from '../release-process.mjs';
import { CLI, PROFILE, BUILD_INPUTS, dependencies, digest, hash, readJson } from './bundle.mjs';

export async function expectedPolicy(rootDir, { commit, version, profile = PROFILE }) {
  assert.equal(profile, PROFILE, 'unsupported required profile');
  assert.deepEqual(findReleaseVersionMismatches(version, rootDir), [], 'source version mismatch');
  const packages = discoverPublishablePackages(rootDir).map(pkg => {
    const deps = dependencies(readJson(pkg.packageJsonPath));
    for (const fields of Object.values(deps)) for (const name of Object.keys(fields)) {
      if (fields[name] === 'workspace:*') fields[name] = version;
    }
    return { name: pkg.name, version: pkg.version, dependencies: deps };
  });
  assert.equal(new Set(packages.map(pkg => pkg.name)).size, packages.length, 'duplicate publishable package name');
  const { lockfileFamily, findLibp2pPinViolations } = await import('../libp2p-pins.mjs');
  const family = lockfileFamily(fs.readFileSync(path.join(rootDir, 'pnpm-lock.yaml'), 'utf8'));
  assert.deepEqual(findLibp2pPinViolations({ manifests: discoverPublishablePackages(rootDir).map(p => readJson(p.packageJsonPath)), lockFamily: family }), []);
  return {
    commit, version, profile, packages,
    sourceInputsDigest: digest(trackedSnapshot(rootDir)),
    inputHashes: Object.fromEntries(BUILD_INPUTS.map(name => [`inputs/${name}`, hash(fs.readFileSync(path.join(rootDir, name)))])),
    familyPolicy: Object.fromEntries([...family.versions].sort().map(([name, versions]) => [name, [...versions][0]])),
    requiredAssets: {
      [CLI]: [...cliReleaseAssets(rootDir), 'scripts/bundle-markitdown-binaries.mjs', 'dist/cli.js'],
      '@origintrail-official/dkg-node-ui': ['dist/index.js', 'dist-ui/index.html'],
    },
  };
}
// The policy of a package set that expectedPolicy has already checked, given its
// digest. The job that stages from CI installs nothing, so it cannot read the
// lockfile (that takes the yaml package). The digest covers the whole manifest,
// and so every tarball in it, and each verification compares it again.
export function pinnedPolicy(bundle, { commit, version, profile = PROFILE, packageSetDigest }) {
  assert.match(packageSetDigest ?? '', /^[a-f0-9]{64}$/, 'the digest of the checked package set is required');
  const manifest = readJson(path.join(bundle, 'manifest.json'));
  assert.equal(manifest.packageSetDigest, packageSetDigest, 'not the package set that was checked');
  return {
    commit, version, profile, packageSetDigest, packages: manifest.expectedPackages,
    sourceInputsDigest: manifest.source.sourceInputsDigest,
    inputHashes: Object.fromEntries(manifest.inputs.map(input => [input.path, input.sha256])),
    familyPolicy: manifest.familyPolicy, requiredAssets: manifest.requiredAssets,
  };
}
export function trackedSnapshot(rootDir) {
  const files = run('git', ['ls-files', '-z'], { cwd: rootDir }).split('\0').filter(Boolean);
  return Object.fromEntries(files.map(file => [file, hash(fs.readFileSync(path.join(rootDir, file)))]));
}
export function requireCleanSource(rootDir) {
  assert.equal(run('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: rootDir }), '', 'certification requires clean tracked source');
  const commit = run('git', ['rev-parse', 'HEAD'], { cwd: rootDir });
  const algorithm = run('git', ['rev-parse', '--show-object-format'], { cwd: rootDir });
  assert.ok(['sha1', 'sha256'].includes(algorithm), 'unsupported Git object format');
  const entries = run('git', ['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: rootDir }).split('\0').filter(Boolean);
  const committed = entries.map(entry => {
    const separator = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, separator).split(' ');
    const name = entry.slice(separator + 1), file = path.join(rootDir, name);
    assert.equal(type, 'blob', `unsupported source entry: ${name}`);
    const stat = fs.lstatSync(file);
    assert.ok(mode === '120000' ? stat.isSymbolicLink() : ['100644', '100755'].includes(mode) && stat.isFile(), `source file type differs from commit: ${name}`);
    const bytes = mode === '120000' ? fs.readlinkSync(file, { encoding: 'buffer' }) : fs.readFileSync(file);
    // Git blob identity hashes the header and raw bytes. It does not consult
    // index stat caches, assume-unchanged/skip-worktree flags, or content filters.
    const actual = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(actual, oid, `tracked contents differ from claimed commit: ${name}`);
    return name;
  });
  const indexed = run('git', ['ls-files', '-z'], { cwd: rootDir }).split('\0').filter(Boolean);
  assert.deepEqual(indexed.sort(), committed.sort(), 'tracked source inventory differs from commit');
  return commit;
}
