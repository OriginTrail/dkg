import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { summarizeComprehensive } from '../qa/comprehensive-result.mjs';

const scripts = fileURLToPath(new URL('../..', import.meta.url));
const suiteFiles = ['v10-rc-validation.sh', '_devnet-full-sweep.sh', 'devnet-test-rfc49-catalog-sampling.sh',
  'devnet-test-rc11-promote-crash-recovery.sh', 'devnet-test-rc11-shutdown-mid-publish.sh', 'devnet-test-rfc38-all.sh',
  ...['hub-rotation', 'multi-rpc-failover', 'cg-phonebook'].map(p => `devnet-probe-${p}.sh`),
  'devnet-test-node-ui-smoke.sh', 'devnet-test-large-catalog.sh', 'devnet-test-private-inventory-growth.sh',
  'libp2p-soak-test.sh', 'devnet-swm-soak-gate.sh', 'devnet-soak-rs.sh', 'devnet-test-issue-3198-content-shapes.sh',
  ...['store-outage', 'managed-oxigraph-caller-abort', 'oxigraph-wal-pause', 'issue-1561-rpc-throttle-retry', 'issue-1562-receipt-timeout',
    'issue-1567-global-cli-rollback', 'issue-1573-publish-fundability', 'issue-1576-publisher-readiness', 'issue-1585-named-ka-swm',
    'swm-recovery', 'issue-1580-bounded-outbox-drain', 'issue-1577-ack-outbox-ownership', 'curator-ack-gate',
    'issue-1579-outbox-backoff', 'cg-registration-deposit', 'upgrade'].map(name => `devnet-test-${name}.sh`)];

function setup(t, { missing = [], fail = {}, first = 'exit 0', folder = 'dkg-comprehensive-' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), folder));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts/lib/qa'), { recursive: true });
  cpSync(join(scripts, 'devnet-comprehensive.sh'), join(dir, 'scripts/devnet-comprehensive.sh'));
  mkdirSync(join(dir, 'devnet/ka-lifecycle-cli'), { recursive: true });
  cpSync(join(scripts, '../devnet/suites.json'), join(dir, 'devnet/suites.json'));
  writeFileSync(join(dir, 'devnet/ka-lifecycle-cli/vitest.config.ts'), '');
  for (const file of ['comprehensive-report.mjs', 'comprehensive-result.mjs', 'devnet-suites.mjs']) cpSync(join(scripts, 'lib/qa', file), join(dir, 'scripts/lib/qa', file));
  mkdirSync(join(dir, '.devnet/node1'), { recursive: true });
  writeFileSync(join(dir, '.devnet/node1/auth.token'), 'fixture-only');
  mkdirSync(join(dir, 'bin'));
  // A node whose number is in down-nodes doesn't answer.
  writeFileSync(join(dir, 'bin/curl'), '#!/bin/bash\ncase "$*" in *http_code*) all="$*"; port="${all##*127.0.0.1:}"; if grep -qx "$((${port%%/*} - 9200))" "$FIXTURE_DOWN" 2>/dev/null; then printf 000; exit 7; fi; printf 200;; *) printf \'{"peerId":"fixture"}\';; esac\n', { mode: 0o755 });
  writeFileSync(join(dir, 'bin/pnpm'), '#!/bin/bash\necho "pnpm $*"\n', { mode: 0o755 });
  for (const file of suiteFiles) if (!missing.includes(file)) writeFileSync(join(dir, 'scripts', file),
    `#!/bin/bash\n${file === suiteFiles[0] ? first : `exit ${fail[file] ?? 0}`}\n`, { mode: 0o755 });
  return dir;
}
function launch(dir, overrides = {}) {
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RESULTS_DIR: join(dir, 'results'), NUM_NODES: '1', NODE_HEALTH_WAIT_SEC: '0', FIXTURE_DOWN: join(dir, 'down-nodes') };
  for (const key of ['SOAK_ONLY', 'SKIP_SOAK', 'SKIP_UI', 'SKIP_PROBES', 'SKIP_RFC38_EXTRAS', 'SKIP_RFC49', 'SKIP_REGRESSIONS', 'SKIP_UPGRADE', 'FAIL_FAST', 'DEVNET_DIR', 'API_PORT_BASE', 'ONLY_SUITES',
    'SOAK_RS_SECONDS', 'SOAK_SWM_CYCLES', 'SOAK_SWM_SETTLE_S', 'SOAK_LIBP2P_CYCLES', 'SOAK_SKIP_RESTART', 'SUITE_LIMIT_SECONDS', 'DEVNET_CANCEL_GRACE_SECONDS']) delete env[key];
  const child = spawn('bash', [join(dir, 'scripts/devnet-comprehensive.sh')], { env: { ...env, ...overrides } });
  let stdout = '', stderr = '';
  child.stdout.on('data', c => stdout += c); child.stderr.on('data', c => stderr += c);
  const done = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr })); });
  return { child, done };
}
const report = dir => JSON.parse(readFileSync(join(dir, 'results/REPORT.json'), 'utf8'));
function matchingReports(dir) {
  const receipt = report(dir);
  const markdown = readFileSync(join(dir, 'results/REPORT.md'), 'utf8');
  for (const [key, value] of Object.entries(receipt.totals)) assert.ok(markdown.includes(`| ${key.toUpperCase()} | ${value} |`), key);
  for (const suite of receipt.suites) assert.ok(markdown.includes(`| \`${suite.id}\` | ${suite.group} | ${suite.result} | ${suite.elapsedSeconds}s |`), suite.id);
  assert.ok(markdown.includes(`**Outcome**: ${receipt.outcome}`));
  assert.ok(markdown.includes(`**Selection outcome**: ${receipt.selectionOutcome}`));
  return receipt;
}

