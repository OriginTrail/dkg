import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { preparedRelease } from '../package-certification/publish.mjs';
import { NODE_CHANNELS, STAGE_NODE, STAGE_NPM } from '../package-certification/stage.mjs';
import { hash } from '../package-certification/bundle.mjs';
import { fixture, releaseGitFixture } from './package-certification-fixture.mjs';

const SECRET = '135791';
// npm and the registry, faked. A staged copy holds bytes; `approve` publishes
// staged copies with their tag, as an approval on npmjs.com does. `fail` picks
// an npm error code by step and package, and `serve` what a download returns.
function fakeRegistry(f, { npmVersion = '11.21.3', node = '22.14.0' } = {}) {
  const registry = {
    staged: new Map(), published: new Map(), tags: new Map(), calls: [],
    fail: () => undefined, serve: bytes => bytes,
  };
  const failIf = (step, pkg) => {
    const code = registry.fail(step, pkg);
    // Like an npm wrapper's error, this one carries npm's arguments.
    if (code) throw Object.assign(new Error(`npm stage ${step} --otp=${SECRET} failed`), { code });
  };
  registry.stageCopy = (pkg, { tag = 'canary', bytes = fs.readFileSync(path.join(f.bundle, pkg.tarball)), status = 'awaiting_approval', version = pkg.version } = {}) => {
    const id = randomUUID();
    registry.staged.set(id, { id, packageName: pkg.name, version, tag, status, createdAt: '2026-12-08T10:00:00.000Z', bytes });
    return id;
  };
  registry.approve = (names = [...registry.staged.values()].map(item => item.packageName)) => {
    for (const item of [...registry.staged.values()].filter(item => names.includes(item.packageName))) {
      registry.staged.delete(item.id);
      registry.published.set(item.packageName, { integrity: `sha512-${hash(item.bytes, 'sha512', 'base64')}` });
      registry.tags.set(item.packageName, { ...registry.tags.get(item.packageName), [item.tag]: item.version });
    }
  };
  registry.readDist = pkg => registry.published.get(pkg.name) ?? null;
  registry.readTags = pkg => ({ ...registry.tags.get(pkg.name) });
  registry.npm = {
    node,
    version: async () => { registry.calls.push(['version']); return npmVersion; },
    list: async pkg => {
      registry.calls.push(['list', pkg.name]);
      failIf('list', pkg);
      return [...registry.staged.values()].filter(item => item.packageName === pkg.name).map(({ bytes: _bytes, ...item }) => item);
    },
    stage: async (pkg, tarball, channel) => {
      registry.calls.push(['stage', pkg.name, tarball, channel]);
      failIf('stage', pkg);
      return registry.stageCopy(pkg, { tag: channel, bytes: fs.readFileSync(tarball), status: 'validating' });
    },
    download: async (id, directory) => {
      registry.calls.push(['download', id]);
      failIf('download');
      fs.writeFileSync(path.join(directory, `${id}.tgz`), registry.serve(registry.staged.get(id).bytes));
    },
  };
  return registry;
}
function options(f, registry, extra = {}) {
  return {
    mode: 'publish', staged: true, bundle: f.bundle, receiptFile: f.receiptFile, expected: f.expected, tags: ['canary'],
    ...releaseGitFixture(f.expected), readDist: registry.readDist, readTags: registry.readTags, stager: registry.npm,
    otp: SECRET, askOtp: null, log: () => {}, ...extra,
  };
}
const failure = promise => promise.then(() => assert.fail('the staged run went through'), error => error);
const steps = registry => registry.calls.map(([step]) => step);
const sha1 = (f, pkg) => hash(fs.readFileSync(path.join(f.bundle, pkg.tarball)), 'sha1');

