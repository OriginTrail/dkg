import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { rehearsalSummary } from '../../ci/integration-rehearsal.mjs';
import { checkMochaReport } from '../../ci/check-mocha-report.mjs';
import { planJobs, readSuites } from '../qa/devnet-suites.mjs';
import { summarizeRun } from '../qa/network-report.mjs';
import { rehearsalNetwork } from '../qa/rehearsal-network.mjs';
import { REPO_ROOT, node26Evidence } from './ci-plan-fixtures.mjs';
import { fixture } from './release-evidence-fixture.mjs';

const path = '.github/workflows/integration-rehearsal.yml';
const workflow = file => parse(readFileSync(join(REPO_ROOT, file), 'utf8'));
const { on, permissions, jobs } = workflow(path);
const summaryStep = jobs.summary.steps.at(-1);
const upload = jobs.solidity.steps.find(s => s.uses?.startsWith('actions/upload-artifact@')).with;
const download = jobs.summary.steps.find(s => s.uses?.startsWith('actions/download-artifact@') && s.with.pattern).with;
const commit = 'a'.repeat(40);
const runner = 'packages/evm-module/scripts/run-ci-shard.sh';
const suites = ['greenfield-10min', 'node-store-persistence', 'agent-restart-gossip'];
const report = { stats: { tests: 1, passes: 1, pending: 0, failures: 0 }, tests: [{}], passes: [{}], pending: [], failures: [] };
const empty = { stats: { tests: 0, passes: 0, pending: 0, failures: 0 }, tests: [], passes: [], pending: [], failures: [] };

// A pattern download preserves one directory per artifact. A named download
// places the files directly at the destination.
function shardArtifact(shard, attempt) {
  const expand = text => text.replaceAll('${{ github.run_attempt }}', String(attempt))
    .replaceAll('${{ matrix.shard }}', String(shard));
  const name = expand(upload.name);
  const file = expand(upload.path);
  return { file, name, pattern: expand(download.pattern), downloaded: join(name, basename(file)) };
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dkg-rehearsal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only an explicit branch dispatch at the requested workflow commit can start the checks', t => {
  assert.deepEqual(Object.keys(on), ['workflow_dispatch']);
  assert.equal(on.workflow_dispatch.inputs.commit.required, true);
  assert.deepEqual(permissions, { contents: 'read' });
  const step = jobs.identity.steps[0];
  assert.equal(step.env.EXPECTED, '${{ inputs.commit }}');
  const run = env => spawnSync('bash', ['-c', step.run], { env: {
    PATH: process.env.PATH, GITHUB_REF_TYPE: 'branch', GITHUB_SHA: commit, GITHUB_WORKFLOW_SHA: commit,
    EXPECTED: commit, GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: join(temporary(t), 'out'), ...env,
  } });
  const output = join(temporary(t), 'identity');
  assert.equal(run({ GITHUB_OUTPUT: output }).status, 0);
  assert.match(readFileSync(output, 'utf8'), /^started=[1-9]\d*\nattempt=1\n$/);
  assert.deepEqual(jobs.identity.outputs, {
    started: '${{ steps.check.outputs.started }}', attempt: '${{ steps.check.outputs.attempt }}',
  });
  assert.equal(step.id, 'check');
  for (const bad of [{ GITHUB_REF_TYPE: 'tag' }, { EXPECTED: 'b'.repeat(40) }, { GITHUB_WORKFLOW_SHA: 'b'.repeat(40) },
    { GITHUB_SHA: 'b'.repeat(40) }, { EXPECTED: 'abc', GITHUB_SHA: 'abc', GITHUB_WORKFLOW_SHA: 'abc' }]) {
    assert.equal(run(bad).status, 1);
  }
  for (const name of ['solidity', 'transport', 'network']) assert.equal(jobs[name].needs, 'identity');
  assert.deepEqual(jobs.summary.needs, ['identity', 'solidity', 'network', 'transport']);
  assert.equal(jobs.summary.if, "always() && needs.identity.result == 'success'");
  assert.equal(summaryStep.run, 'node scripts/ci/integration-rehearsal.mjs "$RUNNER_TEMP/reports"');
  assert.equal(summaryStep.if, 'always()');
  assert.equal(summaryStep.env.NEEDS_JSON, '${{ toJSON(needs) }}');
  assert.equal(summaryStep['continue-on-error'] ?? false, false);
  assert.equal(jobs.summary['continue-on-error'] ?? false, false);
  for (const job of [jobs.solidity, jobs.summary]) {
    assert.equal(job.steps[0].with.ref, '${{ github.sha }}');
    assert.equal(job.steps[0].with['persist-credentials'], false);
  }
});