// Node scripts with a shebang; the orchestrator runs them by their path, so bash stubs stand in for them.
suiteFiles.push('devnet-test-issue-3251-member-sharing.mjs', 'devnet-test-subgraphs-and-messages.mjs', 'devnet-test-ownership-and-fees.mjs',
  'devnet-test-epcis.mjs', 'devnet-test-mcp.mjs', 'devnet-test-publisher-leaves.mjs',
  'devnet-test-early-shares.mjs');
// The promote-crash suite is registered twice, once for each of its phases.
const SUITE_COUNT = suiteFiles.length + 1;

test('the issue-3251 suite has one entry, after the rfc38 extras and before the rc.12 probes', async t => {
  // A run that stops at its first suite lists every later suite as NOT_RUN, with its command.
  const dir = setup(t, { first: 'exit 1' });
  assert.equal((await launch(dir, { FAIL_FAST: '1' }).done).status, 1);
  const suites = matchingReports(dir).suites;
  const entries = suites.filter(s => s.group === 'issue-3251');
  assert.deepEqual(entries.map(s => [s.id, s.command]),
    [['issue-3251-member-sharing', join(dir, 'scripts', 'devnet-test-issue-3251-member-sharing.mjs')]]);
  const at = suites.indexOf(entries[0]);
  // Before the probes: one of them adds a node 7 of its own.
  assert.equal(suites[at - 1].id, 'rc11-promote-finish');
  assert.equal(suites[at + 1].group, 'rc12-probes');
  // Not optional: no SKIP_* switch removes it from a run that reaches it.
  const partial = setup(t, { first: 'exit 1' });
  await launch(partial, { FAIL_FAST: '1', SKIP_UI: '1', SKIP_PROBES: '1', SKIP_RFC38_EXTRAS: '1', SKIP_RFC49: '1' }).done;
  assert.deepEqual(matchingReports(partial).suites.filter(s => s.group === 'issue-3251').map(s => s.id), ['issue-3251-member-sharing']);
  // Its result is its exit status, like any other suite's.
  const failing = setup(t, { fail: { 'devnet-test-issue-3251-member-sharing.mjs': 1 } });
  assert.equal((await launch(failing, { SKIP_SOAK: '1' }).done).status, 1);
  assert.equal(matchingReports(failing).suites.find(s => s.group === 'issue-3251').result, 'FAIL:1');
});

test('the large-catalog suite has one entry, after the node-ui smoke and before the private inventory suite', async t => {
  const dir = setup(t, { first: 'exit 1' });
  assert.equal((await launch(dir, { FAIL_FAST: '1' }).done).status, 1);
  const suites = matchingReports(dir).suites;
  const entries = suites.filter(s => s.group === 'large-catalog');
  assert.deepEqual(entries.map(s => [s.id, s.command]),
    [['large-catalog', join(dir, 'scripts', 'devnet-test-large-catalog.sh')]]);
  const at = suites.indexOf(entries[0]);
  assert.equal(suites[at - 1].group, 'node-ui');
  assert.equal(suites[at + 1].group, 'private-inventory');
  // Not optional: no SKIP_* switch removes it from a run that reaches it.
  const partial = setup(t, { first: 'exit 1' });
  await launch(partial, { FAIL_FAST: '1', SKIP_UI: '1', SKIP_PROBES: '1', SKIP_RFC38_EXTRAS: '1', SKIP_RFC49: '1', SKIP_SOAK: '1' }).done;
  assert.deepEqual(matchingReports(partial).suites.filter(s => s.group === 'large-catalog').map(s => s.id), ['large-catalog']);
  // A SKIP (exit 3) is not a pass.
  const skipped = setup(t, { fail: { 'devnet-test-large-catalog.sh': 3 } });
  assert.equal((await launch(skipped, { SKIP_SOAK: '1' }).done).status, 1);
  assert.equal(matchingReports(skipped).suites.find(s => s.group === 'large-catalog').result, 'SKIPPED');
});