test('staging puts every package in the registry in dependency order, checks each staged copy, and lists one batch', async t => {
  const f = fixture(t), registry = fakeRegistry(f), lines = [], [cli, core] = f.manifest.packages;
  const progress = await preparedRelease(options(f, registry, { log: line => lines.push(line) }));
  assert.deepEqual(registry.calls.filter(([step]) => step === 'stage').map(call => call.slice(1)),
    [core, cli].map(pkg => [pkg.name, path.join(f.bundle, pkg.tarball), 'canary']));
  // Each staged copy is downloaded and compared right after it is staged.
  assert.deepEqual(steps(registry), ['version', 'list', 'list', 'stage', 'download', 'stage', 'download']);
  assert.equal(progress.status, 'awaiting-approval');
  assert.deepEqual(progress.completed, [core, cli].map(pkg => ({ package: pkg.name, tag: 'canary' })));
  assert.deepEqual(progress.completed, progress.planned);
  assert.deepEqual(progress.awaitingApproval.map(({ package: name, version, tag, stageId, shasum }) => [name, version, tag, stageId, shasum]),
    [core, cli].map((pkg, i) => [pkg.name, pkg.version, 'canary', [...registry.staged.keys()][i], sha1(f, pkg)]));
  assert.deepEqual([progress.reused, progress.processing, progress.stranded], [[], [], []]);
  assert.equal(registry.published.size, 0, 'staging publishes nothing');
  assert.ok(lines.some(line => line.includes('Add to batch') && line.includes('Approve (2)')), lines.join('\n'));
  assert.ok(lines.includes(`  ${core.name}@${core.version}  stage ${progress.awaitingApproval[0].stageId}  shasum ${sha1(f, core)}`), lines.join('\n'));
});

test('after the batch is approved, the same command confirms the publication and stages nothing', async t => {
  const f = fixture(t), registry = fakeRegistry(f), lines = [];
  await preparedRelease(options(f, registry));
  registry.approve();
  registry.calls.length = 0;
  const progress = await preparedRelease(options(f, registry, { log: line => lines.push(line) }));
  assert.equal(progress.status, 'published');
  assert.deepEqual(progress.reused, f.manifest.packages.map(pkg => pkg.name));
  assert.deepEqual([progress.planned, progress.completed, progress.awaitingApproval, progress.stranded], [[], [], [], []]);
  assert.deepEqual(steps(registry), ['version']);
  assert.ok(lines.includes(`Every package is published at ${f.expected.version} with the certified bytes`), lines.join('\n'));
  for (const pkg of f.manifest.packages) assert.deepEqual(registry.tags.get(pkg.name), { canary: pkg.version });
});

test('after a partial approval, published versions are reused, staged ones checked again, and an exposed consumer is named', async t => {
  const f = fixture(t), registry = fakeRegistry(f), lines = [], [cli, core] = f.manifest.packages, version = f.expected.version;
  await preparedRelease(options(f, registry));
  registry.approve([cli.name]);
  registry.calls.length = 0;
  const progress = await preparedRelease(options(f, registry, { log: line => lines.push(line) }));
  assert.equal(progress.status, 'awaiting-approval');
  assert.deepEqual([progress.reused, progress.completed], [[cli.name], []]);
  assert.deepEqual(progress.awaitingApproval.map(item => item.package), [core.name]);
  assert.deepEqual(progress.stranded, [{ package: cli.name, dependency: core.name }]);
  assert.deepEqual(steps(registry), ['version', 'list', 'download']);
  assert.ok(lines.includes(`${cli.name}@${version} is published, but its dependency ${core.name}@${version} is not: installs of ${cli.name}@${version} fail until it is`), lines.join('\n'));
  assert.ok(lines.some(line => line.includes('Approve (1)')), lines.join('\n'));
});

test("a run that stops partway names what it staged but never npm's text, and the next run stages only the rest", async t => {
  const f = fixture(t), registry = fakeRegistry(f), [cli, core] = f.manifest.packages;
  registry.fail = (step, pkg) => (step === 'stage' && pkg.name === cli.name ? 'E500' : undefined);
  const error = await failure(preparedRelease(options(f, registry)));
  assert.match(error.message, new RegExp(`^Staging stopped: npm could not stage ${cli.name}@${cli.version} \\(E500\\)\\. Staged in this run: .*Run the same command again`));
  assert.deepEqual(error.progress.completed, [{ package: core.name, tag: 'canary' }]);
  for (const text of [error.message, error.stack, JSON.stringify(error.progress)]) assert.ok(!text.includes(SECRET), text);
  registry.fail = () => undefined;
  registry.calls.length = 0;
  const progress = await preparedRelease(options(f, registry));
  // The copy staged before is downloaded and compared again before anything is staged.
  assert.deepEqual(steps(registry), ['version', 'list', 'download', 'list', 'stage', 'download']);
  assert.deepEqual(progress.completed, [{ package: cli.name, tag: 'canary' }]);
  assert.deepEqual(progress.awaitingApproval.map(item => item.package), [core.name, cli.name]);
});

