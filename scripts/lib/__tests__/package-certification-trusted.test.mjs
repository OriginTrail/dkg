import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { preparedRelease } from '../package-certification/publish.mjs';
import { NODE_CHANNELS } from '../package-certification/stage.mjs';
import { TRUSTED_CHANNEL, TRUSTED_PUBLISHER } from '../package-certification/stage-trusted.mjs';
import { fileIdentity, hash } from '../package-certification/bundle.mjs';
import { fixture, releaseGitFixture } from './package-certification-fixture.mjs';
import { NPM_TEXT, SECRET, npmShim, runStaged } from './npm-stage-fixture.mjs';

// npm as a CI job with an OIDC token sees it: it can stage, but cannot list or
// download what is staged. `refuse` picks an npm error code by step and
// package, and `report` changes what npm prints about the tarball it read.
function fakeNpm({ npmVersion = '11.21.3', node = '24.24.0', hasOidc = true } = {}) {
  const fake = { staged: new Map(), published: new Map(), tags: new Map(), calls: [], refuse: () => undefined, report: printed => printed };
  const publish = step => async (pkg, tarball, channel) => {
    fake.calls.push([step, pkg.name, tarball, channel]);
    const code = fake.refuse(step, pkg) ?? (step === 'stage' && fake.staged.has(pkg.name) ? 'E409' : undefined);
    // Like an npm wrapper's error, this one carries npm's arguments.
    if (code) throw Object.assign(new Error(`npm stage publish --otp=${SECRET} failed`), { code });
    const { integrity } = fileIdentity(tarball), stageId = step === 'stage' ? randomUUID() : undefined;
    if (stageId) fake.staged.set(pkg.name, { stageId, channel, integrity });
    return fake.report({ version: pkg.version, integrity, stageId }, step, pkg);
  };
  fake.npm = {
    node, hasOidc,
    version: async () => { fake.calls.push(['version']); return npmVersion; },
    rehearse: publish('rehearse'), stage: publish('stage'),
  };
  return fake;
}
function options(f, fake, extra = {}) {
  return {
    mode: 'publish', staged: true, trusted: true, bundle: f.bundle, receiptFile: f.receiptFile, expected: f.expected, tags: [TRUSTED_CHANNEL],
    ...releaseGitFixture(f.expected), readDist: pkg => fake.published.get(pkg.name) ?? null, readTags: pkg => ({ ...fake.tags.get(pkg.name) }), stager: fake.npm,
    otp: SECRET, askOtp: null, log: () => {}, ...extra,
  };
}
const failure = promise => promise.then(() => assert.fail('the run went through'), error => error);
const steps = fake => fake.calls.map(([step, name]) => (name ? `${step} ${name}` : step));
const sha1 = (f, pkg) => hash(fs.readFileSync(path.join(f.bundle, pkg.tarball)), 'sha1');

test('CI rehearses every package first, then stages each certified tarball in dependency order, and lists what to approve', async t => {
  const f = fixture(t), fake = fakeNpm(), lines = [], [cli, core] = f.manifest.packages;
  const progress = await preparedRelease(options(f, fake, { log: line => lines.push(line) }));
  const call = (step, pkg) => [step, pkg.name, path.join(f.bundle, pkg.tarball), 'canary'];
  assert.deepEqual(fake.calls, [['version'], call('rehearse', core), call('rehearse', cli), call('stage', core), call('stage', cli)]);
  assert.equal(progress.status, 'awaiting-approval');
  assert.deepEqual(progress.completed, [core, cli].map(pkg => ({ package: pkg.name, tag: 'canary' })));
  assert.deepEqual(progress.awaitingApproval, [core, cli].map(pkg => ({ package: pkg.name, tag: 'canary', version: pkg.version, stageId: fake.staged.get(pkg.name).stageId, shasum: sha1(f, pkg) })));
  assert.equal(fake.published.size, 0, 'staging publishes nothing');
  assert.ok(lines.includes(`2 of 2 packages of package set ${f.manifest.packageSetDigest} are staged with the canary tag. None of them is public until a maintainer approves it:`), lines.join('\n'));
  assert.ok(lines.includes(`  ${core.name}@${core.version}  stage ${fake.staged.get(core.name).stageId}  shasum ${sha1(f, core)}`), lines.join('\n'));
  assert.ok(lines.some(line => line.startsWith('Before approving them, run release:verify-staged')), lines.join('\n'));
});

