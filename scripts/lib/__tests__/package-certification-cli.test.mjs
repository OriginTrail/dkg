import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { expectedPolicy, pinnedPolicy } from '../package-certification/source.mjs';
import { BUILD_INPUTS, CLI, PROFILE } from '../package-certification/bundle.mjs';
import { fixture } from './package-certification-fixture.mjs';
import { fixture as evidenceFixture } from './release-evidence-fixture.mjs';
import { installGithubFixture } from './github-evidence-fixture.mjs';
import { npmShim } from './npm-stage-fixture.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
async function cliFixture(t, mode) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'candidate'), bin = path.join(root, 'bin');
  fs.mkdirSync(source); fs.mkdirSync(bin);
  const tracked = [];
  const write = (name, bytes) => {
    const target = path.join(source, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes); tracked.push(name);
  };
  for (const name of [
    'scripts/release-packages.mjs', 'scripts/copy-cli-runtime-assets.mjs',
    'scripts/lib/release-policy.mjs', 'scripts/lib/release-process.mjs', 'scripts/lib/build-info.mjs',
    'scripts/lib/release-evidence.mjs', 'scripts/lib/release-evidence-qualification.mjs', 'scripts/ci/nightly-profile-results.mjs',
    'scripts/ci/resolve-ci-profile.mjs', 'scripts/lib/playwright-executions.mjs',
    'scripts/lib/libp2p-pins.mjs', 'scripts/lib/package-certification/source.mjs',
    'scripts/lib/package-certification/bundle.mjs', 'scripts/lib/package-certification/publish.mjs',
    'scripts/lib/package-certification/stage.mjs', 'scripts/lib/package-certification/stage-trusted.mjs',
    'scripts/lib/package-certification/certified-run.mjs',
    'packages/cli/blazegraph-image-metadata.cjs', 'packages/storage/blazegraph-namespace-contract.cjs',
    'blazegraph-image.json',
  ]) write(name, fs.readFileSync(path.join(repository, name)));
  fs.symlinkSync(path.join(repository, 'node_modules'), path.join(source, 'node_modules'), 'dir');
  const commit = 'a'.repeat(40), version = '10.0.25', core = '@origintrail-official/dkg-core';
  for (const name of BUILD_INPUTS) write(name, name === 'package.json'
    ? JSON.stringify({ name: 'candidate', private: true, version })
    : name === 'pnpm-lock.yaml' ? 'packages:\n  libp2p@3.5.1: {}\nsnapshots: {}\n' : 'fixture');
  write('packages/cli/package.json', JSON.stringify({ name: CLI, version, dependencies: { [core]: 'workspace:*' } }));
  write('packages/core/package.json', JSON.stringify({ name: core, version, dependencies: { libp2p: '3.5.1' } }));
  write('network/test.json', '{}'); write('project.json', '{}');
  const tag = `v${version}`, object = 'c'.repeat(40);
  const gitResults = {
    'status --porcelain --untracked-files=no': '', 'rev-parse HEAD': commit,
    'rev-parse --show-object-format': 'sha1',
    [`rev-parse ${commit}^{tree}`]: 'e'.repeat(40),
    [`ls-tree -r -z --full-tree ${commit}`]: [...new Set(tracked)].sort().map(name => {
      const bytes = fs.readFileSync(path.join(source, name));
      const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return `100644 blob ${oid}\t${name}\0`;
    }).join(''),
    'ls-files -z': [...new Set(tracked)].sort().join('\0') + '\0',
    [`rev-parse --verify refs/tags/${tag}`]: object,
    [`cat-file -t refs/tags/${tag}`]: 'tag',
    [`cat-file tag refs/tags/${tag}`]: '-----BEGIN SSH SIGNATURE-----',
    [`merge-base --is-ancestor ${tag}^{commit} origin/main`]: '',
    [`ls-remote origin refs/tags/${tag}`]: `${object}\trefs/tags/${tag}`,
    [`rev-parse ${tag}^{commit}`]: commit,
    [`fetch --force --no-tags origin refs/tags/${tag}:refs/tags/${tag}`]: '',
  };
  const shim = (name, code) => {
    const script = path.join(bin, `${name}.cjs`);
    fs.writeFileSync(script, code);
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  };
  shim('git', `const results = ${JSON.stringify(gitResults)};
const key = process.argv.slice(2).join(' ');
if (!(key in results)) throw new Error('unexpected git call: ' + key);
process.stdout.write(results[key]);`);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const previousPath = process.env.PATH;
  let expected;
  try {
    process.env.PATH = env.PATH;
    expected = await expectedPolicy(source, { commit, version, profile: PROFILE });
  } finally { process.env.PATH = previousPath; }
  const f = fixture(t, { expected, inputRoot: source });
  const calls = path.join(root, 'npm-calls.jsonl');
  const integrity = Object.fromEntries(f.manifest.packages.map(pkg => [`${pkg.name}@${pkg.version}`, pkg.integrity]));
  shim('npm', `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] === 'dist-tag' && args[1] === 'ls') {
  process.stdout.write(${JSON.stringify(mode)} === 'staged' ? 'latest: 10.0.24\\n' : 'canary: ${version}\\nlatest: 10.0.24\\n'); process.exit(0);
}
if (args[0] === '--version') { process.stdout.write('11.21.3\\n'); process.exit(0); }
if (args[0] === 'stage' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
if (args[0] !== 'view') process.exit(91);
if (${JSON.stringify(mode)} !== 'promote') {
  process.stdout.write(JSON.stringify({ error: { code: 'E404' } })); process.exitCode = 1;
} else process.stdout.write(JSON.stringify({ integrity: ${JSON.stringify(integrity)}[args[1]] }));`);
  return { ...f, source, env, calls, tag, bin, shim };
}