test('a staged copy that is not the certified tarball is refused before anything is staged', async t => {
  const f = fixture(t), registry = fakeRegistry(f), [, core] = f.manifest.packages;
  const id = registry.stageCopy(core, { bytes: Buffer.from('not the certified tarball') });
  const error = await failure(preparedRelease(options(f, registry)));
  assert.equal(error.message, `The staged ${core.name}@${core.version} (${id}) is not the certified tarball. Do not approve it: reject it on npmjs.com (or with npm stage reject ${id}), then run the same command again`);
  assert.deepEqual(steps(registry), ['version', 'list', 'download']);
});

test('a copy staged with another tag is refused, since npm keeps the tag a version was staged with', async t => {
  const f = fixture(t), registry = fakeRegistry(f), [, core] = f.manifest.packages;
  registry.stageCopy(core, { tag: 'rc' });
  await assert.rejects(preparedRelease(options(f, registry)), new RegExp(`${core.name}@${core.version} is staged with the tag rc, not canary, and a staged version keeps its tag: reject it`));
  assert.ok(!steps(registry).includes('stage'));
});

test('bytes that differ once staged stop the run before the next package is staged', async t => {
  const f = fixture(t), [, core] = f.manifest.packages;
  // Other bytes, then the certified bytes with one byte changed: same size,
  // other digests.
  const changes = [() => Buffer.from('changed in the registry'), bytes => {
    const changed = Buffer.from(bytes);
    changed[changed.length >> 1] ^= 0xff;
    return changed;
  }];
  for (const serve of changes) {
    const registry = fakeRegistry(f);
    registry.serve = serve;
    const error = await failure(preparedRelease(options(f, registry)));
    assert.match(error.message, new RegExp(`^Staging stopped: The staged ${core.name}@${core.version} \\(.*\\) is not the certified tarball\\. Do not approve it`));
    assert.deepEqual(error.progress.completed, [{ package: core.name, tag: 'canary' }]);
    assert.deepEqual(steps(registry), ['version', 'list', 'list', 'stage', 'download']);
  }
});

test('tags nodes update from are refused before any read', async t => {
  const f = fixture(t), registry = fakeRegistry(f);
  for (const channel of NODE_CHANNELS) {
    let reads = 0;
    await assert.rejects(preparedRelease(options(f, registry, { tags: [channel], readDist: () => { reads++; return null; } })),
      new RegExp(`cannot carry the ${channel} tag: nodes update from it.*move ${channel} with release:promote`));
    assert.equal(reads, 0);
  }
  await assert.rejects(preparedRelease(options(f, registry, { mode: 'promote', tags: ['testnet'] })), /--staged applies to publish-prepared only/);
  assert.deepEqual(registry.calls, []);
});

test(`npm older than ${STAGE_NPM}, or Node.js older than ${STAGE_NODE}, is refused before any staged read`, async t => {
  const f = fixture(t);
  for (const npmVersion of ['10.9.9', '11.14.1', 'unknown']) {
    const registry = fakeRegistry(f, { npmVersion });
    await assert.rejects(preparedRelease(options(f, registry)), new RegExp(`needs npm ${STAGE_NPM.replaceAll('.', '\\.')} or newer, and this npm is ${npmVersion}\\.`));
    assert.deepEqual(steps(registry), ['version']);
  }
  for (const node of ['20.18.1', '22.13.1']) {
    const registry = fakeRegistry(f, { node });
    await assert.rejects(preparedRelease(options(f, registry)), new RegExp(`needs Node\\.js ${STAGE_NODE.replaceAll('.', '\\.')} or newer, and this is ${node.replaceAll('.', '\\.')}\\.`));
    assert.deepEqual(steps(registry), []);
  }
  for (const [npmVersion, node] of [[STAGE_NPM, STAGE_NODE], ['11.21.3', '24.5.0'], ['12.2.3', '26.7.0']]) {
    const progress = await preparedRelease(options(f, fakeRegistry(f, { npmVersion, node })));
    assert.equal(progress.status, 'awaiting-approval');
  }
});

