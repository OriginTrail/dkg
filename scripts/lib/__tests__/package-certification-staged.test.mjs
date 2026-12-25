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
import { NPM_TEXT, SECRET, npmShim, runStaged } from './npm-stage-fixture.mjs';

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

test('verify-staged passes once every package is staged or published with the certified bytes, and stages nothing', async t => {
  const f = fixture(t), registry = fakeRegistry(f), [cli, core] = f.manifest.packages;
  let lines;
  const verify = () => { lines = []; return preparedRelease(options(f, registry, { dryRun: true, complete: true, log: line => lines.push(line) })); };
  registry.stageCopy(core);
  assert.ok((await failure(verify())).message.startsWith(`Approve nothing yet: npm holds no copy, staged or published, of ${cli.name}@${cli.version}. `));
  const other = registry.stageCopy(cli, { bytes: Buffer.from('not the certified tarball') });
  assert.match((await failure(verify())).message, new RegExp(`\\(${other}\\) is not the certified tarball\\. Do not approve it`));
  registry.staged.delete(other);
  const id = registry.stageCopy(cli);
  // npm lists a new copy before it offers it for download.
  registry.fail = step => (step === 'download' ? 'E404' : undefined);
  assert.match((await failure(verify())).message, /^npm could not download the staged \S+ \(\S+\) \(E404\): npm can take a few minutes to offer a new copy, so try again then$/);
  registry.fail = () => undefined;
  const progress = await verify();
  assert.equal(progress.awaitingApproval[1].stageId, id);
  assert.deepEqual([progress.status, progress.awaitingApproval.map(item => item.package)], ['awaiting-approval', [core.name, cli.name]]);
  assert.match(lines.at(-1), /^Approve them as one batch on npmjs\.com: .* run the same command again: it confirms what is published\.$/);
  registry.approve();
  assert.equal((await verify()).status, 'published');
  assert.ok(!steps(registry).includes('stage'));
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
    // npm's cache and is the only place npm may write; no log file. The stub
    // uses the network first, which Node.js 25 and later block without --allow-net.
    assert.match(path.basename(call.cwd), /^dkg-staged-/);
    assert.equal(path.dirname(call.cwd), fs.realpathSync(path.join(f.root, 'tmp')));
    assert.ok(!fs.existsSync(call.cwd), 'the scratch folder is removed');
    assert.deepEqual(call.args.slice(3), ['--cache', path.join(call.cwd, 'cache'), '--logs-max=0', '--no-update-notifier']);
    assert.equal(call.nodeOptions, `--permission --allow-fs-read=* --allow-fs-write=${JSON.stringify(call.cwd)}${process.allowedNodeEnvironmentFlags.has('--allow-net') ? ' --allow-net' : ''}`);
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