for (const mode of ['publish-prepared', 'promote']) for (const mismatch of [false, true]) {
  test(`${mode} CLI ${mismatch ? 'rejects the wrong candidate before registry access' : mode === 'promote' ? 'requires release evidence even for dry-run' : 'forwards dry-run through real policy and registry reads'}`, async t => {
    const f = await cliFixture(t, mode);
    const result = spawnSync(process.execPath, [path.join(f.source, 'scripts/release-packages.mjs'), mode,
      '--bundle', f.bundle, '--certificate', f.receiptFile,
      '--commit', mismatch ? 'b'.repeat(40) : f.expected.commit,
      '--version', f.expected.version, '--profile', PROFILE, '--tag', f.tag,
      ...(mode === 'promote' ? ['--tags', 'testnet,mainnet'] : ['--dist-tag', 'canary']), '--dry-run',
    ], { cwd: f.source, env: f.env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, mismatch || mode === 'promote' ? 1 : 0, result.stderr);
    const calls = fs.existsSync(f.calls) ? fs.readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
    assert.equal(calls.length, mismatch || mode === 'promote' ? 0 : f.manifest.packages.length);
    assert.ok(calls.every(args => args[0] === 'view'), 'dry-run must never publish or change dist-tags');
    if (mismatch) assert.match(result.stderr, /intended candidate checkout/);
    else if (mode === 'promote') assert.match(result.stderr, /release decision file is required/);
    else {
      const progress = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
      assert.equal(progress.dryRun, true);
      assert.deepEqual(progress.completed, []);
      assert.equal(progress.planned.length, f.manifest.packages.length * (mode === 'promote' ? 2 : 1));
    }
  });
}

test('publish-prepared --staged dry-run reads what npm holds and stages nothing; a tag nodes update from is refused', async t => {
  const f = await cliFixture(t, 'staged');
  const command = channel => spawnSync(process.execPath, [path.join(f.source, 'scripts/release-packages.mjs'), 'publish-prepared',
    '--bundle', f.bundle, '--certificate', f.receiptFile, '--commit', f.expected.commit, '--version', f.expected.version,
    '--profile', PROFILE, '--tag', f.tag, '--dist-tag', channel, '--staged', '--dry-run',
  ], { cwd: f.source, env: f.env, encoding: 'utf8', timeout: 30_000 });
  const result = command('canary');
  assert.equal(result.status, 0, result.stderr);
  const progress = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.deepEqual([progress.staged, progress.dryRun, progress.status, progress.completed, progress.planned.length], [true, true, 'planned', [], f.manifest.packages.length]);
  const calls = fs.readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.filter(args => args[0] === 'stage').map(args => args[1]), Array(f.manifest.packages.length).fill('list'));
  assert.ok(calls.every(args => ['view', '--version', 'stage'].includes(args[0]) || (args[0] === 'dist-tag' && args[1] === 'ls')), JSON.stringify(calls));
  const refused = command('mainnet');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /cannot carry the mainnet tag: nodes update from it/);
  assert.equal(fs.readFileSync(f.calls, 'utf8').trim().split('\n').length, calls.length, 'the refusal reads nothing');
});