test('a dry run reads and checks what npm holds but stages nothing', async t => {
  const f = fixture(t), registry = fakeRegistry(f), lines = [], [cli, core] = f.manifest.packages;
  registry.stageCopy(core);
  const progress = await preparedRelease(options(f, registry, { dryRun: true, log: line => lines.push(line) }));
  assert.deepEqual([progress.dryRun, progress.status, progress.completed], [true, 'planned', []]);
  assert.deepEqual(progress.planned, [{ package: cli.name, tag: 'canary' }]);
  assert.deepEqual(progress.awaitingApproval.map(item => [item.package, item.status]), [[core.name, 'awaiting_approval']]);
  assert.deepEqual(steps(registry), ['version', 'list', 'download', 'list']);
  assert.ok(lines.includes(`Would stage ${cli.name}@${cli.version} (canary)`), lines.join('\n'));
});

test('a version npm does not show yet but that has the tag is still processing an approval, and is not staged again', async t => {
  const f = fixture(t), registry = fakeRegistry(f), lines = [];
  await preparedRelease(options(f, registry));
  registry.approve();
  // npm's package documents lag behind an approval: npm view does not show the versions yet.
  registry.published.clear();
  registry.calls.length = 0;
  const progress = await preparedRelease(options(f, registry, { log: line => lines.push(line) }));
  assert.equal(progress.status, 'processing');
  assert.deepEqual(progress.processing, [...f.manifest.packages].reverse().map(pkg => pkg.name));
  assert.deepEqual([progress.planned, progress.stranded], [[], []]);
  assert.ok(!steps(registry).includes('stage'));
  assert.ok(lines.some(line => line.includes('an approval is still processing')), lines.join('\n'));
});

test('a package new to the registry is staged; any other failure to read dist-tags stops the run before anything is staged', async t => {
  const f = fixture(t), [cli, core] = f.manifest.packages;
  // As registryDistTags fails: with npm's error code, which is E404 for a name
  // the registry does not have.
  const readTags = (registry, code) => pkg => {
    if (pkg.name !== core.name) return registry.readTags(pkg);
    throw Object.assign(new Error(`Registry dist-tags unavailable for ${pkg.name}${code ? ` (${code})` : ''}`), { code });
  };
  const added = fakeRegistry(f);
  const progress = await preparedRelease(options(f, added, { readTags: readTags(added, 'E404') }));
  assert.deepEqual(progress.completed, [core, cli].map(pkg => ({ package: pkg.name, tag: 'canary' })));
  assert.equal(progress.status, 'awaiting-approval');
  for (const code of ['E401', 'E403', 'E500', 'ECONNREFUSED', 'ETIMEDOUT', undefined]) {
    const registry = fakeRegistry(f);
    await assert.rejects(preparedRelease(options(f, registry, { readTags: readTags(registry, code) })), { code });
    assert.deepEqual(steps(registry), ['version', 'list'], code);
  }
});

test('a staged copy of another version is named so it stays out of the batch; two copies of one version are refused', async t => {
  const f = fixture(t), registry = fakeRegistry(f), lines = [], [, core] = f.manifest.packages;
  const other = registry.stageCopy(core, { version: '10.0.24' });
  const progress = await preparedRelease(options(f, registry, { log: line => lines.push(line) }));
  assert.ok(lines.includes(`npm also holds ${core.name}@10.0.24 staged (${other}); leave it out of this batch`), lines.join('\n'));
  assert.deepEqual(progress.awaitingApproval.map(item => item.package), f.manifest.packages.map(pkg => pkg.name).reverse());
  registry.stageCopy(core);
  await assert.rejects(preparedRelease(options(f, registry)), new RegExp(`npm holds 2 staged copies of ${core.name}@${core.version}: reject all but one`));
});

test('a stage without a printed stage id is found by listing', async t => {
  const f = fixture(t), registry = fakeRegistry(f);
  const stager = { ...registry.npm, stage: async (...args) => { await registry.npm.stage(...args); return undefined; } };
  const progress = await preparedRelease(options(f, registry, { stager }));
  assert.deepEqual(progress.awaitingApproval.map(item => [item.stageId, item.status]), [...registry.staged.keys()].map(id => [id, 'validating']));
});