test('packages npm does not let CI stage are all named before anything is staged', async t => {
  const f = fixture(t), fake = fakeNpm(), [cli, core] = f.manifest.packages;
  fake.refuse = step => (step === 'rehearse' ? 'ENEEDAUTH' : undefined);
  const error = await failure(preparedRelease(options(f, fake)));
  const { repository, workflow, environment } = TRUSTED_PUBLISHER;
  assert.ok(error.message.startsWith(`This run staged nothing: npm does not let it stage ${core.name}, ${cli.name}. On npmjs.com each package needs a trusted publisher for ${repository}, workflow ${workflow}, environment ${environment} `), error.message);
  assert.deepEqual(steps(fake), ['version', `rehearse ${core.name}`, `rehearse ${cli.name}`]);
  // Any other failure stops at that package.
  const broken = fakeNpm();
  broken.refuse = () => 'E500';
  assert.equal((await failure(preparedRelease(options(f, broken)))).message, `npm could not rehearse staging ${core.name}@${core.version} (E500)`);
  assert.deepEqual(steps(broken), ['version', `rehearse ${core.name}`]);
});

test("a run that stops partway names what it staged but never npm's text, and the next run stages the rest", async t => {
  const f = fixture(t), fake = fakeNpm(), lines = [], [cli, core] = f.manifest.packages;
  fake.refuse = (step, pkg) => (step === 'stage' && pkg.name === cli.name ? 'E500' : undefined);
  const error = await failure(preparedRelease(options(f, fake)));
  assert.match(error.message, new RegExp(`^Staging stopped: npm could not stage ${cli.name}@${cli.version} \\(E500\\)\\. Staged in this run: .*Approve nothing yet, and run the job again`));
  assert.deepEqual(error.progress.completed, [{ package: core.name, tag: 'canary' }]);
  for (const text of [error.message, error.stack, JSON.stringify(error.progress)]) assert.ok(!text.includes(SECRET), text);
  fake.refuse = () => undefined;
  const progress = await preparedRelease(options(f, fake, { log: line => lines.push(line) }));
  assert.deepEqual(progress.completed, [{ package: cli.name, tag: 'canary' }]);
  // CI cannot read what npm holds: the copy staged before has no id here.
  assert.deepEqual(progress.awaitingApproval.map(item => [item.package, item.stageId]), [[core.name, undefined], [cli.name, fake.staged.get(cli.name).stageId]]);
  assert.ok(lines.includes(`npm already holds ${core.name}@${core.version}, staged by an earlier run`), lines.join('\n'));
  assert.ok(lines.includes(`  ${core.name}@${core.version}  stage (id not shown)  shasum ${sha1(f, core)}`), lines.join('\n'));
});

test('published packages are reused, and one whose approval npm is still processing is not staged again', async t => {
  const f = fixture(t), fake = fakeNpm(), lines = [], [cli, core] = f.manifest.packages, log = line => lines.push(line);
  fake.published.set(core.name, { integrity: core.integrity });
  fake.tags.set(cli.name, { canary: cli.version });
  const processing = await preparedRelease(options(f, fake, { log }));
  assert.deepEqual([processing.status, processing.reused, processing.processing, processing.planned], ['processing', [core.name], [cli.name], []]);
  fake.published.set(cli.name, { integrity: cli.integrity });
  assert.equal((await preparedRelease(options(f, fake, { log }))).status, 'published');
  assert.deepEqual(steps(fake), ['version', 'version']);
  assert.ok(lines.includes(`Every package is published at ${f.expected.version} with the certified bytes`), lines.join('\n'));
  // Other bytes under the released version stop the run.
  fake.published.set(cli.name, { integrity: 'sha512-other' });
  await assert.rejects(preparedRelease(options(f, fake)));
  assert.deepEqual(steps(fake), ['version', 'version']);
});