test('the rehearsal reuses the PR shards, RPC assertions and three required devnet jobs', () => {
  const ci = workflow('.github/workflows/ci.yml');
  for (const job of [ci.jobs.solidity, jobs.solidity]) {
    assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4]);
    const step = job.steps.find(s => s.run === `bash ${runner} "$SHARD"`);
    assert.equal(step.env.SHARD, '${{ matrix.shard }}');
    assert.equal(step['continue-on-error'], undefined);
  }
  assert.equal(jobs['solidity-coverage'], undefined);
  assert.ok(ci.jobs['ci-gate'].needs.includes('solidity-coverage'));
  assert.equal(jobs.transport.uses, './.github/workflows/chain-rpc-node26.yml');
  assert.equal(jobs.network.uses, './.github/workflows/network-tests.yml');
  const network = jobs.summary.steps.find(s => s.uses?.startsWith('actions/download-artifact@') && s.with.name);
  assert.equal(network.if, 'always()');
  assert.equal(network.with.name, 'network-tests-table');
  assert.equal(network.with.path, '${{ runner.temp }}/reports');
  const producer = workflow(jobs.network.uses);
  const table = producer.jobs.summary.steps.find(s => s.uses?.startsWith('actions/upload-artifact@')
    && s.with.name === network.with.name);
  assert.equal(table.if, 'always()');
  assert.ok(table.with.path.trim().split(/\r?\n/).includes('network-tests.json'));
  const rpc = workflow(jobs.transport.uses);
  assert.equal(rpc.on.workflow_call.outputs.evidence.value, '${{ jobs.transport.outputs.evidence }}');
  assert.equal(rpc.jobs.transport.outputs.evidence, '${{ steps.transport.outputs.evidence }}');
  const transport = rpc.jobs.transport.steps.find(s => s.id === 'transport');
  assert.match(transport.run, /^node scripts\/ci\/run-chain-rpc-node26\.mjs /);
  assert.equal(upload['if-no-files-found'], 'error');
  assert.equal(download['merge-multiple'] ?? false, false);
  assert.equal(download.path, '${{ runner.temp }}/reports');
  for (const attempt of [1, 2]) for (const shard of jobs.solidity.strategy.matrix.shard) {
    const { name, pattern, file } = shardArtifact(shard, attempt);
    assert.equal(name, `rehearsal-${attempt}-${shard}`);
    assert.equal(pattern, `rehearsal-${attempt}-*`);
    assert.ok(posix.matchesGlob(name, pattern));
    assert.equal(file, `packages/evm-module/test-results/solidity-${shard}.json`);
  }
  const plan = planJobs(readSuites(), { selection: jobs.network.with.suites });
  assert.deepEqual(plan.flatMap(job => job.suites), suites);
  assert.ok(plan.every(job => !job.advisory));
});