test('a certificate damaged during the staged reads stops the run before anything is staged', async t => {
  const f = fixture(t), registry = fakeRegistry(f);
  const stager = { ...registry.npm, list: async pkg => {
    fs.appendFileSync(path.join(f.bundle, f.manifest.packages[0].tarball), 'changed during the reads');
    return registry.npm.list(pkg);
  } };
  await assert.rejects(preparedRelease(options(f, registry, { stager })));
  assert.ok(!steps(registry).includes('stage'));
});

// The real npm adapter in a process of its own, as the CLI runs it, against a
// stubbed `npm` that keeps staged copies in a folder, as the registry does.
// Like npm, the stub prints notices on stderr and repeats the request in its
// errors; each holds NPM_TEXT, which must never reach the release tool's
// output or errors. Like npm, it saves a download under the name and version
// the archive gives itself, and it runs with the NODE_OPTIONS it is given, so
// a confined download is confined here too; a process of its own records each
// call first. `configure` makes `npm dist-tag ls` fail with an error code for a
// package (E404: a name the registry does not have yet) and npm refuse to
// stage one package (E500); `archiveNames` sets the name and version that a
// staged copy's archive gives itself.
const NPM_TEXT = 'printed-by-npm-only';
function npmShim(f) {
  const root = fs.mkdtempSync(path.join(f.root, 'npm-')), bin = path.join(root, 'bin'), state = path.join(root, 'state');
  const calls = path.join(root, 'calls.jsonl'), settings = path.join(root, 'settings.json');
  fs.mkdirSync(bin); fs.mkdirSync(state);
  const names = Object.fromEntries(f.manifest.packages.map(pkg => [path.join(f.bundle, pkg.tarball), [pkg.name, pkg.version]]));
  const record = path.join(bin, 'record.cjs'), script = path.join(bin, 'npm.cjs');
  fs.writeFileSync(record, `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  otp: process.env.npm_config_otp ?? process.env.NPM_CONFIG_OTP ?? null, terminal: Boolean(process.stdin.isTTY), nodeOptions: process.env.NPM_NODE_OPTIONS || null }) + '\\n');
`);
  fs.writeFileSync(script, `const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2), state = ${JSON.stringify(state)}, text = ${JSON.stringify(NPM_TEXT)};
const { tags = {}, failStage } = JSON.parse(fs.readFileSync(${JSON.stringify(settings)}, 'utf8'));
console.error('npm notice ' + text);
// exitCode rather than exit(), so the error text reaches the pipe in full.
const fail = (code, request) => {
  console.log(text);
  console.error('npm error code ' + code + '\\nnpm error ' + request + ' - ' + text);
  process.exitCode = 1;
};
const entries = () => fs.readdirSync(state).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(state, name), 'utf8')));
if (args[0] === '--version') console.log('11.21.3');
else if (args[0] === 'dist-tag' && args[1] === 'ls') {
  if (tags[args[2]]) fail(tags[args[2]], 'GET /-/package/' + args[2] + '/dist-tags');
  else console.log('latest: 10.0.24');
} else if (args[0] === 'stage' && args[1] === 'list') {
  console.log(JSON.stringify(entries().filter(entry => entry.packageName === args[2]).map(({ manifest, ...entry }) => entry), null, 2));
} else if (args[0] === 'stage' && args[1] === 'publish') {
  const [name, version] = ${JSON.stringify(names)}[args[2]], id = randomUUID();
  if (name === failStage) fail('E500', 'POST /-/stage/package/' + name);
  else {
    fs.copyFileSync(args[2], path.join(state, id + '.tgz'));
    fs.writeFileSync(path.join(state, id + '.json'), JSON.stringify({ id, packageName: name, version, tag: args[args.indexOf('--tag') + 1], status: 'validating' }));
    console.log(JSON.stringify({ [name]: { id: name + '@' + version, name, version, stageId: id } }, null, 2));
  }
} else if (args[0] === 'stage' && args[1] === 'download') {
  // As npm 11 names the file: after the archive's own name and version, unchecked.
  const entry = entries().find(item => item.id === args[2]);
  const { name, version } = entry.manifest ?? { name: entry.packageName, version: entry.version };
  try {
    fs.copyFileSync(path.join(state, args[2] + '.tgz'), path.resolve(process.cwd(), name.replace('@', '').replace('/', '-') + '-' + version + '-' + args[2] + '.tgz'));
    console.log('downloaded');
  } catch (error) { fail(error.code, 'GET /-/stage/' + args[2] + '/tarball'); }
} else process.exitCode = 91;
`);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
NPM_NODE_OPTIONS="$NODE_OPTIONS" NODE_OPTIONS= '${process.execPath}' '${record}' "$@" || exit 90
exec '${process.execPath}' '${script}' "$@"
`, { mode: 0o755 });
  const configure = (value = {}) => fs.writeFileSync(settings, JSON.stringify(value));
  const archiveNames = (id, manifest) => {
    const file = path.join(state, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), manifest }));
  };
  configure();
  return { bin, state, configure, archiveNames, recorded: () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}
// Runs the staged command with npm from `shim`, a one-time code in its
// environment and f.root/tmp as its temporary folder, and prints an error in
// full, cause and progress included. Every run is checked: none of npm's text
// and no code reaches what it prints. f.root/tmp is a link, as the temporary
// folder is on macOS (/var is /private/var), and npm resolves its working
// directory, so a download folder confined by a path through the link fails.
function runStaged(f, shim) {
  const runner = path.join(f.root, 'run-staged.mjs'), tmp = path.join(f.root, 'tmp');
  if (!fs.existsSync(tmp)) {
    fs.mkdirSync(path.join(f.root, 'tmp-real'));
    fs.symlinkSync(path.join(f.root, 'tmp-real'), tmp, 'dir');
  }
  fs.writeFileSync(runner, `import { preparedRelease } from ${JSON.stringify(new URL('../package-certification/publish.mjs', import.meta.url).href)};
import { releaseGitFixture } from ${JSON.stringify(new URL('./package-certification-fixture.mjs', import.meta.url).href)};
const { bundle, receiptFile, expected } = JSON.parse(process.argv[2]);
try {
  const progress = await preparedRelease({ mode: 'publish', staged: true, bundle, receiptFile, expected, tags: ['canary'],
    ...releaseGitFixture(expected), readDist: () => null, otp: ${JSON.stringify(SECRET)}, askOtp: null });
  console.log(JSON.stringify({ progress }));
} catch (error) {
  console.error(error);
  console.log(JSON.stringify({ message: error.message, progress: error.progress }));
}
`);
  const run = spawnSync(process.execPath, [runner, JSON.stringify({ bundle: f.bundle, receiptFile: f.receiptFile, expected: f.expected })], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: `${shim.bin}${path.delimiter}${process.env.PATH}`, NPM_CONFIG_OTP: '999999', TMPDIR: tmp },
  });
  assert.equal(run.status, 0, run.stderr);
  for (const output of [run.stdout, run.stderr]) {
    for (const text of [NPM_TEXT, SECRET, '999999']) assert.ok(!output.includes(text), `${text} reached the output:\n${output}`);
  }
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

test('npm stages the exact tarball without a terminal or a one-time code, and downloads confined to a scratch folder', async t => {
  const f = fixture(t), shim = npmShim(f), [cli, core] = f.manifest.packages;
  const { progress } = runStaged(f, shim);
  const ids = progress.awaitingApproval.map(item => item.stageId);
  assert.deepEqual(progress.awaitingApproval.map(item => item.package), [core.name, cli.name]);
  assert.deepEqual(shim.recorded().map(({ args }) => (args[1] === 'download' ? args.slice(0, 3) : args)), [
    ['--version'],
    ['stage', 'list', core.name, '--json'], ['dist-tag', 'ls', core.name],
    ['stage', 'list', cli.name, '--json'], ['dist-tag', 'ls', cli.name],
    ['stage', 'publish', path.join(f.bundle, core.tarball), '--access', 'public', '--tag', 'canary', '--json'], ['stage', 'download', ids[0]],
    ['stage', 'publish', path.join(f.bundle, cli.tarball), '--access', 'public', '--tag', 'canary', '--json'], ['stage', 'download', ids[1]],
  ]);
  for (const call of shim.recorded()) {
    assert.equal(call.terminal, false, 'npm must not get a terminal to prompt on');
    assert.equal(call.otp, null, 'no one-time code reaches npm, passed or inherited');
    assert.ok(!call.args.some(arg => /--otp|135791|999999/.test(arg)), `no code in npm's arguments: ${call.args}`);
    if (call.args[1] !== 'download') continue;
    // A fresh folder in the temporary folder, removed afterwards, which holds
    // npm's cache and is the only place npm may write; no log file.
    assert.match(path.basename(call.cwd), /^dkg-staged-/);
    assert.equal(path.dirname(call.cwd), fs.realpathSync(path.join(f.root, 'tmp')));
    assert.ok(!fs.existsSync(call.cwd), 'the scratch folder is removed');
    assert.deepEqual(call.args.slice(3), ['--cache', path.join(call.cwd, 'cache'), '--logs-max=0', '--no-update-notifier']);
    assert.equal(call.nodeOptions, `--permission --allow-fs-read=* --allow-fs-write=${JSON.stringify(call.cwd)}`);
  }
  // A re-run checks both staged copies again and stages nothing; a copy whose
  // bytes changed in the registry is then refused.
  const again = runStaged(f, shim).progress;
  assert.deepEqual([again.completed, again.awaitingApproval.map(item => item.stageId)], [[], ids]);
  fs.appendFileSync(path.join(shim.state, `${ids[1]}.tgz`), 'changed in the registry');
  assert.match(runStaged(f, shim).message, new RegExp(`The staged ${cli.name}@${cli.version} \\(${ids[1]}\\) is not the certified tarball`));
});