test('bytes that change, on disk or in what npm read, stop the run', async t => {
  const change = file => fs.appendFileSync(file, 'changed');
  // On disk, during npm's dry runs: a tarball or the certificate itself. Both
  // are verified again before the first package is staged.
  for (const changed of ['tarball', 'certificate']) {
    const f = fixture(t), fake = fakeNpm();
    const rehearse = async pkg => { change(changed === 'tarball' ? path.join(f.bundle, pkg.tarball) : f.receiptFile); return pkg; };
    const error = await failure(preparedRelease(options(f, fake, { stager: { ...fake.npm, rehearse } })));
    assert.ok(!error.message.startsWith('Staging stopped'), `${changed}: ${error.message}`);
    assert.deepEqual(steps(fake), ['version'], changed);
  }
  // On disk, while npm stages the first package: its own tarball, or the next one's.
  for (const [index, when] of [[1, 'during'], [0, 'before']]) {
    const f = fixture(t), fake = fakeNpm(), first = f.manifest.packages[1], changed = f.manifest.packages[index];
    fake.refuse = step => { if (step === 'stage') change(path.join(f.bundle, changed.tarball)); };
    const error = await failure(preparedRelease(options(f, fake)));
    assert.match(error.message, new RegExp(`^Staging stopped: tarball changed ${when} staging: ${changed.name}`));
    assert.equal(steps(fake).at(-1), `stage ${first.name}`, 'the next package is not staged');
  }
  // In what npm read, first in its dry run, then when it stages.
  const f = fixture(t), [, core] = f.manifest.packages;
  let fake;
  for (const changed of [{ integrity: 'sha512-other' }, { version: '10.0.24' }]) for (const at of ['rehearse', 'stage']) {
    fake = fakeNpm();
    fake.report = (printed, step) => (step === at ? { ...printed, ...changed } : printed);
    const error = await failure(preparedRelease(options(f, fake)));
    assert.match(error.message, at === 'rehearse' ? new RegExp(`^npm did not report the certified tarball of ${core.name}@${core.version}$`)
      : new RegExp(`^Staging stopped: npm did not report the certified tarball of ${core.name}@${core.version}\\. Do not approve it`));
    assert.equal(steps(fake).at(-1), `${at} ${core.name}`);
  }
  // Something other than what npm prints is no report.
  fake = fakeNpm();
  fake.report = () => undefined;
  assert.match((await failure(preparedRelease(options(f, fake)))).message, /^npm did not report the certified tarball/);
});

test('a dry run needs no OIDC token and stages nothing; a real run without one asks npm nothing', async t => {
  const f = fixture(t), fake = fakeNpm({ hasOidc: false }), lines = [], [cli, core] = f.manifest.packages;
  const progress = await preparedRelease(options(f, fake, { dryRun: true, log: line => lines.push(line) }));
  assert.deepEqual([progress.status, progress.completed, progress.planned.map(item => item.package)], ['planned', [], [core.name, cli.name]]);
  assert.deepEqual(steps(fake), ['version']);
  assert.deepEqual(lines, [...[core, cli].map(pkg => `Would stage ${pkg.name}@${pkg.version} (canary)`), `2 of 2 packages to stage from package set ${f.manifest.packageSetDigest}`]);
  await assert.rejects(preparedRelease(options(f, fake)), /Only the stage job of stage-npm-packages\.yml can stage this way/);
  assert.deepEqual(steps(fake), ['version']);
});