test('the private-inventory suite has one entry, after the large catalog and before the soak', async t => {
  const dir = setup(t, { first: 'exit 1' });
  assert.equal((await launch(dir, { FAIL_FAST: '1' }).done).status, 1);
  const suites = matchingReports(dir).suites;
  const entries = suites.filter(s => s.group === 'private-inventory');
  assert.deepEqual(entries.map(s => [s.id, s.command]),
    [['private-inventory-growth', join(dir, 'scripts', 'devnet-test-private-inventory-growth.sh')]]);
  const at = suites.indexOf(entries[0]);
  assert.equal(suites[at - 1].group, 'large-catalog');
  assert.equal(suites[at + 1].group, 'soak');
  // Not optional: no SKIP_* switch removes it from a run that reaches it.
  const partial = setup(t, { first: 'exit 1' });
  await launch(partial, { FAIL_FAST: '1', SKIP_UI: '1', SKIP_PROBES: '1', SKIP_RFC38_EXTRAS: '1', SKIP_RFC49: '1', SKIP_SOAK: '1' }).done;
  assert.deepEqual(matchingReports(partial).suites.filter(s => s.group === 'private-inventory').map(s => s.id),
    ['private-inventory-growth']);
  // A SKIP (exit 3), such as an unbuilt agent package, is not a pass.
  const skipped = setup(t, { fail: { 'devnet-test-private-inventory-growth.sh': 3 } });
  assert.equal((await launch(skipped, { SKIP_SOAK: '1' }).done).status, 1);
  assert.equal(matchingReports(skipped).suites.find(s => s.group === 'private-inventory').result, 'SKIPPED');
});

test('exit 3 is SKIPPED only for a suite that says so: no pass, no stop, and the report has its reason', async t => {
  const dir = setup(t, { fail: { 'devnet-test-store-outage.sh': 3, 'devnet-test-upgrade.sh': 3 } });
  const why = '[store-outage] SKIP: no store to stop';
  writeFileSync(join(dir, 'scripts/devnet-test-store-outage.sh'), `#!/bin/bash\necho '${why}'\nexit 3\n`, { mode: 0o755 });
  const result = await launch(dir, { FAIL_FAST: '1' }).done;
  assert.equal(result.status, 1);
  const receipt = matchingReports(dir);
  assert.deepEqual(receipt.suites.filter(s => s.result !== 'PASS').map(s => [s.id, s.result]),
    [['store-outage', 'SKIPPED'], ['upgrade-from-previous-release', 'SKIPPED']]);
  assert.equal(receipt.outcome, 'INCONCLUSIVE'); assert.equal(receipt.totals.skipped, 2); assert.equal(receipt.totals.fail, 0);
  assert.ok(result.stdout.includes(why)); assert.ok(readFileSync(join(dir, 'results/REPORT.md'), 'utf8').includes(why));

  // Everywhere else 3 is a failure like any other: the sweep ends with the number of its failed scripts.
  const failing = setup(t, { fail: { '_devnet-full-sweep.sh': 3 } });
  assert.equal((await launch(failing).done).status, 1);
  assert.equal(matchingReports(failing).outcome, 'FAIL'); assert.equal(report(failing).suites[1].result, 'FAIL:3');
});

test('the regression scripts and the upgrade come last, and each has its switch', async t => {
  const dir = setup(t, { first: 'exit 1' });
  await launch(dir, { FAIL_FAST: '1' }).done;
  const groups = report(dir).suites.map(s => s.group);
  assert.equal(groups.at(-1), 'upgrade', 'it replaces the network');
  assert.equal(report(dir).suites.at(-2).id, 'cg-registration-deposit', 'it changes a setting of the whole chain');
  assert.equal(groups.indexOf('regression'), groups.lastIndexOf('assets') + 1);
  const without = setup(t, { first: 'exit 1' });
  await launch(without, { FAIL_FAST: '1', SKIP_REGRESSIONS: '1', SKIP_UPGRADE: '1' }).done;
  assert.equal(report(without).suites.at(-1).group, 'assets');
  assert.deepEqual(report(without).filters, ['SKIP_REGRESSIONS=1', 'SKIP_UPGRADE=1']);
});

