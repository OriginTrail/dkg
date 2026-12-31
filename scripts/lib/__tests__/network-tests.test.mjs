import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { activeFilters, IN_A_ROW, MAX_JOBS, needsNetwork, planJobs, previousRelease, readSuites, rootScript, selectSuites, suiteCommand, suiteFile, suiteLimit, suitesInARow } from '../qa/devnet-suites.mjs';
import { collectSecrets, createMasker, saveLogs } from '../qa/network-logs.mjs';
import { annotations, jobResult, nodeStores, runTable, storeProblem, storesInWords, summarizeRun } from '../qa/network-report.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const suites = readSuites();
const COMMIT = 'a'.repeat(40);
const STORES = { node1: 'oxigraph-server', node2: 'oxigraph-server', node3: 'blazegraph', node4: 'blazegraph', node5: 'sparql-http', node6: 'sparql-http' };
const temporary = (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'dkg-network-tests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

test('every suite of the list can run: its file exists, its command is complete, and its name is its own', () => {
  assert.equal(new Set(suites.map(({ id }) => id)).size, suites.length);
  const { all } = JSON.parse(read('devnet/suites.json'));
  const { scripts } = JSON.parse(read('package.json'));
  const values = Object.fromEntries(['REPO_ROOT', 'DEVNET_DIR', 'API_PORT_BASE', 'RESULTS', 'SOAK_RECIPIENT_API', 'SOAK_RECIPIENT_PEER',
    'SOAK_LIBP2P_CYCLES', 'SOAK_SWM_CYCLES', 'SOAK_RS_SECONDS'].map((name) => [name, name.toLowerCase()]));
  for (const suite of suites) {
    assert.ok(fs.existsSync(path.join(root, suiteFile(suite))), suite.id);
    assert.ok(Number.isInteger(suite.minutes) && suite.minutes > 0 && suite.about, suite.id);
    assert.doesNotMatch(suiteCommand(suite, values), /\$\{|\t|\n/, suite.id);
    if (suite.extra && !suite.script) {
      assert.equal(all.includes(suite.id), needsNetwork(suite), suite.id);
      assert.ok(scripts[rootScript(suite)], suite.id);
      if (needsNetwork(suite)) assert.ok(scripts[rootScript(suite)].includes(`devnet/${suite.id}/`), suite.id);
    } else if (!suite.script.endsWith('.mjs') || !suite.extra) assert.ok(fs.statSync(path.join(root, suite.script)).mode & 0o100, `${suite.script} is executable`);
    if (suite.known) {
      assert.deepEqual(Object.keys(suite.known), ['what', 'issue'], suite.id);
      assert.match(suite.known.what, /^\S.{19,}[^.\s]$/, `${suite.id}: one sentence, without a full stop`);
      assert.ok(suite.known.issue === null || (Number.isInteger(suite.known.issue) && suite.known.issue > 0), `${suite.id}: the number of the issue, or null`);
    }
    if (suite.needs) assert.equal(suite.needs, suite.after, `${suite.id} runs on the network of ${suite.needs}`);
    if (suite.after) assert.ok(suites.findIndex(({ id }) => id === suite.after) < suites.indexOf(suite), `${suite.id} runs after ${suite.after}`);
    // Settings of a network that only the first of its suites could have asked for would be lost.
    if (suite.after) assert.equal(suite.network ?? suite.required, undefined, suite.id);
    for (const [name, value] of Object.entries(needsNetwork(suite) ? suite.network ?? {} : {})) {
      assert.ok(/^DEVNET_\w+$/.test(name) && /^\S+$/.test(value), `${suite.id}: ${name}`);
    }
  }
  assert.throws(() => suiteCommand(suites.find(({ id }) => id === 'devnet-soak-rs'), { REPO_ROOT: '/r' }), /needs SOAK_RS_SECONDS/);
});

test('a local run without switches takes the 40 comprehensive suites and none of the extras', () => {
  const ids = selectSuites(suites, {}).map(({ id }) => id);
  assert.equal(ids.length, 40);
  assert.ok(suites.filter(({ id }) => ids.includes(id)).every(({ extra }) => !extra));
  // SKIP_RFC49 has always worked with any value, the other switches with 1 only.
  assert.equal(selectSuites(suites, { SKIP_RFC49: '0', SKIP_PROBES: '0' }).length, 39);
  assert.equal(selectSuites(suites, { SKIP_PROBES: '1' }).length, 37);
  assert.deepEqual(selectSuites(suites, { SOAK_ONLY: '1' }).map(({ group }) => group), ['soak', 'soak', 'soak']);
});

test('the content shapes suite is complete in a run of all suites, whatever shortens it for a run by hand', () => {
  const command = suiteCommand(suites.find(({ id }) => id === 'issue-3198-content-shapes'), { REPO_ROOT: '/r', CONTENT_SHAPES_STORES_ONLY: '1' });
  assert.equal(command, 'env CONTENT_SHAPES_STORES_ONLY=0 CONTENT_SHAPES_ONLY=both CONTENT_SHAPES_ALLOW_NO_BLAZEGRAPH=0 /r/scripts/devnet-test-issue-3198-content-shapes.sh');
});

test('a restart of the same build ends the upgrade suite as skipped in the complete run, and as passed by hand', () => {
  const suite = suites.find(({ id }) => id === 'upgrade-from-previous-release');
  assert.equal(suite.exit3, 'SKIPPED');
  assert.match(suiteCommand(suite, { REPO_ROOT: '/r', RESULTS: '/res' }), /DEVNET_UPGRADE_CONTROL_SKIPS=1 /);
  const script = read('scripts/devnet-test-upgrade.sh');
  const end = script.slice(script.lastIndexOf('if [ "$FAIL" -eq 0 ]; then'));
  const run = (vars) => spawnSync('bash', ['-c', `say() { echo "$*"; }\nFAIL=0; FROM_REF=v1\n${end}`], { env: { PATH: process.env.PATH, ...vars }, encoding: 'utf8' });
  assert.equal(run({ CONTROL: '1', DEVNET_UPGRADE_CONTROL_SKIPS: '1' }).status, 3);
  assert.equal(run({ CONTROL: '1' }).status, 0);
  assert.equal(run({ CONTROL: '0', DEVNET_UPGRADE_CONTROL_SKIPS: '1' }).status, 0);
});

test('all suites: one network each, but a suite with `after` shares the one of the suite it names', () => {
  const jobs = planJobs(suites);
  assert.deepEqual(jobs.flatMap((job) => job.suites).sort(), suites.map(({ id }) => id).sort());
  const shared = jobs.filter((job) => job.suites.length > 1).map((job) => job.suites);
  assert.ok(shared.some((ids) => ids.join(' ') === 'rc11-promote-crash rc11-promote-finish'));
  // The regression scripts share two networks, in the order of the list.
  const regressions = suites.filter(({ group }) => group === 'regression').map(({ id }) => id);
  assert.deepEqual(shared.filter(([first]) => regressions.includes(first)).sort((a, b) => a.length - b.length), [regressions.slice(0, 3), regressions.slice(3)]);
  assert.ok(jobs.some((job) => job.suites.join() === 'upgrade-from-previous-release'), 'the upgrade has a network of its own');
  // The nightly waits for the verdict of the required ones, so they start first; the longest of the others next.
  const isRequired = (job) => suites.some(({ id, required }) => required && job.suites.includes(id));
  const required = jobs.filter(isRequired), others = jobs.slice(required.length);
  assert.ok(required.length > 0 && jobs.slice(0, required.length).every(isRequired), 'the required ones first');
  for (const part of [required, others]) assert.deepEqual(part.map(({ minutes }) => minutes), part.map(({ minutes }) => minutes).sort((a, b) => b - a), 'the longest first');
  assert.ok(jobs.every((job) => !job.advisory), 'started by hand, every suite has to pass');
  for (const job of planJobs(suites, { inARow: true })) {
    assert.ok(job.limit > job.minutes && job.timeout > job.limit && job.timeout < 360, `${job.name}: GitHub stops a job after six hours`);
  }
});

test('a suite is stopped after three times its usual time, never under ten minutes, and a longer soak gets longer', () => {
  assert.equal(suiteLimit({ minutes: 1 }), 600);
  assert.equal(suiteLimit({ minutes: 20 }), 3600);
  const soak = suites.find(({ id }) => id === 'devnet-soak-rs');
  assert.equal(suiteLimit(soak, { SOAK_RS_SECONDS: '1800' }), 3 * 60 * soak.minutes);
  assert.equal(suiteLimit(soak, { SOAK_RS_SECONDS: '7200' }), 4 * 3 * 60 * soak.minutes);
  assert.equal(suiteLimit(soak, { SOAK_RS_SECONDS: '60' }), 3 * 60 * soak.minutes, 'a shorter one keeps the usual limit');
  assert.equal(suiteLimit(suites[0], { SOAK_RS_SECONDS: '7200' }), suiteLimit(suites[0]), 'only the soak that uses the setting');
  const sharing = suites.find(({ id }) => id === 'swm-soak-short');
  assert.equal(suiteLimit(sharing, { SOAK_SWM_SETTLE_S: '300' }), suiteLimit(sharing));
  assert.equal(suiteLimit(sharing, { SOAK_SWM_SETTLE_S: '3600' }), suiteLimit(sharing) + 3300, 'the time to settle comes on top');
});

test('one suite, one suite several times, and all in a row', () => {
  assert.deepEqual(planJobs(suites, { selection: 'rc11-promote-finish' }).map((job) => [job.name, job.suites]),
    [['rc11-promote-crash', ['rc11-promote-crash', 'rc11-promote-finish']]], 'it brings the suite along whose job it waits for');
  assert.deepEqual(planJobs(suites, { selection: 'rfc49-catalog', times: '3' }).map((job) => [job.name, job.suites]),
    [1, 2, 3].map((copy) => [`rfc49-catalog-${copy}`, ['rfc49-catalog']]));
  assert.deepEqual(planJobs(suites, { selection: 'none', inARow: true }).map((job) => [job.name, job.suites]), [[IN_A_ROW, suitesInARow(suites).map(({ id }) => id)]]);
  assert.throws(() => planJobs(suites, { selection: 'rfc49' }), /unknown suite: rfc49\. Known: v10-rc-validation/);
  assert.throws(() => planJobs(suites, { selection: 'none' }), /no suite selected/);
  assert.throws(() => planJobs(suites, { selection: '' }), /no suite selected/);
  // Every suite once and the run in a row fit, with a little room; every suite twice does not.
  const once = planJobs(suites, { inARow: true }).length;
  assert.ok(once <= MAX_JOBS - 5, `${once} networks leave no room below the limit of ${MAX_JOBS}: raise it`);
  assert.equal(planJobs(suites, { selection: 'comprehensive', times: '3', inARow: true }).length, 3 * planJobs(suites, { selection: 'comprehensive' }).length + 1);
  assert.throws(() => planJobs(suites, { times: '2' }), /would start \d+ networks, at most 100/);
  assert.throws(() => planJobs(suites, { selection: suites.map(({ id }) => id).join(' '), times: '10' }), /at most 100/, 'naming them all is no way around it');
  for (const times of ['0', '11', '1.5', 'x']) assert.throws(() => planJobs(suites, { times }), /whole number from 1 to 10/, times);
});

test('the night takes every suite, and only the required ones decide', () => {
  const night = planJobs(suites, { selection: 'night' });
  assert.deepEqual(night.map(({ name }) => name), planJobs(suites).map(({ name }) => name));
  assert.deepEqual(night.filter((job) => !job.advisory).flatMap((job) => job.suites).sort(), ['agent-restart-gossip', 'greenfield-10min', 'node-store-persistence']);
  assert.deepEqual(planJobs(suites, { selection: 'comprehensive' }).flatMap((job) => job.suites).sort(),
    suites.filter(({ extra }) => !extra).map(({ id }) => id).sort());
});

test('a suite brings its own command, environment and network settings along', () => {
  const values = { REPO_ROOT: '/r', DEVNET_DIR: '/d', API_PORT_BASE: '9201' };
  const command = (suite) => suiteCommand({ extra: true, ...suite }, values);
  assert.equal(command({ id: 'a' }), 'pnpm test:devnet:a');
  assert.equal(command({ id: 'a', pnpm: 'test:m1:a', env: { X: '1' } }), 'env X=1 pnpm test:m1:a');
  assert.equal(command({ id: 'a', script: 'scripts/a.sh', env: { AUTH: '${DEVNET_DIR}/t' } }), 'env AUTH=/d/t /r/scripts/a.sh');
  assert.equal(command({ id: 'a', script: 'scripts/a.mjs' }), 'node /r/scripts/a.mjs');
  const [job] = planJobs(suites, { selection: 'mixed-version' });
  assert.deepEqual(job.network, { DEVNET_VERSION_LAYOUT: 'all:current,edges:prev' });
  assert.deepEqual(planJobs(suites, { selection: 'rfc49-catalog' })[0].network, {});
});

test('a word of a command that the shell would split or expand is quoted, so it arrives as it was written', () => {
  const checkout = "/my checkout/it's $HOME";
  const command = suiteCommand({ id: 'a', extra: true, script: 'x.sh', env: { AT: '${REPO_ROOT}/t', NONE: '' }, args: ['${REPO_ROOT}', 'a;b', ''] }, { REPO_ROOT: checkout });
  const read = spawnSync('bash', ['-c', `set -- ${command}; printf '<%s>' "$@"`], { encoding: 'utf8' });
  assert.equal(read.stdout, `<env><AT=${checkout}/t><NONE=><${checkout}/x.sh><${checkout}><a;b><>`, command);
  assert.ok(command.startsWith('env ') && command.includes(' NONE= '), 'a simple word stands as it is');
});

test('a run names as filters the switches that leave suites out, by the same rules', () => {
  assert.deepEqual(activeFilters(suites, {}), []);
  assert.deepEqual(activeFilters(suites, { SKIP_RFC49: '0', SKIP_PROBES: '0', SKIP_UI: '1', SOAK_ONLY: '1' }), ['SKIP_RFC49=0', 'SKIP_UI=1', 'SOAK_ONLY=1']);
  // A switch that is new in the list counts without being named anywhere else.
  assert.deepEqual(activeFilters([{ skip: 'SKIP_NEW' }, { skip: 'SKIP_NEW' }, {}], { SKIP_NEW: '1' }), ['SKIP_NEW=1']);
});

test('the previous release is the newest one below this version', () => {
  const tags = ['v10.2.4', 'v10.2.10', 'v9.9.9', 'v10.2.3', 'v10.2.5-rc.1', 'nightly'];
  assert.equal(previousRelease(tags, '10.2.4'), 'v10.2.3');
  assert.equal(previousRelease(tags, '10.2.11'), 'v10.2.10');
  assert.throws(() => previousRelease(['v10.2.4'], '10.2.4'), /no release tag below/);
});

test('keys, tokens and addresses do not get into the saved logs; hashes and loopback addresses stay', async (t) => {
  const dir = temporary(t), devnet = path.join(dir, '.devnet'), node = path.join(devnet, 'node1');
  // Made up here, so that no real-looking key stands in the repository.
  const key = 'c4'.repeat(32), hash = `0x${'ab'.repeat(32)}`, token = 'T0k3n'.repeat(8), agentToken = `dkg_at_${'x'.repeat(43)}`;
  const address = `0x${'1F'.repeat(20)}`, other = `0x${'2e'.repeat(20)}`;
  write(path.join(node, 'auth.token'), `# comment\n${token}\n`);
  write(path.join(node, 'wallets.json'), JSON.stringify({ wallets: [{ address, privateKey: `0x${key}` }] }));
  write(path.join(node, 'config.json'), '{}');
  write(path.join(node, 'oxigraph/store.log'), 'store');
  write(path.join(node, 'soak-test/sends: 1.jsonl'), `{\\"authToken\\":\\"${'q'.repeat(20)}\\"}\n`);
  write(path.join(node, 'daemon.log.1'), [
    `signer ${address} and ${other}, again ${address.toLowerCase()}`, `topic 0x${'0'.repeat(24)}${'1f'.repeat(20)}`,
    `tx ${hash}`, `raw ${key} and 0x${key.toUpperCase()}`, `curl -H "Authorization: Bearer abc.def" ${token}`,
    `Private Key: 0x${'d5'.repeat(32)}`, agentToken, 'peer /ip4/10.1.0.4/tcp/9201 /ip4/127.0.0.1/tcp/1 /ip6/2001:db8::7/tcp/1 /ip6/::1/tcp/1',
    `none 0x${'0'.repeat(40)}`, 'version 10.2.6',
  ].join('\n'));

  assert.deepEqual(collectSecrets(devnet).sort(), [token, key].sort());
  const out = path.join(dir, 'out');
  assert.equal(await saveLogs({ devnet, run: path.join(dir, 'missing') }, out, createMasker(collectSecrets(devnet))), 2);
  assert.deepEqual(fs.readdirSync(path.join(out, 'devnet/node1')).sort(), ['daemon.log.1', 'soak-test'], 'no key file and no store');
  assert.equal(fs.readFileSync(path.join(out, 'devnet/node1/soak-test/sends_ 1.jsonl'), 'utf8'), '{\\"authToken\\":\\"<hidden>\\"}\n');
  assert.deepEqual(fs.readFileSync(path.join(out, 'devnet/node1/daemon.log.1'), 'utf8').trimEnd().split('\n'), [
    'signer <wallet-1> and <wallet-2>, again <wallet-1>', 'topic <wallet-1>',
    `tx ${hash}`, 'raw <hidden> and <hidden>', 'curl -H "Authorization: Bearer <hidden>" <hidden>',
    'Private Key: <hidden>', '<hidden>', 'peer /ip4/<ip-1>/tcp/9201 /ip4/127.0.0.1/tcp/1 /ip6/<ip-2>/tcp/1 /ip6/::1/tcp/1',
    `none 0x${'0'.repeat(40)}`, 'version 10.2.6',
  ]);
});

test('a log is kept whatever its suite is called, and a file of a node with such a name is not', async (t) => {
  const dir = temporary(t), devnet = path.join(dir, '.devnet'), run = path.join(dir, 'work');
  for (const file of ['v10-rs-wallet-rotation.log', 'pr1370-admin-op-wallet.log', 'other.log', 'warnings/v10-rs-wallet-rotation.txt', 'parts/token-suite/token.log.1']) {
    write(path.join(run, 'results', file), `password=${'z'.repeat(20)}\n`);
  }
  for (const file of ['wallets.txt', 'auth.token', 'wallet-events.jsonl']) write(path.join(devnet, 'node1', file), 'made up\n');
  write(path.join(devnet, 'node1/daemon.log'), 'started\n');
  const out = path.join(dir, 'out');
  assert.equal(await saveLogs({ devnet, run }, out, createMasker()), 6);
  assert.equal(fs.readFileSync(path.join(out, 'run/results/v10-rs-wallet-rotation.log'), 'utf8'), 'password=<hidden>\n');
  assert.ok(fs.existsSync(path.join(out, 'run/results/warnings/v10-rs-wallet-rotation.txt')));
  assert.deepEqual(fs.readdirSync(path.join(out, 'devnet/node1')), ['daemon.log']);
});

test('a key after its name is masked with a colon, an equals sign or a space between them; sentences and addresses stay readable', () => {
  const mask = createMasker(), key = 'd5'.repeat(32), address = `0x${'1f'.repeat(20)}`;
  for (const before of ['--private-key ', 'PRIVATE_KEY ', 'PRIVATE_KEY=', 'adminKey=', 'x-api-key: ', 'signing key: ', 'token ']) {
    assert.equal(mask(`${before}${key} next`), `${before}<hidden> next`);
    assert.equal(mask(`${before}0x${key} next`), `${before}<hidden> next`);
  }
  assert.equal(mask('token refreshed successfully, private key operations finished'), 'token refreshed successfully, private key operations finished');
  assert.equal(mask(`Token: ${address}, admin key ${address}`), 'Token: <wallet-1>, admin key <wallet-1>');
});

test('a key after a space is hidden whole, also with dots, +, / and = in it; sentences and file paths stay', () => {
  const mask = createMasker();
  // Made up: none of them opens anything.
  for (const value of [
    `${'Ab3x'.repeat(6)}.${'cD4y'.repeat(5)}.${'eF5z'.repeat(4)}`,
    `${'a'.repeat(24)}+${'b'.repeat(20)}=`,
    `${'Qm9+'.repeat(6)}/x9Q==`,
    'ab.cd+ef/GhIjKlMnOpQrStUvWx==', // punctuation before the 20th character
    `/9j+${'Kd8/'.repeat(5)}x=`, // starts like a path and is none
  ]) assert.equal(mask(`token ${value} next`), 'token <hidden> next', value);
  assert.equal(mask(`(the password ${'k7'.repeat(12)}).`), '(the password <hidden>).');
  for (const line of [
    'The secret was not there; the password stays as it is.',
    'no auth token /home/runner/work/node1/auth.token',
    'reading the secret ./node1/wallets.json:12',
    'token .devnet/node1/auth.token',
    'token devnet/node1/auth.token',
    'token docs/Setup/How-To-Rotate.md',
    'password read/write/delete-permissions',
  ]) assert.equal(mask(line), line);
});

test('a network without Blazegraph on nodes 3 and 4 is a problem, also when every suite passed', (t) => {
  const dir = temporary(t);
  for (const [node, backend] of Object.entries({ ...STORES, node4: 'oxigraph' })) write(path.join(dir, node, 'config.json'), JSON.stringify({ store: { backend } }));
  write(path.join(dir, 'results/suites/REPORT.json'), JSON.stringify({ suites: [{ id: 'one', result: 'PASS', elapsedSeconds: 90 }] }));
  const stores = nodeStores(dir);
  assert.equal(storesInWords(stores), '1-2 oxigraph-server, 3 blazegraph, 4 oxigraph, 5-6 sparql-http');
  assert.equal(storeProblem(stores), 'no Blazegraph on node4 (oxigraph)');
  assert.equal(storeProblem(STORES), null);
  assert.match(storeProblem({}), /node3 \(no such node\) and node4/);
  const check = (devnet) => spawnSync(process.execPath, [path.join(root, 'scripts/devnet-network-job.mjs'), 'stores'], { env: { ...process.env, DEVNET_DIR: devnet }, encoding: 'utf8' });
  assert.equal(check(dir).status, 1);
  write(path.join(dir, 'node4/config.json'), JSON.stringify({ store: { backend: 'blazegraph' } }));
  assert.equal(check(dir).status, 0);

  // The one planned suite passed both times: only the stores differ.
  const job = { name: 'one', suites: ['one'] };
  const ran = (on) => summarizeRun([job], [jobResult({ ...job, reportDirs: [path.join(dir, 'results/suites')], stores: on, commit: COMMIT, version: '1.2.3', attempt: 1, problem: null })], COMMIT, 'success');
  const fallback = ran(stores), right = ran(STORES);
  assert.equal(fallback.passed, false);
  assert.match(runTable(fallback), /\| one \| one \| \*\*PASS\*\*; no Blazegraph on node4/);
  assert.equal(right.passed, true);
  assert.match(runTable(right), /\| one \| one \| PASS \|/);
});

test('a planned suite that its job left no result of is not run, and the run does not pass', (t) => {
  const dir = temporary(t);
  write(path.join(dir, 'REPORT.json'), JSON.stringify({ suites: [{ id: 'one', result: 'PASS', elapsedSeconds: 90 }] }));
  const job = { name: 'one', suites: ['one', 'two'] };
  const result = jobResult({ ...job, reportDirs: [dir], stores: STORES, commit: COMMIT, version: '1.2.3', attempt: 1, problem: null });
  assert.deepEqual(result.suites, [{ id: 'one', result: 'PASS', seconds: 90, note: '', notRun: 0 }, { id: 'two', result: 'NOT_RUN', seconds: 0, note: '', notRun: 0 }]);
  const run = summarizeRun([job], [result], COMMIT, 'success');
  assert.equal(run.passed, false);
  assert.match(runTable(run), /\| two \| one \| \*\*not run\*\* \|/);
});

const passing = (name, ids, overrides = {}) => ({ name, commit: COMMIT, version: '1.2.3', attempt: 1, stores: STORES, problem: null,
  suites: ids.map((id) => ({ id, result: 'PASS', seconds: 90 })), ...overrides });

test('the table has a row for every planned suite, and only a full set of passes passes', () => {
  const jobs = [{ name: 'a-1', suites: ['a'] }, { name: 'a-2', suites: ['a'] }, { name: 'b', suites: ['b', 'c'] }];
  const good = [passing('a-1', ['a']), passing('a-2', ['a']), passing('b', ['b', 'c'])];
  const all = summarizeRun(jobs, good, COMMIT, 'success');
  assert.equal(all.passed, true);
  assert.match(runTable(all), /all passed/);
  assert.ok(runTable(all).includes(`| b | b | PASS | 1.5 | 1.2.3 (${COMMIT.slice(0, 10)}) | 1-2 oxigraph-server, 3-4 blazegraph, 5-6 sparql-http |`));
  assert.ok(runTable(all).includes('| a | 2 of 2 |'));

  const failing = summarizeRun(jobs, [good[0], passing('a-2', [], { attempt: 2, suites: [{ id: 'a', result: 'FAIL:1', seconds: 3 }] })], COMMIT, 'success');
  const table = runTable(failing);
  assert.equal(failing.passed, false);
  assert.match(table, /3 of 4 did not pass/);
  assert.match(table, /\*\*FAIL \(exit 1\)\*\*; attempt 2/);
  assert.match(table, /\| c \| b \| \*\*no result from the job\*\*/);
  assert.ok(table.includes('| a | 1 of 2 |'), 'a flake shows');
  const skipping = summarizeRun([jobs[0]], [passing('a-1', [], { suites: [{ id: 'a', result: 'SKIPPED', seconds: 1 }] })], COMMIT, 'success');
  assert.match(runTable(skipping), /\*\*SKIPPED \(could not test anything\)\*\*/);

  for (const result of ['FAIL:3', 'SKIPPED', 'CANCELLED', 'NOT_RUN', 'MISSING', 'RUNNING']) {
    assert.equal(summarizeRun([jobs[0]], [passing('a-1', [], { suites: [{ id: 'a', result, seconds: 1 }] })], COMMIT, 'success').passed, false, result);
  }
  assert.equal(summarizeRun([jobs[0]], [passing('a-1', ['a'], { commit: 'b'.repeat(40) })], COMMIT, 'success').passed, false, 'another commit');
  assert.equal(summarizeRun([], [], COMMIT, 'success').passed, false, 'nothing ran');
});

test('an advisory suite that fails is marked and warns, a required one fails the run', () => {
  const jobs = [{ name: 'a', suites: ['a'], advisory: false }, { name: 'b', suites: ['b'], advisory: true }];
  const failed = { suites: [{ id: 'b', result: 'FAIL:1', seconds: 3 }] };
  const warned = summarizeRun(jobs, [passing('a', ['a']), passing('b', [], failed)], COMMIT, 'success');
  assert.equal(warned.passed, true);
  assert.match(runTable(warned), /1 of 2 did not pass, none of them required/);
  assert.match(runTable(warned), /\| b \| b \| \*\*FAIL \(exit 1\)\*\*; only a warning \|/);
  assert.deepEqual(annotations(warned), ['::warning title=1 of 2 did not pass::b. The table says why.']);
  // GitHub calls a failed job with continue-on-error a success, so another one failed here: one that decides.
  const files = [passing('a', ['a']), passing('b', [], failed)];
  const ended = summarizeRun(jobs, files, COMMIT, 'failure');
  assert.equal(ended.passed, false);
  assert.doesNotMatch(runTable(ended), /none of them required/);
  assert.ok(runTable(ended).includes('**The jobs of this run ended as "failure".**'));
  // One that only warns and reached its own time limit makes it "cancelled". The suites that decide still do, if each left
  // its result in this attempt and nothing else explains the word.
  assert.equal(summarizeRun(jobs, files, COMMIT, 'cancelled').passed, true);
  assert.equal(summarizeRun(jobs, [files[0]], COMMIT, 'cancelled').passed, true, 'without a result of the cancelled one');
  assert.equal(summarizeRun(jobs, files, COMMIT, 'cancelled', [], 2).passed, false, 'the result of a is from an earlier attempt');
  assert.equal(summarizeRun(jobs, [files[1]], COMMIT, 'cancelled').passed, false, 'a left no result');
  assert.equal(summarizeRun(jobs, [files[0], passing('b', ['b'])], COMMIT, 'cancelled').passed, false, 'b passed, so what was cancelled?');
  // The other way round: a required suite that failed fails the run, even if GitHub said otherwise.
  assert.equal(summarizeRun([{ ...jobs[1], advisory: false }], [passing('b', [], failed)], COMMIT, 'success').passed, false);
  const lost = summarizeRun(jobs, [passing('b', ['b'])], COMMIT, 'success');
  assert.equal(lost.passed, false);
  assert.match(annotations(lost)[0], /^::error title=1 of 2 did not pass::a\./);
  assert.match(runTable(lost), /\| a \| a \| \*\*no result from the job\*\*/);
  assert.equal(summarizeRun([jobs[1]], [passing('b', ['b'])], COMMIT, 'success').passed, false, 'nothing that decides ran');
});

test('a failure with a known fault is told apart from a new one, and a note that is no longer true shows', () => {
  const jobs = ['a', 'b', 'c'].map((name) => ({ name, suites: [name], advisory: name !== 'c' }));
  const list = [{ id: 'a', known: { what: 'old shares come back', issue: 12 } }, { id: 'b' }, { id: 'c' }];
  const failed = (id, result = 'FAIL:1') => passing(id, [], { suites: [{ id, result, seconds: 3 }] });
  const verdict = (a, b, known = list) => summarizeRun(jobs, [...a, ...b, passing('c', ['c'])], COMMIT, 'success', known);

  const both = verdict([failed('a')], [failed('b')]);
  assert.match(runTable(both), /2 of 3 did not pass, none of them required, 1 of them maybe for a known fault/);
  assert.match(runTable(both), /\| a \| a \| \*\*FAIL \(exit 1\)\*\*; only a warning; may be the known fault, #12: old shares come back \|/);
  assert.match(runTable(both), /\| b \| b \| \*\*FAIL \(exit 1\)\*\*; only a warning \|/);
  assert.doesNotMatch(runTable(both), /can go/);
  assert.match(runTable(verdict([failed('a')], [], [{ id: 'a', known: { what: 'old shares come back', issue: null } }])), /known fault, no issue yet: old shares/);

  // Whatever kept the suite from running or stopped it is something else.
  assert.match(runTable(verdict([failed('a', 'FAIL:NODE_DOWN')], [])), /FAIL \(left a node down\)/);
  for (const a of [[], [failed('a', 'CANCELLED')], [failed('a', 'NOT_RUN')], [failed('a', 'FAIL:NODE_DOWN')],
    [failed('a', 'FAIL:OTHER')], [failed('a', 'FAIL:0')], [{ ...failed('a'), problem: 'no Blazegraph on node4' }]]) {
    assert.doesNotMatch(runTable(verdict(a, [])), /known fault/);
  }
  // It explains and does not excuse: a required suite still fails the run.
  assert.equal(summarizeRun([{ name: 'a', suites: ['a'], advisory: false }], [failed('a')], COMMIT, 'success', list).passed, false);

  const corrected = runTable(verdict([passing('a', ['a'])], [passing('b', ['b'])]));
  assert.match(corrected, /all passed/);
  assert.match(corrected, /\| a \| a \| PASS \|/);
  assert.match(corrected, /The note `known` in `devnet\/suites\.json` can go:\*\*\n\n- a: known fault, #12: old shares come back\n/);
  // One pass of two is a flake, and the note stays.
  const twice = summarizeRun([{ name: 'a-1', suites: ['a'] }, { name: 'a-2', suites: ['a'] }],
    [passing('a-1', ['a']), { ...failed('a'), name: 'a-2' }], COMMIT, 'success', list);
  assert.doesNotMatch(runTable(twice), /can go/);
});

test('a pass with parts that could not run, and what the runner noted about a suite, are in the table', (t) => {
  const dir = temporary(t);
  write(path.join(dir, 'REPORT.json'), JSON.stringify({ suites: [{ id: 'a', result: 'PASS', elapsedSeconds: 60, note: '', notRun: 2, warnings: ['a.log:NOT RUN: x', 'a.log:NOT RUN: y'] },
    { id: 'b', result: 'CANCELLED', elapsedSeconds: 600, note: 'stopped at its time limit of 10 min', notRun: 0, warnings: [] }] }));
  const job = { name: 'a', suites: ['a', 'b'] };
  const table = runTable(summarizeRun([job], [jobResult({ ...job, reportDirs: [dir], stores: STORES, commit: COMMIT, version: '1.2.3', attempt: 1 })], COMMIT, 'success'));
  assert.match(table, /\| a \| a \| PASS; \*\*2 lines say NOT RUN\*\* \|/);
  assert.match(table, /\| b \| a \| \*\*stopped \(time limit\)\*\*; stopped at its time limit of 10 min \|/);
});

test('one annotation names all suites that decide, and one all that only warn', () => {
  // GitHub shows ten of a kind and drops the others.
  const names = Array.from({ length: 16 }, (_, n) => `s${n}`);
  const jobs = names.map((name, n) => ({ name, suites: [name], advisory: n > 1 }));
  const lines = annotations(summarizeRun(jobs, [passing('s15', ['s15'])], COMMIT, 'success'));
  assert.equal(lines.length, 2);
  assert.equal(lines[0], '::error title=2 of 16 did not pass::s0, s1. The table says why.');
  assert.ok(lines[1].startsWith('::warning title=13 of 16 did not pass::s2, s3,') && lines[1].includes(' s14.'));
});

test('a result file of an earlier attempt does not pass a run whose jobs did not end well', () => {
  const jobs = [{ name: 'a', suites: ['a'] }, { name: 'b', suites: ['b'] }];
  // Job b ran again and was cancelled before it could replace the file of its first attempt.
  const files = [passing('a', ['a']), passing('b', ['b'])];
  for (const networkResult of ['cancelled', 'failure', 'skipped', undefined]) {
    const run = summarizeRun(jobs, files, COMMIT, networkResult);
    assert.equal(run.passed, false, networkResult);
    assert.doesNotMatch(runTable(run), /all passed/);
    assert.ok(runTable(run).includes(`**The jobs of this run ended as "${networkResult}".**`));
  }
  // "Re-run failed jobs": a keeps its file, b replaced its own, and GitHub calls the whole a success.
  const again = summarizeRun(jobs, [files[0], passing('b', ['b'], { attempt: 2 })], COMMIT, 'success');
  assert.equal(again.passed, true);
  assert.match(runTable(again), /all passed[^]*\| b \| b \| PASS; attempt 2 \|/);
  assert.doesNotMatch(runTable(again), /ended as/);
});

test('the summary command fails the run when a job left no result or did not end well', (t) => {
  const dir = temporary(t);
  write(path.join(dir, 'results/a.json'), JSON.stringify(passing('a', ['a'])));
  const summary = (jobs, NETWORK_RESULT = 'success') => spawnSync(process.execPath, [path.join(root, 'scripts/devnet-network-job.mjs'), 'summary', 'results'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, JOBS: JSON.stringify(jobs), COMMIT, NETWORK_RESULT, GITHUB_RUN_ATTEMPT: '2', GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md') } });
  assert.equal(summary([{ name: 'a', suites: ['a'] }]).status, 0);
  assert.equal(summary([{ name: 'a', suites: ['a'] }, { name: 'b', suites: ['b'] }]).status, 1);
  assert.equal(summary([{ name: 'a', suites: ['a'] }], 'cancelled').status, 1);
  assert.equal(summary([{ name: 'a', suites: ['a'] }], '').status, 1, 'the workflow has to say how the jobs ended');
  assert.match(fs.readFileSync(path.join(dir, 'summary.md'), 'utf8'), /1 of 2 did not pass/);
});

test('the job in a row runs the comprehensive suites, the extras on the same network, then the upgrade that replaces it, and keeps a result of every suite', (t) => {
  const dir = temporary(t), work = path.join(dir, 'work'), out = path.join(dir, 'out');
  for (const file of ['package.json', 'devnet/suites.json', 'scripts/devnet-network-job.sh', 'scripts/devnet-network-job.mjs',
    ...['devnet-suites', 'network-logs', 'network-report'].map((name) => `scripts/lib/qa/${name}.mjs`)]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(dir, file));
  }
  const tool = (file, text) => { write(path.join(dir, file), text); fs.chmodSync(path.join(dir, file), 0o755); };
  tool('bin/timeout', '#!/bin/bash\nshift 2\nexec "$@"\n'); // macOS has none
  tool('bin/git', `#!/bin/bash\necho ${COMMIT}\n`);
  // Stands in for the real runner: every selected suite passes, except one of the extras.
  tool('scripts/devnet-comprehensive.sh', `#!/bin/bash
mkdir -p "$RESULTS_DIR"; echo "selection=[$ONLY_SUITES]"
env REPO_ROOT=/r DEVNET_DIR=/d API_PORT_BASE=1 RESULTS=/x SOAK_RECIPIENT_API=u SOAK_RECIPIENT_PEER=p SOAK_LIBP2P_CYCLES=1 SOAK_SWM_CYCLES=1 SOAK_RS_SECONDS=1 \\
  node scripts/lib/qa/devnet-suites.mjs list | node -e 'const ids = require("fs").readFileSync(0, "utf8").trim().split("\\n").map(l => l.split("\\t")[0]);
    console.log(JSON.stringify({ suites: ids.map(id => ({ id, result: id === "marketplace-flows" ? "FAIL:1" : "PASS", elapsedSeconds: 60 })) }))' > "$RESULTS_DIR/REPORT.json"
# The upgrade starts a network of its own, with other keys.
[ "$ONLY_SUITES" != upgrade-from-previous-release ] || { echo another > .devnet/node1/auth.token; echo 'the second network' > .devnet/node1/daemon.log; }
[ -n "$ONLY_SUITES" ] || echo "the suite saw $(cat .devnet/node1/auth.token)" > "$RESULTS_DIR/suite.log"
[ -z "$ONLY_SUITES" ]
`);
  for (const [node, backend] of Object.entries(STORES)) write(path.join(dir, '.devnet', node, 'config.json'), JSON.stringify({ store: { backend } }));
  const token = 'T0k3n'.repeat(8);
  write(path.join(dir, '.devnet/node1/auth.token'), `${token}\n`);
  write(path.join(dir, '.devnet/node1/daemon.log'), `the first network, ${token}\n`);
  const [job] = planJobs(suites, { selection: 'none', inARow: true });
  const env = { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, JOB: JSON.stringify(job), NETWORK_WORK: work, NETWORK_OUT: out };
  delete env.DEVNET_DIR;
  const run = spawnSync('bash', [path.join(dir, 'scripts/devnet-network-job.sh'), 'run'], { env, encoding: 'utf8' });
  assert.equal(run.status, 1, 'a failed extra fails the job');
  assert.deepEqual(run.stdout.match(/selection=\[.*\]/g), ['selection=[]', 'selection=[ka-lifecycle-cli marketplace-flows]', 'selection=[upgrade-from-previous-release]']);
  const ranFirst = JSON.parse(fs.readFileSync(path.join(work, 'results/comprehensive/REPORT.json'), 'utf8')).suites.map(({ id }) => id);
  assert.deepEqual(ranFirst, suites.filter(({ extra, group }) => !extra && group !== 'upgrade').map(({ id }) => id));
  const saved = spawnSync(process.execPath, [path.join(dir, 'scripts/devnet-network-job.mjs'), 'save'], { env, encoding: 'utf8' });
  assert.equal(saved.status, 0, saved.stderr);
  const result = JSON.parse(fs.readFileSync(path.join(out, 'result/all-in-a-row.json'), 'utf8'));
  assert.deepEqual([result.commit, result.problem, result.stores], [COMMIT, null, STORES]);
  assert.deepEqual(result.suites.map(({ id }) => id), suitesInARow(suites).map(({ id }) => id));
  assert.deepEqual(result.suites.filter((suite) => suite.result !== 'PASS'), [{ id: 'marketplace-flows', result: 'FAIL:1', seconds: 60, note: '', notRun: 0 }]);
  assert.ok(fs.existsSync(path.join(out, 'logs/run/results/comprehensive/REPORT.json')), 'the complete report is kept');
  assert.equal(fs.readFileSync(path.join(out, 'logs/devnet-before-upgrade/node1/daemon.log'), 'utf8'), 'the first network, <hidden>\n',
    'the logs of the network that the upgrade replaces are kept, with its keys hidden');
  assert.deepEqual(fs.readdirSync(path.join(out, 'logs/devnet-before-upgrade/node1')), ['daemon.log'], 'and no key file');
  assert.equal(fs.readFileSync(path.join(out, 'logs/devnet/node1/daemon.log'), 'utf8'), 'the second network\n');
  assert.equal(fs.readFileSync(path.join(out, 'logs/run/results/comprehensive/suite.log'), 'utf8'), 'the suite saw <hidden>\n',
    'a suite log keeps no key of the first network, which only its configuration had');
  assert.ok(!fs.readdirSync(out, { recursive: true }).some((file) => String(file).endsWith('hidden-values.json')), 'the list of values is not uploaded');

  // One suite: only that one is asked for, and the reason why a network was unusable gets into its result.
  const [single] = planJobs(suites, { selection: 'rfc49-catalog' });
  // The harnesses start their own nodes: no devnet, not the runner that needs one, and no store to complain about.
  const [harness] = planJobs(suites, { selection: 'rfc64-m0-public-baseline' });
  for (const [exit, result] of [[0, 'PASS'], [7, 'FAIL:7'], [124, 'CANCELLED']]) {
    fs.rmSync(work, { recursive: true, force: true });
    tool('bin/pnpm', `#!/bin/bash\necho "started $*"
printf 'NOT RUN: a restart\\nNOT RUN: a restart\\nNOT RUN: a second node\\n'
mkdir -p devnet/another-harness/artifacts; echo '{"author":"0x${'1f'.repeat(20)}","exit":${exit}}' > devnet/another-harness/artifacts/record.json; exit ${exit}\n`);
    const own = { ...env, JOB: JSON.stringify(harness) };
    const started = spawnSync('bash', [path.join(dir, 'scripts/devnet-network-job.sh'), 'start'], { env: own, encoding: 'utf8' });
    assert.deepEqual([started.status, started.stdout], [0, 'This suite starts its own nodes.\n']);
    const ran = spawnSync('bash', [path.join(dir, 'scripts/devnet-network-job.sh'), 'run'], { env: own, encoding: 'utf8' });
    assert.equal(ran.status, exit, ran.stderr);
    assert.match(ran.stdout, /started test:m0:rfc64-public-baseline/);
    spawnSync(process.execPath, [path.join(dir, 'scripts/devnet-network-job.mjs'), 'save'], { env: own });
    const kept = JSON.parse(fs.readFileSync(path.join(out, 'result/rfc64-m0-public-baseline.json'), 'utf8'));
    assert.deepEqual([kept.suites[0].result, kept.suites[0].notRun, kept.problem, kept.stores], [result, 2, null, 'no devnet']);
    assert.equal(fs.readFileSync(path.join(out, 'logs/run/results/suites/record.jsonl'), 'utf8'), `{"author":"<wallet-1>","exit":${exit}}\n`,
      'what a harness recorded is kept, masked, also when it fails');
  }

  fs.rmSync(work, { recursive: true });
  const one = spawnSync('bash', [path.join(dir, 'scripts/devnet-network-job.sh'), 'run'], { env: { ...env, JOB: JSON.stringify(single) }, encoding: 'utf8' });
  assert.match(one.stdout, /selection=\[rfc49-catalog\]/);
  write(path.join(work, 'problem.txt'), 'Docker did not answer\n');
  spawnSync(process.execPath, [path.join(dir, 'scripts/devnet-network-job.mjs'), 'save'], { env: { ...env, JOB: JSON.stringify(single) } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'result/rfc49-catalog.json'), 'utf8')).problem, 'Docker did not answer');
});

test('a network starts, and its suite runs, with the settings the suite asks for; older nodes get the previous release', (t) => {
  const dir = temporary(t), work = path.join(dir, 'work'), githubEnv = path.join(dir, 'github-env');
  for (const file of ['devnet/suites.json', 'scripts/devnet-network-job.sh', 'scripts/devnet-network-job.mjs',
    ...['devnet-suites', 'network-logs', 'network-report'].map((name) => `scripts/lib/qa/${name}.mjs`)]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(dir, file));
  }
  write(path.join(dir, 'package.json'), '{"version":"1.2.3"}');
  const tool = (file, text) => { write(path.join(dir, file), `#!/bin/bash\n${text}\n`); fs.chmodSync(path.join(dir, file), 0o755); };
  tool('bin/docker', 'exit 0');
  tool('bin/lsof', 'exit 0');
  tool('bin/timeout', 'while [[ "$1" == -* ]]; do shift; done; shift; exec "$@"');
  tool('bin/git', 'if [ "$1" = ls-remote ]; then printf "a\\trefs/tags/v1.2.3\\nb\\trefs/tags/v1.2.2\\nc\\trefs/tags/v1.1.9\\n"; else echo "git $*" >> git-calls; fi');
  write(path.join(dir, 'packages/cli/blazegraph-image-metadata.cjs'), 'console.log("image")');
  tool('scripts/devnet.sh', 'env | grep ^DEVNET_ | sort > start-env');
  tool('scripts/devnet-comprehensive.sh', 'env | grep ^DEVNET_SNAPSHOT | sort > suite-env');
  write(path.join(dir, '.devnet/node1/auth.token'), 'made-up-token\n');
  for (const [node, backend] of Object.entries(STORES)) write(path.join(dir, '.devnet', node, 'config.json'), JSON.stringify({ store: { backend } }));
  const go = (command, id) => {
    // Only the settings named here: the machine that runs this test may have its own for a devnet.
    const around = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DEVNET_')));
    const env = { ...around, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, JOB: JSON.stringify(planJobs(suites, { selection: id })[0]),
      NETWORK_WORK: work, GITHUB_ENV: githubEnv, DEVNET_RPC_BUDGET: 'shipped' };
    const ran = spawnSync('bash', [path.join(dir, 'scripts/devnet-network-job.sh'), command], { env, encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    return fs.readFileSync(path.join(dir, command === 'start' ? 'start-env' : 'suite-env'), 'utf8');
  };
  assert.match(go('start', 'greenfield-10min'), /^DEVNET_ENABLE_PUBLISHER=0\nDEVNET_RPC_BUDGET=local$/m);
  assert.doesNotMatch(go('start', 'rfc49-catalog'), /DEVNET_ENABLE_PUBLISHER|DEVNET_PREV_VERSION|=local/);
  assert.equal(go('run', 'snapshot-finalized-cleanup').split('\n').length, 4, 'a suite may restart a node, which reads them again');
  assert.match(go('start', 'mixed-version'), /^DEVNET_PREV_VERSION=v1\.2\.2$[^]*^DEVNET_VERSION_LAYOUT=all:current,edges:prev$/m);
  assert.equal(fs.readFileSync(path.join(dir, 'git-calls'), 'utf8'), 'git fetch --quiet --depth 1 origin refs/tags/v1.2.2:refs/tags/v1.2.2\n');
  assert.equal(fs.readFileSync(githubEnv, 'utf8'), 'DEVNET_PREV_VERSION=v1.2.2\n');
});

test('the workflow starts by hand or in the nightly, reads only, needs no secret, limits every job and uses the network of a release run', () => {
  const source = read('.github/workflows/network-tests.yml'), workflow = parse(source);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch', 'workflow_call']);
  assert.deepEqual(workflow.on.workflow_call, workflow.on.workflow_dispatch, 'the nightly has the same inputs');
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['suites', 'times', 'in_a_row'], 'none of them names a commit');
  assert.equal(workflow.jobs.network['continue-on-error'], '${{ matrix.job.advisory }}');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.doesNotMatch(source, /secrets\./);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.ok(job['timeout-minutes'], `${name} has a time limit`);
    assert.equal(job.permissions, undefined, name);
    // Every job takes the branch or tag that the run was started on: the same commit for all, and no other code fills its caches.
    const checkouts = job.steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'));
    assert.ok(checkouts.length > 0, name);
    for (const step of checkouts) assert.deepEqual(step.with, { 'persist-credentials': false }, name);
    for (const step of job.steps) {
      if (step.uses && !step.uses.startsWith('./')) assert.match(step.uses, /@[0-9a-f]{40}$/);
      // Inputs reach a script through its environment only.
      assert.doesNotMatch(step.run ?? '', /\$\{\{/, step.name);
    }
  }
  // Fetching the code can hang. The first try ends after its limit without ending the job, and a second one follows.
  for (const name of ['build', 'network']) {
    const [first, second, ...more] = workflow.jobs[name].steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'));
    assert.equal(more.length, 0, name);
    assert.deepEqual([first.id, first['continue-on-error'], first['timeout-minutes']], ['code', true, 5], name);
    assert.deepEqual(second, { uses: first.uses, if: "steps.code.outcome != 'success'", 'timeout-minutes': 5, with: first.with }, name);
  }
  assert.ok(workflow.on.workflow_dispatch.inputs.times.description.includes(`at most ${MAX_JOBS} networks`));
  // Every step has a limit, and the job's own is longer than all of them: a job that GitHub cancels turns the run red
  // even with continue-on-error, a step that reaches its limit does not.
  const limits = workflow.jobs.network.steps.map((step) => step['timeout-minutes']);
  assert.equal(limits.filter((limit) => limit === '${{ matrix.job.step }}').length, 1);
  const fixed = limits.filter((limit) => limit !== '${{ matrix.job.step }}');
  assert.ok(fixed.every(Number.isInteger), 'every step has a limit');
  for (const job of planJobs(suites, { selection: 'night' })) {
    assert.ok(job.step > job.limit && fixed.reduce((sum, limit) => sum + limit, job.step) < job.timeout, `${job.name}: its steps end first`);
  }
  const table = workflow.jobs.summary.steps.find(({ name }) => name === 'Write the table');
  assert.equal(table.env.NETWORK_RESULT, '${{ needs.network.result }}');
  // The commit that was checked out: GITHUB_SHA can be the id of an annotated tag.
  assert.match(workflow.jobs.build.steps.find(({ id }) => id === 'checkout').run, /git rev-parse HEAD/);
  assert.equal(workflow.jobs.build.outputs.commit, '${{ steps.checkout.outputs.commit }}');
  assert.doesNotMatch(source, /\$GITHUB_SHA|github\.sha/);
  const { env, steps } = workflow.jobs.network;
  assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('DEVNET_'))), {
    DEVNET_ENABLE_PUBLISHER: '1', DEVNET_RPC_BUDGET: 'shipped', DEVNET_BLAZEGRAPH_PORT: '19999', DEVNET_NODE_READY_TIMEOUT: '600', DEVNET_REQUIRE_ALL_BACKENDS: '1' });
  // The result and the logs are kept whatever happened, and only the masked copies are uploaded.
  const after = steps.slice(steps.findIndex(({ name }) => name === 'Run the suites') + 1);
  assert.ok(after.every((step) => step.if === 'always()'));
  assert.ok(after.filter(({ uses }) => uses).every((step) => step.with.path.startsWith(`${env.NETWORK_OUT}/`)));
});

test('the suites make their temporary folders on Linux, too', () => {
  // `mktemp -d -t name` works on macOS only; Linux wants a pattern with X's.
  for (const file of fs.readdirSync(path.join(root, 'scripts')).filter((name) => name.endsWith('.sh'))) {
    for (const [call] of read(`scripts/${file}`).matchAll(/mktemp (?:-\w+ )*-t [^\s)"]+/g)) assert.match(call, /X{6}$/, file);
  }
});