test('CI stages with the canary tag only, and only where npm can stage', async t => {
  const f = fixture(t), fake = fakeNpm();
  let reads = 0;
  const readDist = () => { reads++; return null; };
  for (const channel of [...NODE_CHANNELS, 'rc', 'beta2']) await assert.rejects(preparedRelease(options(f, fake, { tags: [channel], readDist })), /cannot carry the|CI stages with the canary tag only/);
  await assert.rejects(preparedRelease(options(f, fake, { staged: false, readDist })), /CI stages with the canary tag only/);
  await assert.rejects(preparedRelease(options(f, fake, { mode: 'promote', readDist })), /--staged applies to publish-prepared only/);
  assert.deepEqual([reads, fake.calls], [0, []]);
  for (const old of [fakeNpm({ npmVersion: '10.9.9' }), fakeNpm({ node: '22.13.1' })]) {
    await assert.rejects(preparedRelease(options(f, old)), /Staged publishing needs/);
    assert.ok(steps(old).every(step => step === 'version'));
  }
});

test('a package set other than the one with the given digest is refused', async t => {
  const f = fixture(t), fake = fakeNpm();
  const pinned = { ...f.expected, packageSetDigest: f.manifest.packageSetDigest };
  assert.equal((await preparedRelease(options(f, fake, { expected: pinned, dryRun: true }))).status, 'planned');
  await assert.rejects(preparedRelease(options(f, fake, { expected: { ...pinned, packageSetDigest: '0'.repeat(64) } })), /not the package set that was checked/);
  assert.deepEqual(steps(fake), ['version']);
});

// The job's OIDC request, which GitHub gives every process of the job.
const OIDC = ['https://token.example/request?id=printed-nowhere', 'request-token-printed-nowhere'];
test('only `npm stage publish` can request the OIDC token, and npm gets neither a terminal nor a one-time code', async t => {
  const f = fixture(t), shim = npmShim(f), [cli, core] = f.manifest.packages;
  const { progress } = runStaged(f, shim, { oidc: OIDC });
  assert.equal(progress.status, 'awaiting-approval');
  assert.deepEqual(progress.awaitingApproval.map(item => [item.package, fs.existsSync(path.join(shim.state, `${item.stageId}.tgz`))]), [[core.name, true], [cli.name, true]]);
  const publish = (pkg, ...extra) => ['stage', 'publish', path.join(f.bundle, pkg.tarball), '--access', 'public', '--tag', 'canary', '--json', ...extra];
  const calls = shim.recorded();
  assert.deepEqual(calls.filter(({ args }) => args[0] !== 'view').map(({ args }) => args), [
    ['--version'], ['dist-tag', 'ls', core.name], ['dist-tag', 'ls', cli.name],
    ...[core, cli].map(pkg => publish(pkg, '--dry-run', '--loglevel=warn')), publish(core), publish(cli),
  ]);
  assert.equal(calls.filter(({ args }) => args[0] === 'view').length, 2);
  for (const { args, oidc, otp, terminal } of calls) {
    assert.deepEqual(oidc, args[0] === 'stage' ? OIDC : [], args.join(' '));
    assert.equal(terminal, false);
    if (args[0] !== 'view') assert.equal(otp, null, args.join(' '));
  }
});

test("npm's dry run without a trusted publisher counts as refused; npm's own text never reaches the output", async t => {
  const f = fixture(t), shim = npmShim(f), [cli, core] = f.manifest.packages;
  shim.configure({ noPublisher: [cli.name], tags: { [core.name]: 'E404' } });
  assert.ok(runStaged(f, shim, { oidc: OIDC }).message.startsWith(`This run staged nothing: npm does not let it stage ${cli.name}. `));
  assert.deepEqual(fs.readdirSync(shim.state), []);
  shim.configure({ failStage: cli.name });
  const stopped = runStaged(f, shim, { oidc: OIDC });
  assert.match(stopped.message, new RegExp(`^Staging stopped: npm could not stage ${cli.name}@${cli.version} \\(E500\\)`));
  // npm answers a second copy of a version with E409; the rest is staged.
  shim.configure();
  const again = runStaged(f, shim, { oidc: OIDC });
  assert.deepEqual([again.progress.status, again.progress.completed], ['awaiting-approval', [{ package: cli.name, tag: 'canary' }]]);
  assert.ok(!again.output.includes(NPM_TEXT));
});