for (const withNightly of [true, false]) test(`promotion dry-run verifies default GitHub acquisition and complete candidate evidence before planning tags${withNightly ? '' : ', with no nightly run'}`, async t => {
  const f = await cliFixture(t, 'promote');
  const { commit, version, sourceInputsDigest } = f.expected;
  const evidence = evidenceFixture(t, { expected: { commit, version, sourceInputsDigest }, manifest: f.manifest, tree: 'e'.repeat(40) });
  if (!withNightly) delete evidence.decision.nightly;
  evidence.write('decision.json', evidence.decision);
  const gh = installGithubFixture(f.bin, {
    latestAttempt: 1, candidateCommit: commit,
    artifacts: withNightly ? { 'OriginTrail/dkg/123/nightly-profile-summary': JSON.stringify(evidence.nightly) } : {},
    pages: withNightly ? [[{ id: 122, run_attempt: 1 }], [{ id: 123, run_attempt: 1 }]] : [[{ id: 122, run_attempt: 1 }]],
    runs: { '122/1': evidence.options.readRun(122, 1), '123/1': evidence.options.readRun(123, 1) },
  });
  const result = spawnSync(process.execPath, [path.join(f.source, 'scripts/release-packages.mjs'), 'promote',
    '--bundle', f.bundle, '--certificate', f.receiptFile, '--evidence', evidence.options.evidenceFile,
    '--commit', commit, '--version', version, '--profile', PROFILE, '--tag', f.tag,
    '--tags', 'testnet,mainnet', '--dry-run',
  ], { cwd: f.source, env: f.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const progress = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.equal(progress.dryRun, true);
  assert.equal(progress.planned.length, f.manifest.packages.length * 2);
  assert.deepEqual(progress.completed, []);
  const calls = fs.readFileSync(f.calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, f.manifest.packages.length * 2);
  assert.ok(calls.every(args => args[0] === 'view' || (args[0] === 'dist-tag' && args[1] === 'ls')));
  const githubCalls = fs.readFileSync(gh.calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(githubCalls.some(args => args[0] === 'run' && args[1] === 'download'), withNightly);
  assert.equal(result.stdout.includes('Release evidence names no nightly run'), !withNightly, result.stdout);
});

// The `run` steps of the staging workflow, as GitHub runs them, with git, gh,
// npm and pnpm stubbed. `values` are the expressions their environment uses.
const STAGING = parse(fs.readFileSync(path.join(repository, '.github/workflows/stage-npm-packages.yml'), 'utf8'));
function runJob(f, job, { env, values }) {
  for (const step of STAGING.jobs[job].steps.filter(({ run, if: condition }) => run && !condition)) {
    const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([name, value]) => {
      assert.ok(value in values, `unexpected expression in "${step.name}": ${value}`);
      return [name, values[value]];
    }));
    const { status, stdout, stderr } = spawnSync('bash', ['-e', '-c', step.run], { cwd: f.source, env: { ...f.env, TAG: f.tag, ...env, ...stepEnv }, encoding: 'utf8', timeout: 60_000 });
    if (status !== 0) return { failed: step.name, stdout, stderr };
  }
  return {};
}
// A candidate whose packages run 7 certified, and folders like the runner's.
async function stagingFixture(t, { verification = { verified: true, reason: 'valid' } } = {}) {
  const f = await cliFixture(t, 'staged'), npm = npmShim(f), { commit } = f.expected;
  const artifact = path.join(f.root, 'artifact'), name = `installed-packages-${commit}-7-1`, ghCalls = path.join(f.root, 'gh-calls.jsonl');
  fs.cpSync(f.bundle, path.join(artifact, 'package-set'), { recursive: true });
  fs.cpSync(f.attempt, path.join(artifact, 'package-attempt'), { recursive: true });
  const run = { id: 7, run_attempt: 1, event: 'workflow_dispatch', head_sha: commit, head_repository: { full_name: 'OriginTrail/dkg' }, status: 'completed', conclusion: 'success', html_url: 'https://github.com/OriginTrail/dkg/actions/runs/7' };
  const answers = {
    [`repos/OriginTrail/dkg/git/tags/${'c'.repeat(40)}`]: { tag: f.tag, verification },
    [`repos/OriginTrail/dkg/actions/workflows/package-certification.yml/runs -f head_sha=${commit} -f per_page=100`]: { workflow_runs: [run] },
    [`repos/OriginTrail/dkg/actions/runs/7/artifacts -f name=${name}`]: { artifacts: [{ name, expired: false }] },
  };
  f.shim('gh', `const fs = require('node:fs'), args = process.argv.slice(2), answers = ${JSON.stringify(answers)};
fs.appendFileSync(${JSON.stringify(ghCalls)}, JSON.stringify([args, process.env.GH_TOKEN]) + '\\n');
const key = args.slice(3).join(' ');
if (args.slice(0, 3).join(' ') === 'api -X GET' && key in answers) process.stdout.write(JSON.stringify(answers[key]));
else if (args.slice(0, 8).join(' ') === ${JSON.stringify(`run download 7 --repo OriginTrail/dkg --name ${name} --dir`)}) fs.cpSync(${JSON.stringify(artifact)}, args[8], { recursive: true });
else throw new Error('unexpected gh call: ' + args.join(' '));`);
  f.shim('pnpm', `require('node:fs').appendFileSync(${JSON.stringify(path.join(f.root, 'pnpm-calls'))}, process.argv.slice(2).join(' ') + '\\n');`);
  f.shim('jq', `const [flags, filter, file] = process.argv.slice(2);
const value = JSON.parse(require('node:fs').readFileSync(file, 'utf8'))[filter.slice(1)];
if (flags !== '-er' || value === undefined) process.exit(1);
console.log(value);`);
  f.env.PATH = `${npm.bin}${path.delimiter}${f.env.PATH}`;
  const folder = job => {
    const temp = path.join(f.root, job), at = file => path.join(temp, file);
    fs.mkdirSync(temp);
    for (const file of ['output', 'summary']) fs.writeFileSync(at(file), '');
    return { temp, env: { RUNNER_TEMP: temp, GITHUB_OUTPUT: at('output'), GITHUB_STEP_SUMMARY: at('summary') }, read: file => fs.readFileSync(at(file), 'utf8') };
  };
  return { ...f, npm, folder, ghCalls: () => fs.readFileSync(ghCalls, 'utf8').trim().split('\n').map(JSON.parse), pnpmCalls: () => fs.readFileSync(path.join(f.root, 'pnpm-calls'), 'utf8').trim().split('\n') };
}
const values = { '${{ github.token }}': 'github-token', '${{ inputs.certification-run }}': '' };

test('the staging workflow checks and stages the certified packages, and verify-staged compares what npm holds', async t => {
  const f = await stagingFixture(t), [cli, core] = f.manifest.packages, digest = f.manifest.packageSetDigest;
  // verify: everything but the staging.
  const verify = f.folder('verify');
  assert.deepEqual(runJob(f, 'verify', { env: verify.env, values }), {});
  assert.deepEqual([verify.read('output'), verify.read('summary')], [`package-set=${digest}\n`, '']);
  assert.deepEqual(f.pnpmCalls(), ['install --frozen-lockfile --ignore-scripts --filter dkg-v10']);
  assert.ok(f.ghCalls().every(([, token]) => token === 'github-token'));
  assert.deepEqual(f.npm.recorded().filter(({ args }) => args[0] === 'stage'), [], 'verify asks npm for nothing but reads');
  // stage: another machine, with nothing installed, which gets the digest from verify.
  const stage = f.folder('stage');
  fs.unlinkSync(path.join(f.source, 'node_modules'));
  const oidc = ['https://token.example/request', 'request-token'];
  assert.deepEqual(runJob(f, 'stage', { env: { ...stage.env, ACTIONS_ID_TOKEN_REQUEST_URL: oidc[0], ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidc[1] }, values: { ...values, '${{ needs.verify.outputs.package-set }}': digest } }), {});
  assert.deepEqual(f.npm.recorded().filter(({ args }) => args[1] === 'publish' && !args.includes('--dry-run')).map(({ args, oidc: given }) => [args, given]),
    [core, cli].map(pkg => [['stage', 'publish', path.join(stage.temp, 'certified/package-set', pkg.tarball), '--access', 'public', '--tag', 'canary', '--json'], oidc]));
  // The summary page lists what to approve, as preformatted text.
  const summary = stage.read('summary').trimEnd().split('\n');
  assert.ok(summary.every(line => line.startsWith('    ')), summary.join('\n'));
  assert.ok(summary.some(line => line.includes(`2 of 2 packages of package set ${digest} are staged with the canary tag`)), summary.join('\n'));
  // The maintainer's check, with the packages of the release decision.
  fs.symlinkSync(path.join(repository, 'node_modules'), path.join(f.source, 'node_modules'), 'dir');
  const verifyStaged = () => spawnSync(process.execPath, [path.join(f.source, 'scripts/release-packages.mjs'), 'verify-staged', '--bundle', f.bundle, '--certificate', f.receiptFile,
    '--commit', f.expected.commit, '--version', f.expected.version, '--profile', PROFILE, '--tag', f.tag], { cwd: f.source, env: f.env, encoding: 'utf8', timeout: 60_000 });
  const checked = verifyStaged();
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^2 staged versions with the canary tag await approval; npm holds the certified tarball of each:$/m);
  const [copy] = fs.readdirSync(f.npm.state).filter(name => name.endsWith('.tgz'));
  const bytes = fs.readFileSync(path.join(f.npm.state, copy));
  fs.appendFileSync(path.join(f.npm.state, copy), 'changed in the registry');
  const changed = verifyStaged();
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /is not the certified tarball\. Do not approve it/);
  fs.writeFileSync(path.join(f.npm.state, copy), bytes);
  f.npm.configure({ approved: true });
  assert.match(verifyStaged().stdout, new RegExp(`^Every package is published at ${f.expected.version} with the certified bytes$`, 'm'));
});