test('an archive whose name or version leads outside the download folder writes nothing there and is refused', async t => {
  const f = fixture(t), shim = npmShim(f), [, core] = f.manifest.packages, tmp = path.join(f.root, 'tmp');
  const [id] = runStaged(f, shim).progress.awaitingApproval.map(item => item.stageId);
  // Named as npm names the file, either would land in the temporary folder,
  // beside the download folder.
  for (const manifest of [{ name: core.name, version: '0/../../escaped' }, { name: `${core.name}/../../escaped`, version: core.version }]) {
    shim.archiveNames(id, manifest);
    assert.equal(runStaged(f, shim).message, `npm could not download the staged ${core.name}@${core.version} (${id}) (ERR_ACCESS_DENIED): npm tried to write outside the download folder, as an archive whose name or version leads elsewhere makes it do. Do not approve it: reject it on npmjs.com (or with npm stage reject ${id}), then run the same command again`);
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing beside the download folder, which is removed');
  }
  assert.deepEqual(fs.readdirSync(f.root, { recursive: true }).filter(name => name.includes('escaped')), []);
  assert.equal(shim.recorded().filter(({ args }) => args[1] === 'publish').length, 2, 'nothing more is staged');
});

test("npm's own text never reaches the staged command's output or errors; a package new to the registry is staged", async t => {
  const f = fixture(t), shim = npmShim(f), [cli, core] = f.manifest.packages;
  // The registry does not have core yet, and npm refuses to stage the CLI.
  shim.configure({ tags: { [core.name]: 'E404' }, failStage: cli.name });
  const first = runStaged(f, shim);
  assert.match(first.message, new RegExp(`^Staging stopped: npm could not stage ${cli.name}@${cli.version} \\(E500\\)\\. Staged in this run: `));
  assert.deepEqual(first.progress.completed, [{ package: core.name, tag: 'canary' }]);
  // Any other failure to read a package's tags stops the run before it stages anything.
  shim.configure({ tags: { [cli.name]: 'E401' } });
  assert.equal(runStaged(f, shim).message, `Registry dist-tags unavailable for ${cli.name} (E401)`);
  assert.deepEqual(shim.recorded().filter(({ args }) => args[1] === 'publish').map(({ args }) => args[2]),
    [core, cli].map(pkg => path.join(f.bundle, pkg.tarball)));
  // The stub does print NPM_TEXT, in its notices and in its errors.
  const direct = spawnSync(path.join(shim.bin, 'npm'), ['dist-tag', 'ls', cli.name], { encoding: 'utf8' });
  assert.equal(direct.status, 1);
  assert.ok(direct.stderr.includes('npm error code E401') && direct.stderr.includes(NPM_TEXT) && direct.stdout.includes(NPM_TEXT), direct.stderr);
});