test('the shared Hardhat runner compiles, rebuilds bindings, partitions files once and rejects stale reports', t => {
  const root = temporary(t);
  const pkg = join(root, 'packages/evm-module');
  for (const dir of ['scripts/ci', 'packages/evm-module/scripts', 'packages/evm-module/test/nested']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const file of [runner, 'scripts/ci/check-mocha-report.mjs']) copyFileSync(join(REPO_ROOT, file), join(root, file));
  const files = ['a', 'b', 'c', 'd', 'nested/e f', 'nested/g'].map(file => `test/${file}.test.ts`);
  for (const file of files) writeFileSync(join(pkg, file), '');
  // Return a reproducibly unsorted discovery order, independent of the host filesystem.
  writeFileSync(join(root, 'find'), `#!/bin/bash
set -eu
test "$*" = 'test -type f -name *.test.ts'
if [[ "$MODE" == partial ]]; then echo 'test/a.test.ts'; exit 1; fi
printf '%s\\n' ${files.toReversed().map(file => "'" + file + "'").join(' ')}
`, { mode: 0o755 });
  writeFileSync(join(root, 'npx'), `#!/bin/bash
set -eu
if [[ "$*" == 'hardhat compile --config hardhat.node.config.ts' ]]; then touch compiled; exit 0; fi
test -f compiled
rm compiled
test "$*" = 'hardhat typechain --show-stack-traces'
test ! -d typechain
mkdir -p typechain/contracts
if [[ "$MODE" == stale ]]; then
  echo 'legacyMethod: TypedContractMethod' > typechain/contracts/ContextGraphs.ts
else
  echo 'createContextGraph: TypedContractMethod' > typechain/contracts/ContextGraphs.ts
fi
`, { mode: 0o755 });
  writeFileSync(join(root, 'pnpm'), `#!/bin/bash
set -eu
test "\${*:1:7}" = 'exec hardhat test --network hardhat --config hardhat.node.config.ts'
shift 7
printf '%s\\n' "$@" > selected
if [[ "$MODE" != omit ]]; then
  mkdir -p test-results
  if [[ "$MODE" == empty ]]; then
    echo '${JSON.stringify(empty)}' > "$DKG_MOCHA_REPORT"
  else
    echo '${JSON.stringify(report)}' > "$DKG_MOCHA_REPORT"
  fi
fi
if [[ "$MODE" == failed ]]; then exit 17; fi
`, { mode: 0o755 });
  const run = (i, mode = '') => spawnSync('bash', [runner, String(i)], {
    cwd: root, env: { PATH: root + ':' + process.env.PATH, MODE: mode }, encoding: 'utf8',
  });
  const ciUpload = workflow('.github/workflows/ci.yml').jobs.solidity.steps
    .find(s => s.uses?.startsWith('actions/upload-artifact@') && s.with.name.startsWith('solidity-tests-'));
  for (let i = 1; i <= 4; i++) {
    const result = run(i);
    assert.equal(result.status, 0, result.stderr);
    const { file } = shardArtifact(i, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(root, file), 'utf8')), report);
    assert.ok(posix.matchesGlob(file, ciUpload.with.path));
    assert.deepEqual(readFileSync(join(pkg, 'selected'), 'utf8').trim().split('\n'), files.filter((_, n) => n % 4 === i - 1));
  }
  const missing = run(1, 'omit');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ENOENT.*solidity-1\.json/);
  const invalid = run(1, 'empty');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Mocha report has no verified passing tests/);
  const failed = run(1, 'failed');
  assert.equal(failed.status, 17, failed.stderr);
  const leftBehind = JSON.parse(readFileSync(join(root, shardArtifact(1, 2).file), 'utf8'));
  assert.equal(checkMochaReport(leftBehind).passed, 1);
  rmSync(join(pkg, 'selected'));
  const partial = run(1, 'partial');
  assert.notEqual(partial.status, 0);
  assert.equal(existsSync(join(pkg, 'selected')), false, 'partial discovery must not run Hardhat tests');
  const stale = run(1, 'stale');
  assert.notEqual(stale.status, 0);
  assert.match(stale.stdout, /bindings missing createContextGraph method/);
  assert.equal(existsSync(join(pkg, 'selected')), false, 'Hardhat tests must not start with stale bindings');
  assert.notEqual(run(5).status, 0);
});

function completeEvidence(t, commit) {
  const runnerTemp = temporary(t);
  const reports = join(runnerTemp, 'reports');
  mkdirSync(reports);
  const needs = {
    identity: { result: 'success', outputs: { started: '100', attempt: '2' } },
    network: { result: 'success' }, solidity: { result: 'success' },
    transport: { result: 'success', outputs: { evidence: JSON.stringify(node26Evidence()) } },
  };
  const plan = planJobs(readSuites(), { selection: jobs.network.with.suites });
  const stores = { node1: 'oxigraph-server', node2: 'oxigraph-server', node3: 'blazegraph',
    node4: 'blazegraph', node5: 'sparql-http', node6: 'sparql-http' };
  const table = summarizeRun(plan, plan.map(job => ({
    name: job.name, commit, attempt: 2, problem: null, stores,
    suites: job.suites.map(id => ({ id, result: 'PASS', notRun: 0 })),
  })), commit, 'success', [], 2);
  for (let i = 1; i <= 4; i++) {
    const file = join(reports, shardArtifact(i, 2).downloaded);
    mkdirSync(dirname(file));
    writeFileSync(file, JSON.stringify(report));
  }
  const saveTable = value => writeFileSync(join(reports, 'network-tests.json'), JSON.stringify(value));
  saveTable(table);
  return { runnerTemp, reports, needs, plan, stores, table, saveTable };
}