test('complete valid run succeeds and snapshots every registered suite before execution', async t => {
  const dir = setup(t);
  const result = await launch(dir).done;
  assert.equal(result.status, 0, result.stderr);
  const receipt = matchingReports(dir);
  assert.equal(receipt.outcome, 'PASS'); assert.equal(receipt.completeSuccess, true);
  assert.equal(receipt.totals.pass, SUITE_COUNT);
  const plan = JSON.parse(readFileSync(join(dir, 'results/PLAN.json'), 'utf8'));
  assert.equal(plan.suites.length, SUITE_COUNT);
  assert.ok(plan.suites.every(s => s.result === 'PENDING'));
});

test('missing-only run is incomplete and nonzero', async t => {
  const dir = setup(t, { missing: suiteFiles });
  const result = await launch(dir).done;
  const receipt = matchingReports(dir);
  // The second phase of the promote-crash suite is not run, because its first one is missing.
  assert.equal(receipt.totals.missing, SUITE_COUNT - 1); assert.equal(receipt.totals.unfinished, 1);
  assert.equal(result.status, 1, `MISSING=${receipt.totals.missing}, PASS=${receipt.totals.pass}, FAIL=${receipt.totals.fail}: missing-only run must block success`);
  assert.equal(receipt.outcome, 'INCONCLUSIVE'); assert.equal(receipt.totals.executed, 0);
});

test('the promote-crash suite finishes after the rfc38 extras, and not without its start', async t => {
  const file = 'devnet-test-rc11-promote-crash-recovery.sh';
  const dir = setup(t);
  // It fails for any argument but its own two, and records them.
  writeFileSync(join(dir, 'scripts', file), `#!/bin/bash\necho "$*" >> "${join(dir, 'phases')}"\ncase "$*" in start|finish) exit 0;; esac\nexit 9\n`, { mode: 0o755 });
  assert.equal((await launch(dir, { SKIP_SOAK: '1' }).done).status, 0);
  assert.equal(readFileSync(join(dir, 'phases'), 'utf8'), 'start\nfinish\n');
  const suites = matchingReports(dir).suites;
  assert.deepEqual(suites.filter(s => s.id.startsWith('rc11-promote')).map(s => [s.id, s.result]), [['rc11-promote-crash', 'PASS'], ['rc11-promote-finish', 'PASS']]);
  assert.equal(suites[suites.findIndex(s => s.id === 'rc11-promote-finish') - 1].id, 'rfc38-all');

  for (const [options, ended] of [[{ fail: { [file]: 1 } }, 'FAIL:1'], [{ missing: [file] }, 'MISSING']]) {
    const broken = setup(t, options);
    const result = await launch(broken, { SKIP_SOAK: '1', SKIP_RFC38_EXTRAS: '1' }).done;
    assert.equal(result.status, 1);
    const finish = matchingReports(broken).suites.find(s => s.id === 'rc11-promote-finish');
    assert.deepEqual([finish.result, finish.note], ['NOT_RUN', `not run: needs rc11-promote-crash, which ended ${ended}`]);
    assert.match(result.stdout, /NOT RUN {2}rc11-promote-finish: needs rc11-promote-crash/);
  }
});

test('a soak shorter than its default makes the run a partial one', async t => {
  const dir = setup(t);
  const result = await launch(dir, { SOAK_RS_SECONDS: '60' }).done;
  assert.equal(result.status, 0, result.stderr);
  const receipt = matchingReports(dir);
  assert.deepEqual([receipt.outcome, receipt.selectionOutcome, receipt.filters], ['INCONCLUSIVE', 'PASS', ['SOAK_RS_SECONDS=60']]);
  // The other settings: a report says it even when the run stops before its first suite.
  writeFileSync(join(dir, 'down-nodes'), '1\n');
  for (const [env, filters] of [
    [{ SOAK_SWM_CYCLES: '9', SOAK_SWM_SETTLE_S: '10' }, ['SOAK_SWM_CYCLES=9', 'SOAK_SWM_SETTLE_S=10']],
    [{ SOAK_LIBP2P_CYCLES: 'few', SOAK_SKIP_RESTART: '1' }, ['SOAK_LIBP2P_CYCLES=few', 'SOAK_SKIP_RESTART=1']],
    [{ SOAK_RS_SECONDS: '3600', SOAK_SKIP_RESTART: '0' }, []],
  ]) {
    assert.equal((await launch(dir, env).done).status, 2);
    assert.deepEqual([report(dir).partial, report(dir).filters], [filters.length > 0, filters]);
  }
});