test('the staging workflow stops at a tag GitHub does not verify, a run that certified nothing, or another package set', async t => {
  const unsigned = await stagingFixture(t, { verification: { verified: false, reason: 'unknown_key' } });
  const refused = runJob(unsigned, 'verify', { env: unsigned.folder('verify').env, values });
  assert.equal(refused.failed, 'Check the signed tag');
  assert.match(refused.stderr, /GitHub does not verify the signature of v10\.0\.25 \(unknown_key\)/);
  assert.equal(unsigned.ghCalls().length, 1, 'nothing is looked up or downloaded');
  const f = await stagingFixture(t);
  const other = runJob(f, 'verify', { env: f.folder('verify').env, values: { ...values, '${{ inputs.certification-run }}': '8' } });
  assert.equal(other.failed, 'Fetch the packages certified for the tagged commit');
  assert.match(other.stderr, /Run 8 is no certification run/);
  for (const [job, digest] of [['other-set', '0'.repeat(64)], ['no-set', '']]) {
    const result = runJob(f, 'stage', { env: { ...f.folder(job).env, ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'token' }, values: { ...values, '${{ needs.verify.outputs.package-set }}': digest } });
    assert.equal(result.failed, 'Stage them with the dist-tag canary');
    assert.match(result.stderr, digest ? /not the package set that was checked/ : /Missing required --package-set/);
  }
  assert.throws(() => f.npm.recorded(), { code: 'ENOENT' }, 'npm is never called');
});

test('the policy taken from a checked package set is the one its source gives', async t => {
  const f = await cliFixture(t, 'staged'), { commit, version } = f.expected, { packageSetDigest } = f.manifest;
  assert.deepEqual(pinnedPolicy(f.bundle, { commit, version, packageSetDigest }), { ...f.expected, packageSetDigest });
  for (const digest of [undefined, '', '0'.repeat(63)]) assert.throws(() => pinnedPolicy(f.bundle, { commit, version, packageSetDigest: digest }), /digest of the checked package set is required/);
  assert.throws(() => pinnedPolicy(f.bundle, { commit, version, packageSetDigest: '0'.repeat(64) }), /not the package set that was checked/);
});