test('the rehearsal requires one independent job per suite and respects its planned name', t => {
  const { plan, table } = completeEvidence(t, commit);
  const renamed = structuredClone(plan);
  renamed[0].name = 'renamed-job';
  const options = { plan: renamed, suites, commit, attempt: 2 };
  assert.equal(rehearsalNetwork(table, options).passed, false);
  const matching = structuredClone(table);
  matching.rows[0].job = renamed[0].name;
  assert.equal(rehearsalNetwork(matching, options).passed, true);
  for (const change of [{ network: 'none' }, { advisory: true }, { suites: [suites[0], suites[1]] }]) {
    const invalid = structuredClone(renamed);
    Object.assign(invalid[0], change);
    assert.equal(rehearsalNetwork(matching, { ...options, plan: invalid }).passed, false);
  }
});

function cliFixture(t) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  const { runnerTemp, reports, needs, table, saveTable } = completeEvidence(t, head);
  const cli = () => {
    saveTable(table);
    const summary = join(temporary(t), 'summary.md');
    const result = spawnSync('bash', ['-e', '-c', summaryStep.run], {
      cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, GITHUB_SHA: head, GITHUB_RUN_ATTEMPT: '2',
        GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: runnerTemp, NEEDS_JSON: JSON.stringify(needs) },
    });
    assert.equal(readFileSync(summary, 'utf8'), result.stdout.trimEnd() + '\n');
    return result;
  };
  return { cli, reports, needs, table };
}

test('the workflow command exits nonzero with a missing shard even when all jobs succeeded', t => {
  const { cli, reports } = cliFixture(t);
  const green = cli();
  assert.equal(green.status, 0, green.stderr);
  assert.match(green.stdout, /Integration rehearsal · PASS/);
  const first = join(reports, shardArtifact(1, 2).downloaded);
  rmSync(first);
  const red = cli();
  assert.equal(red.status, 1, red.stderr);
  assert.match(red.stdout, /INCOMPLETE OR FAILED/);
  assert.match(red.stdout, /Hardhat 1\/4 \| FAILED OR MISSING/);
});

test('a run-level network failure blocks a green matrix without hiding its passing suites', t => {
  const { reports, needs, table, saveTable } = completeEvidence(t, commit);
  const check = () => rehearsalSummary({ commit, head: commit, attempt: 2, needs, reports, now: 160 });
  assert.equal(check().passed, true);
  for (const change of [{ passed: false }, { networkResult: 'failure' }]) {
    saveTable({ ...table, ...change });
    const result = check();
    assert.equal(result.passed, false);
    assert.match(result.summary, /Network jobs [|] FAILED OR MISSING/);
    for (const id of suites) assert.ok(result.summary.includes('| ' + id + ' | PASS |'));
  }
});

test('missing and duplicate rows invalidate their suite without hiding other valid results', t => {
  const { reports, needs, table, saveTable, plan } = completeEvidence(t, commit);
  const check = () => rehearsalSummary({ commit, head: commit, attempt: 2, needs, reports, now: 160 });
  const [first, ...rest] = table.rows;
  for (const rows of [rest, [first, first, ...rest]]) {
    saveTable({ ...table, rows });
    const result = check();
    assert.equal(result.passed, false);
    assert.match(result.summary, /Network jobs [|] FAILED OR MISSING/);
    assert.ok(result.summary.includes('| ' + first.id + ' | FAILED OR MISSING |'));
    for (const { id } of rest) assert.ok(result.summary.includes('| ' + id + ' | PASS |'));
  }
  const options = { suites, plan, commit, attempt: 2 };
  const foreign = rehearsalNetwork({ ...table, commit: 'b'.repeat(40) }, options);
  assert.equal(foreign.passed, false);
  assert.ok(foreign.results.every(([, ok]) => !ok));
  const duplicate = rehearsalNetwork(table, { ...options, plan: [...plan, plan[0]] });
  assert.equal(duplicate.passed, false);
  assert.deepEqual(duplicate.results.map(([, ok]) => ok), [false, true, true]);
});