test('a node that is down after a suite is named with that suite, and only with that one', async t => {
  const dir = setup(t);
  writeFileSync(join(dir, 'scripts', suiteFiles[1]), `#!/bin/bash\necho 3 > "$FIXTURE_DOWN"\n`, { mode: 0o755 });
  const result = await launch(dir, { SKIP_SOAK: '1', NUM_NODES: '4' }).done;
  assert.equal(result.status, 1);
  const [before, culprit, after] = matchingReports(dir).suites;
  assert.deepEqual([before.result, before.note], ['PASS', '']);
  assert.deepEqual([culprit.result, culprit.note], ['FAIL:NODE_DOWN', 'left down: node3']);
  assert.deepEqual([after.result, after.note], ['PASS', 'ran while down: node3']);
  assert.equal(matchingReports(dir).totals.fail, 1);
  assert.match(result.stdout, /NODES devnet-full-sweep left down: node3/);
  assert.match(readFileSync(join(dir, 'results/REPORT.md'), 'utf8'), /`devnet-full-sweep` .* left down: node3 /);
});

test('the report lists the warnings of every suite, its parts\' logs included, and no counts', async t => {
  // As _devnet-full-sweep.sh and devnet-test-rfc38-all.sh do: a folder of their own unless they are given one.
  const first = `echo "WARN: 0"; echo "  [WARN] slow node"; echo "NOT RUN: a restart"; echo "a warning in words"
dir="\${RESULTS_DIR:-$PWD/.devnet/own-folder}"; mkdir -p "$dir"
echo "[part] WARN: 5 ciphertexts missing" > "$dir/part.log"; echo "WARNINGS=3" >> "$dir/part.log"`;
  const expected = ['parts/v10-rc-validation/part.log:[part] WARN: 5 ciphertexts missing', 'v10-rc-validation.log:  [WARN] slow node', 'v10-rc-validation.log:NOT RUN: a restart'];
  const dir = setup(t, { first });
  assert.equal((await launch(dir, { SKIP_SOAK: '1' }).done).status, 0);
  const [suite, ...others] = matchingReports(dir).suites;
  assert.deepEqual([...suite.warnings].sort(), expected);
  // A pass with a part that did not run says so, in both reports and at the end of the run.
  assert.equal(suite.result, 'PASS'); assert.equal(suite.notRun, 1); assert.equal(report(dir).partsNotRun, 1);
  assert.ok(others.every(s => s.warnings.length === 0));
  const markdown = readFileSync(join(dir, 'results/REPORT.md'), 'utf8');
  assert.match(markdown, /### v10-rc-validation: 3\n\n```\n/);
  assert.match(markdown, /\*\*Suites with parts not run\*\*: v10-rc-validation \(1\)/);
  assert.match(markdown, /\[WARN\] slow node/);

  // A plain local run, where nobody sets RESULTS_DIR.
  const plain = setup(t, { first });
  assert.equal((await launch(plain, { RESULTS_DIR: undefined, ONLY_SUITES: 'v10-rc-validation' }).done).status, 0);
  const latest = JSON.parse(readFileSync(join(plain, '.devnet/comprehensive-results/latest/REPORT.json'), 'utf8'));
  assert.deepEqual([...latest.suites[0].warnings].sort(), expected);
  assert.equal(existsSync(join(plain, '.devnet/own-folder')), false);
});

test('empty filtered run never succeeds', async t => {
  const dir = setup(t);
  const result = await launch(dir, { SOAK_ONLY: '1', SKIP_SOAK: '1' }).done;
  assert.equal(result.status, 1, result.stderr);
  assert.equal(matchingReports(dir).outcome, 'INCONCLUSIVE'); assert.equal(report(dir).totals.registered, 0);
});

test('valid exploratory selection remains usable and is explicitly partial', async t => {
  const dir = setup(t);
  const result = await launch(dir, { SKIP_SOAK: '1' }).done;
  assert.equal(result.status, 0, result.stderr);
  const receipt = matchingReports(dir);
  assert.equal(receipt.outcome, 'INCONCLUSIVE'); assert.equal(receipt.selectionOutcome, 'PASS');
  assert.equal(receipt.partial, true); assert.equal(receipt.completeSuccess, false);
  assert.deepEqual(receipt.filters, ['SKIP_SOAK=1']); assert.match(result.stdout, /PARTIAL exploratory/);
});

test('ONLY_SUITES runs the named suites, extras too, in the order of the list, and says that the run is partial', async t => {
  const dir = setup(t);
  const result = await launch(dir, { ONLY_SUITES: 'ka-lifecycle-cli,devnet-soak-rs rfc49-catalog' }).done;
  assert.equal(result.status, 0, result.stderr);
  const receipt = matchingReports(dir);
  assert.deepEqual(receipt.suites.map(s => [s.id, s.command]), [
    ['rfc49-catalog', join(dir, 'scripts/devnet-test-rfc49-catalog-sampling.sh')],
    ['devnet-soak-rs', `${join(dir, 'scripts/devnet-soak-rs.sh')} 1 1800`],
    ['ka-lifecycle-cli', 'pnpm test:devnet:ka-lifecycle-cli'],
  ]);
  assert.equal(readFileSync(join(dir, 'results/ka-lifecycle-cli.log'), 'utf8'), 'pnpm test:devnet:ka-lifecycle-cli\n');
  assert.equal(receipt.partial, true); assert.equal(receipt.completeSuccess, false);
  assert.deepEqual(receipt.filters, ['ONLY_SUITES=ka-lifecycle-cli devnet-soak-rs rfc49-catalog']);
});

test('a checkout folder with a space and a quote in its name runs its suites like any other', async t => {
  const dir = setup(t, { folder: "dkg team's checkout " });
  writeFileSync(join(dir, 'scripts/libp2p-soak-test.sh'), '#!/bin/bash\necho "$DKG_HOME"\n', { mode: 0o755 });
  const result = await launch(dir, { ONLY_SUITES: 'rfc49-catalog libp2p-soak-short devnet-soak-rs' }).done;
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(matchingReports(dir).suites.map(s => s.result), ['PASS', 'PASS', 'PASS']);
  assert.equal(readFileSync(join(dir, 'results/libp2p-soak-short.log'), 'utf8'), `${join(dir, '.devnet/node1')}\n`);
});

test('an unknown name in ONLY_SUITES runs nothing', async t => {
  const dir = setup(t);
  const result = await launch(dir, { ONLY_SUITES: 'rfc49-catalog typo' }).done;
  assert.equal(result.status, 2); assert.match(result.stderr, /unknown suite: typo/);
  assert.equal(report(dir).totals.registered, 0);
});

test('legacy exit 2 remains an individual FAIL:2 and does not get reinterpreted', async t => {
  const dir = setup(t, { first: 'exit 2' });
  const result = await launch(dir).done;
  assert.equal(result.status, 1, result.stderr);
  const receipt = matchingReports(dir);
  assert.equal(receipt.outcome, 'FAIL'); assert.equal(receipt.suites[0].result, 'FAIL:2');
});

test('a failed suite shows the lines that name a failure, its parts\' logs included, and then the end of its log', async t => {
  const dir = setup(t, { first: `mkdir -p "$RESULTS_DIR"; echo '  [FAIL] node 4 has no data' > "$RESULTS_DIR/sharing.log"
    echo '[XX] the first part went wrong'; echo 'FAIL: 0 of 7 nodes answered'; echo 'PASS: 3  FAIL: 2  WARN: 1'
    for i in $(seq 1 20); do echo "line $i"; done; echo 'PASS: 3 FAIL: 0'; exit 1` });
  const { stdout } = await launch(dir, { FAIL_FAST: '1' }).done;
  const shown = stdout.slice(stdout.indexOf('FAIL v10-rc-validation'));
  assert.match(shown, /lines that name a failure:\n +v10-rc-validation\.log:\[XX\] the first part went wrong\n +v10-rc-validation\.log:FAIL: 0 of 7 nodes answered\n +parts\/v10-rc-validation\/sharing\.log: +\[FAIL\] node 4 has no data\n/);
  assert.match(shown, /last 12 lines of [^\n]*v10-rc-validation\.log:\n +line 10\n[^]* +line 20\n +PASS: 3 FAIL: 0\n/);
  assert.doesNotMatch(shown, /:PASS: 3 |line 9\n/);
});

test('confirmed failure and missing evidence are both retained', async t => {
  const dir = setup(t, { first: 'exit 1', missing: [suiteFiles[1]] });
  assert.equal((await launch(dir).done).status, 1);
  const receipt = matchingReports(dir);
  assert.equal(receipt.outcome, 'INCONCLUSIVE'); assert.equal(receipt.totals.fail, 1); assert.equal(receipt.totals.missing, 1);
  assert.equal(receipt.suites[0].result, 'FAIL:1'); assert.equal(receipt.suites[1].result, 'MISSING');
});

test('fail-fast preserves failure and unexecuted registered work', async t => {
  const dir = setup(t, { first: 'exit 1' });
  assert.equal((await launch(dir, { FAIL_FAST: '1' }).done).status, 1);
  const receipt = matchingReports(dir);
  assert.equal(receipt.outcome, 'INCONCLUSIVE'); assert.equal(receipt.suites[0].result, 'FAIL:1');
  assert.ok(receipt.suites.slice(1).every(s => s.result === 'NOT_RUN'));
});

const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};
async function until(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

for (const [signal, expectedExit, waitRecovery] of [['SIGTERM', 143, true], ['SIGINT', 130, true], ['SIGTERM', 143, false]]) test(`interruption waits for delayed recovery and descendants before finalizing (${signal}${waitRecovery ? '' : '; detached recovery'})`, async t => {
  const dir = setup(t, { first: `
echo $$ > "$SUITE_PID_FILE"
bash -c 'echo $$ > "$DESCENDANT_PID_FILE"; exec sleep 300' &
descendant=$!
cleanup() {
  wait "$descendant" 2>/dev/null || true
  bash -c 'echo $$ > "$CLEANUP_PID_FILE"; sleep 1; echo recovered > "$CLEANUP_DONE_FILE"' &
  recovery=$!
  ${waitRecovery ? 'wait "$recovery"' : ': # recovery continues after the suite leader exits'}
  exit 0
}
trap cleanup TERM
wait "$descendant"
` });
  const suiteFile = join(dir, 'suite.pid'), descendantFile = join(dir, 'descendant.pid');
  const cleanupFile = join(dir, 'cleanup.pid'), cleanupDone = join(dir, 'cleanup.done');
  const run = launch(dir, { SUITE_PID_FILE: suiteFile, DESCENDANT_PID_FILE: descendantFile, CLEANUP_PID_FILE: cleanupFile, CLEANUP_DONE_FILE: cleanupDone });
  let suitePid, descendantPid, cleanupPid;
  t.after(async () => {
    // Always stop our fixture processes, including when a lifetime assertion fails.
    try { cleanupPid = Number(readFileSync(cleanupFile, 'utf8').trim()); } catch {}
    for (const pid of [cleanupPid, descendantPid, suitePid, run.child.pid]) if (alive(pid)) process.kill(pid, 'SIGTERM');
    await until(() => !alive(suitePid) && !alive(descendantPid), 1000);
    // The fixture runs in its own group; also stop recovery spawned after the
    // leader exits when intentionally testing the old early-exit defect.
    if (suitePid) try { process.kill(-suitePid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    for (const pid of [cleanupPid, descendantPid, suitePid, run.child.pid]) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await run.done;
  });
  const ready = await until(() => {
    try {
      suitePid = Number(readFileSync(suiteFile, 'utf8').trim());
      descendantPid = Number(readFileSync(descendantFile, 'utf8').trim());
      return alive(suitePid) && alive(descendantPid) && report(dir).suites[0]?.result === 'RUNNING';
    } catch { return false; }
  });
  assert.ok(ready, 'suite and descendant are alive and the runner records RUNNING');
  run.child.kill(signal);
  const result = await run.done;
  assert.equal(result.status, expectedExit, result.stderr);
  assert.ok(existsSync(cleanupDone), 'runner must wait for delayed recovery before exiting');
  assert.equal(readFileSync(cleanupDone, 'utf8').trim(), 'recovered', 'recovery completed before the runner exit');
  cleanupPid = Number(readFileSync(cleanupFile, 'utf8').trim());
  assert.equal(alive(cleanupPid), false, `recovery PID ${cleanupPid} already terminated`);
  assert.equal(alive(suitePid), false, `suite PID ${suitePid} already terminated`);
  assert.equal(alive(descendantPid), false, `descendant PID ${descendantPid} already terminated`);
  const receipt = matchingReports(dir);
  assert.equal(receipt.outcome, 'INCONCLUSIVE'); assert.equal(receipt.interrupted, true);
  assert.equal(receipt.suites[0].result, 'CANCELLED');
  assert.ok(receipt.suites.slice(1).every(s => s.result === 'NOT_RUN'));
});

test('cancellation bounds an unresponsive suite and preserves signal exit', async t => {
  const dir = setup(t, { first: 'trap "" TERM; echo $$ > "$SUITE_PID_FILE"; while :; do :; done' });
  const suiteFile = join(dir, 'stubborn.pid');
  const run = launch(dir, { SUITE_PID_FILE: suiteFile, DEVNET_CANCEL_GRACE_SECONDS: '1' });
  let suitePid;
  t.after(async () => {
    for (const pid of [suitePid, run.child.pid]) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await run.done;
  });
  assert.ok(await until(() => {
    try { suitePid = Number(readFileSync(suiteFile, 'utf8').trim()); return alive(suitePid); } catch { return false; }
  }), 'unresponsive fixture is ready');
  const started = Date.now();
  run.child.kill('SIGTERM');
  const result = await run.done;
  assert.equal(result.status, 143, result.stderr);
  assert.ok(Date.now() - started < 5000, 'cancellation is bounded');
  assert.equal(alive(suitePid), false, 'unresponsive suite is reaped before runner exits');
  assert.match(result.stdout, /Cleanup grace expired/);
  assert.equal(matchingReports(dir).outcome, 'INCONCLUSIVE');
});

// A suite that hangs with a child of its own, and one after it.
const TWO_SUITES = { ONLY_SUITES: 'v10-rc-validation node-ui-smoke', SUITE_LIMIT_SECONDS: '2', DEVNET_CANCEL_GRACE_SECONDS: '1' };
const hangs = (onTerm) => `trap '${onTerm}' TERM
bash -c 'trap "" TERM; echo $$ > "$CHILD_PID_FILE"; while :; do sleep 0.2; done' &
while :; do sleep 0.2; done`;
function childOf(t, dir) {
  const file = join(dir, 'child.pid');
  const pid = () => Number(readFileSync(file, 'utf8').trim());
  t.after(() => { try { if (alive(pid())) process.kill(pid(), 'SIGKILL'); } catch {} });
  return { file, pid };
}

test('a suite that hangs is stopped at its limit with all it started, and the next one runs', async t => {
  const dir = setup(t, { first: hangs('echo cleaned up; exit 0') });
  const child = childOf(t, dir);
  const result = await launch(dir, { ...TWO_SUITES, CHILD_PID_FILE: child.file }).done;
  assert.equal(result.status, 1, result.stderr);
  const receipt = matchingReports(dir);
  assert.deepEqual(receipt.suites.map(s => s.result), ['CANCELLED', 'PASS']);
  assert.match(receipt.suites[0].note, /^stopped at its time limit of 1 min$/);
  assert.equal(receipt.interrupted, false); assert.equal(receipt.selectionOutcome, 'INCONCLUSIVE');
  assert.match(readFileSync(join(dir, 'results/v10-rc-validation.log'), 'utf8'), /cleaned up/, 'it can put the devnet back first');
  assert.equal(alive(child.pid()), false, 'its child is gone, although that one ignores SIGTERM');
});

test('a suite that is stopped at its limit and leaves a node down ends the run', async t => {
  const dir = setup(t, { first: hangs('echo 1 > "$FIXTURE_DOWN"; exit 0') });
  const child = childOf(t, dir);
  const result = await launch(dir, { ...TWO_SUITES, CHILD_PID_FILE: child.file }).done;
  assert.equal(result.status, 1, result.stderr);
  const { suites } = matchingReports(dir);
  assert.deepEqual(suites.map(s => s.result), ['CANCELLED', 'NOT_RUN']);
  assert.match(suites[0].note, /^stopped at its time limit of 1 min; left down: node1$/);
  assert.match(result.stdout, /The network doesn't answer completely/);
});

test('a suite that ends before its limit keeps its own exit code', async t => {
  const dir = setup(t, { first: 'sleep 1; exit 7' });
  assert.equal((await launch(dir, { ...TWO_SUITES, SUITE_LIMIT_SECONDS: '60' }).done).status, 1);
  assert.deepEqual(matchingReports(dir).suites.map(s => s.result), ['FAIL:7', 'PASS']);
});

test('preflight failure preserves exit 2 and incomplete matching reports', async t => {
  const dir = setup(t);
  writeFileSync(join(dir, 'bin/curl'), '#!/bin/bash\nexit 7\n', { mode: 0o755 });
  const result = await launch(dir).done;
  assert.equal(result.status, 2, result.stderr);
  assert.equal(matchingReports(dir).outcome, 'INCONCLUSIVE');
});

test('pure reducer never passes empty, unknown or unfinished states', () => {
  for (const suites of [[], [{ result: 'PENDING' }], [{ result: 'RUNNING' }], [{ result: 'MISSING' }], [{ result: 'BOGUS' }],
    [{ result: 'SKIPPED' }], [{ result: 'PASS' }, { result: 'SKIPPED' }]]) {
    assert.equal(summarizeComprehensive(suites).outcome, 'INCONCLUSIVE');
  }
});

test('a promotion run missing the intended overlap stays red and records the missing exercise', async t => {
  const dir = setup(t);
  const script = join(dir, 'scripts/devnet-test-one-graph-promotion.mjs');
  for (const [message, notRun] of [['NOT RUN — the transfer had ended', 1], ['bad results', 0]]) {
    writeFileSync(script, `console.log('${message}'); process.exitCode = 1;\n`);
    const result = await launch(dir, { ONLY_SUITES: 'one-graph-promotion' }).done;
    assert.equal(result.status, 1);
    const [suite] = report(dir).suites;
    assert.equal(suite.result, 'FAIL:1');
    assert.equal(suite.notRun, notRun);
    assert.equal(suite.note, '');
  }
});