test('a failed network job keeps the passing suite results visible without accepting stale evidence', t => {
  const { cli, needs, table } = cliFixture(t);
  needs.network.result = 'failure';
  table.networkResult = 'failure';
  table.passed = false;
  Object.assign(table.rows[0], { result: 'FAIL:1', passed: false });
  const result = cli();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Network jobs [|] FAILED OR MISSING/);
  assert.match(result.stdout, /greenfield-10min [|] FAILED OR MISSING/);
  assert.match(result.stdout, /node-store-persistence [|] PASS/);
  assert.match(result.stdout, /agent-restart-gossip [|] PASS/);
  table.rows[1].attempt = 1;
  const stale = cli();
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stdout, /node-store-persistence [|] FAILED OR MISSING/);
});

test('only complete evidence from the same attempt and checkout can pass the summary', t => {
  const { needs, reports, table, stores, saveTable } = completeEvidence(t, commit);
  const check = (changes = {}, network = table) => {
    saveTable(network);
    return rehearsalSummary({ commit, head: commit, attempt: 2, needs, reports, now: 160, ...changes });
  };
  assert.equal(check().passed, true);
  assert.match(check().summary, /60s since the identity check/);
  for (const job of Object.keys(needs)) for (const result of ['failure', 'skipped', 'cancelled', undefined]) {
    assert.equal(check({ needs: { ...needs, [job]: { ...needs[job], result } } }).passed, false, job);
  }
  assert.equal(check({ head: 'b'.repeat(40) }).passed, false);
  assert.equal(check({ attempt: 3 }).passed, false);
  const stale = structuredClone(needs);
  stale.identity.outputs.attempt = '1';
  const staleResult = check({ needs: stale });
  assert.equal(staleResult.passed, false);
  assert.match(staleResult.summary, /Commit and attempt \| FAILED OR MISSING/);
  assert.equal(check({ needs: { ...needs, transport: { result: 'success' } } }).passed, false);
  const incomplete = structuredClone(needs);
  const evidence = node26Evidence();
  evidence.assertions.pop();
  incomplete.transport.outputs.evidence = JSON.stringify(evidence);
  const rpcResult = check({ needs: incomplete });
  assert.equal(rpcResult.passed, false);
  assert.match(rpcResult.summary, /Node 26 RPC transport \| FAILED OR MISSING/);
  for (const change of [{ commit: 'other' }, { attempt: 1 }, { id: suites[1] }, { notRun: 1 },
    { job: suites[1] }, { stores: null }, { stores: { ...stores, node4: 'oxigraph-server' } },
    { stores: { ...stores, node6: null } }, { stores: { ...stores, node7: 'extra' } }, { problem: undefined },
    { advisory: true }, { result: 'SKIPPED' }, { passed: false }, { problem: 'missing store' }]) {
    const altered = structuredClone(table);
    Object.assign(altered.rows[0], change);
    assert.equal(check({}, altered).passed, false);
  }
  for (const shard of [1, 2, 3, 4]) {
    const file = join(reports, shardArtifact(shard, 2).downloaded);
    rmSync(file);
    assert.equal(check().passed, false);
    writeFileSync(file, JSON.stringify({ ...report, stats: { ...report.stats, failures: 1, passes: 0 }, failures: [{}], passes: [] }));
    assert.equal(check().passed, false);
    writeFileSync(file, JSON.stringify(report));
  }
});

for (const selected of ['ci', 'nightly']) {
  test(`a green rehearsal at the exact candidate SHA cannot supply ${selected} evidence`, t => {
    const f = fixture(t), read = f.options.readRun;
    assert.equal(f.verify().outcome, 'PASS');
    for (const name of [path, path + '@testnet-canary']) {
      f.options.readRun = (id, attempt) => ({
        ...read(id, attempt), ...(String(id) === f.decision[selected].runId ? { path: name } : {}),
      });
      assert.throws(f.verify, /wrong workflow/);
    }
  });
}
