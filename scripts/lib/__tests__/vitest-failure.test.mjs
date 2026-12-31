import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ciJobRow } from '../ci-lanes.mjs';
import { vitestRowArguments } from '../../ci/run-vitest-lanes.mjs';
import { buildVitestJunitInvocation, runVitestJunit } from '../../ci/run-vitest-junit.mjs';
import { vitestFailure } from '../../ci/vitest-failure.mjs';

const title = 'read-graph membership properties > equals the view route plus its exclusions for VM and SWM';
const file = 'test/read-graph-membership.test.ts';
const storageRow = ciJobRow('tornado-core', 0);
const storageArgs = await vitestRowArguments(storageRow);
// Reduced from the Dec 28 nightly. Keep only the reproducer and assertion.
const failed = '<testsuites tests="2" failures="2"><testsuite tests="2" failures="2">' +
  '<testcase classname="' + file + '" name="' + title + '">' +
  '<failure message="Property failed after 1677 tests&#10;{ seed: 18606, path: &quot;1676:1:0:5&quot;, endOnFailure: true }">' +
  'Counterexample: [private input]\nCaused by: AssertionError: expected true to be false\n</failure></testcase>' +
  '<testcase name="later"><failure message="second"/></testcase></testsuite></testsuites>';
const passed = '<testsuite tests="1"><testcase name="ok"/></testsuite>';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'packages/storage');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ devDependencies: { vitest: '*' } }));
  const summary = path.join(root, 'summary.md');
  const stem = path.join(pkg, 'test-results/storage');
  const receipt = stem + '.coverage.json';
  const report = stem + '.failure.json';
  const annotations = [];
  t.mock.method(console, 'log', line => annotations.push(line));
  t.mock.method(console, 'error', () => {});
  const env = {
    GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '52209735892',
    GITHUB_SHA: 'c'.repeat(40), GITHUB_REF: 'refs/pull/1234/merge', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_JOB: 'tornado-core', DKG_CI_ROW: '0', DKG_PROPERTY_RUNS: '1000',
  };
  const run = (xml, result) => runVitestJunit(['--lane', 'storage', ...storageArgs], {
    repoRoot: root, coverage: false, diagnosticEnv: env,
    spawnProcess: () => {
      if (xml !== undefined) fs.writeFileSync(stem + '.xml', xml);
      return result;
    },
  });
  return { pkg, env, receipt, report, run, annotations, read: () => JSON.parse(fs.readFileSync(report)), summary: () => fs.readFileSync(summary, 'utf8') };
}

test('the first failed case shows a replay before coverage and a clean retry clears stale files', t => {
  const f = fixture(t);
  assert.equal(f.run(failed, { status: 17 }), 17);
  const row = f.read();
  assert.equal(row.lane, 'storage');
  assert.ok(storageRow.packages.includes(row.lane));
  assert.equal(row.shard, '0');
  assert.equal(row.attempt, 1);
  assert.equal(row.runId, '52209735892');
  assert.equal(row.commit, f.env.GITHUB_SHA);
  assert.equal(row.pr, 1234);
  assert.ok(Number.isFinite(Date.parse(row.failedAt)));
  assert.equal(row.file, file);
  assert.equal(row.test, title);
  assert.equal(row.seed, 18606);
  assert.equal(row.path, '1676:1:0:5');
  assert.match(row.message, /AssertionError: expected true to be false/);
  assert.match(row.command, /^DKG_PROPERTY_SEED=18606 DKG_PROPERTY_PATH=1676:1:0:5 DKG_PROPERTY_RUNS=1000 pnpm --dir packages\/storage exec vitest run test\/read-graph-membership.test.ts -t /);
  const pattern = new RegExp(row.command.split(" -t '")[1].slice(0, -1));
  assert.match(title.replace(' > ', ' '), pattern);
  assert.doesNotMatch('different ' + title, pattern);
  assert.match(f.annotations[0], /^::error title=Vitest storage · attempt 1,file=packages\/storage\/test\/read-graph-membership.test.ts::/);
  assert.ok(f.summary().includes('https://github.com/OriginTrail/dkg/actions/runs/52209735892/attempts/1'));
  assert.ok(f.summary().includes(row.command));
  assert.doesNotMatch(f.summary(), /private input|later|second|--shard/);
  assert.equal(fs.existsSync(f.receipt), false);
  fs.writeFileSync(f.receipt, 'stale');
  f.env.GITHUB_RUN_ATTEMPT = '2';
  assert.equal(f.run(passed, { status: 0 }), 0);
  assert.equal(fs.existsSync(f.report), false);
  assert.equal(fs.existsSync(f.receipt), false);
  assert.equal(f.annotations.length, 1);
});

test('a property replay falls back to the file for ambiguous names, including skipped cases', t => {
  const f = fixture(t);
  f.env.GITHUB_REPOSITORY = 'example/dkg-fork';
  const literal = 'limits > x > y';
  const sibling = 'limits > x y';
  for (const [name, other] of [[literal, sibling], [sibling, literal], [literal, literal]]) {
    const duplicate = '<testcase classname="' + file + '" name="' + other + '"><skipped/></testcase>';
    const xml = failed.replaceAll('tests="2"', 'tests="3"').replace(title, name);
    for (const report of [xml.replace('<testcase', duplicate + '<testcase'), xml.replace('</testsuite>', duplicate + '</testsuite>')]) {
      assert.equal(f.run(report, { status: 1 }), 1);
      const row = f.read();
      assert.equal(row.command, 'pnpm --dir packages/storage exec vitest run ' + file);
      assert.equal(row.seed, 18606);
      assert.equal(row.path, '1676:1:0:5');
    }
  }
  assert.ok(f.summary().includes('https://github.com/example/dkg-fork/actions/runs/52209735892/attempts/1'));
});

test('installed Vitest selects only the recorded storage case with the generated filter', t => {
  const f = fixture(t);
  assert.equal(f.run(failed, { status: 1 }), 1);
  const command = f.read().command;
  const match = /pnpm --dir packages\/storage exec vitest run ([\w./-]+) -t '([^']+)'$/.exec(command);
  assert.ok(match, command);
  assert.equal(match[1], file);
  // This script suite runs without built packages locally. Collect a nested
  // Vitest case and a near miss without loading the storage implementation.
  fs.mkdirSync(path.join(f.pkg, 'test'));
  fs.writeFileSync(path.join(f.pkg, file), [
    "describe('read-graph membership properties', () => {",
    "  it('equals the view route plus its exclusions for VM and SWM', () => {});",
    "  it('equals the view route plus its exclusions for VM and SWM again', () => {});",
    '});',
  ].join('\n'));
  const vitest = fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json')));
  const list = execFileSync(process.execPath, [vitest, 'list', match[1], '-t', match[2], '--globals', '--json'],
    { cwd: f.pkg, encoding: 'utf8', timeout: 60000 });
  assert.deepEqual(JSON.parse(list).map(item => item.name), [title]);
});

test('the runner records either config spelling and replays only safe options for agent', () => {
  const config = 'vitest.unit.config.ts';
  const agentFile = 'test/agent-keystore-writes.test.ts';
  const invocation = args => buildVitestJunitInvocation([
    '--lane', 'agent', '--shard', '8', '--', '--maxWorkers=1', ...args, agentFile,
  ], { coverage: true });
  for (const args of [['--config', config], ['--config=' + config]]) {
    const run = invocation(args);
    assert.equal(run.config, config);
    const command = 'pnpm --dir packages/agent exec vitest run --config ' + config;
    assert.equal(vitestFailure(run, null, 'failed', {}).command, command);
    const row = vitestFailure(run, { file: agentFile, test: 'case' }, 'failed', {});
    assert.equal(row.shard, '8');
    assert.equal(row.command, command + ' ' + agentFile + " -t '^case$'");
  }
  const unsafe = invocation(['--config=../other.ts']);
  assert.equal(vitestFailure(unsafe, null, 'failed', {}).command, 'pnpm --dir packages/agent exec vitest run');
});

test('invalid or absent reports, process failures and inconsistent counts remain failures', t => {
  const f = fixture(t);
  for (const [xml, result, code] of [
    [failed, { status: 0 }, 1],
    [failed.slice(0, -3), { status: 5 }, 5],
    [failed.replace('tests="2"', 'tests="3"'), { status: 0 }, 1],
    ['<!DOCTYPE testsuite>' + passed, { status: 0 }, 1],
    ['<testsuite/>', { status: 0 }, 1],
    ['<testsuite><testcase><skipped/></testcase></testsuite>', { status: 0 }, 1],
    ['', { status: 0 }, 1],
    [undefined, { status: 0 }, 1],
    [undefined, { error: new Error('ENOENT') }, 2],
    [undefined, { status: null, signal: 'SIGTERM' }, 1],
    [passed, { status: 11 }, 11],
  ]) {
    assert.equal(f.run(xml, result), code);
    assert.equal(fs.existsSync(f.receipt), false);
    const row = f.read();
    if (xml === failed) {
      assert.equal(row.test, title);
      assert.match(row.command, /DKG_PROPERTY_SEED=18606/);
    } else {
      assert.equal(row.test, null);
      assert.match(row.command, /^node scripts\/ci\/run-vitest-lanes\.mjs --job tornado-core --row 0$/);
      assert.match(row.message, /missing|could not start|signal|exited/i);
    }
  }
});

test('test titles are literal shell-safe patterns and report contents cannot inject workflow commands', t => {
  const f = fixture(t);
  f.env.GITHUB_RUN_ATTEMPT = '2';
  const name = "uses 'quotes' $(echo danger); \\.*[a-z] | ^ $ +";
  const xml = '<testsuite name="test/auth.test.ts"><testcase name="' + name + '">' +
    '<error><![CDATA[AssertionError: </pre><script>&%0A\n::warning::bad]]></error></testcase></testsuite>';
  assert.equal(f.run(xml, { status: 1 }), 1);
  const row = f.read();
  assert.equal(row.attempt, 2);
  assert.equal(row.test, name);
  assert.equal(row.file, 'test/auth.test.ts');
  assert.match(name, new RegExp(row.command.split(" -t '")[1].slice(0, -1)));
  assert.doesNotMatch(row.command, /\$\(|;|'quotes'/);
  assert.equal(f.annotations.length, 1);
  assert.doesNotMatch(f.annotations[0], /[\r\n]|%0A/);
  assert.doesNotMatch(f.summary(), /<script>|::warning/);
  assert.match(f.summary(), /&lt;script&gt;/);
  const bad = '<testsuite><testcase classname="../../other.ts" name="' + 'Z'.repeat(4000) + '">' +
    '<failure message="bad&#10;::error::%0A"/></testcase></testsuite>';
  assert.equal(f.run(bad, { status: 1 }), 1);
  assert.equal(f.read().file, null);
  assert.ok(f.read().test.length <= 360);
  assert.doesNotMatch(f.annotations[1], /[\r\n]|%0A|,file=/);
  assert.doesNotMatch(f.read().command, /other.ts|ZZZ/);
});

test('replay validates seed and path together, handles signed seeds and rejects bad run metadata', () => {
  const invocation = { laneName: 'storage', args: [] };
  for (const message of [
    '{ seed: 2147483648, path: "1" }', '{ seed: 0, path: "12:;3" }', '{ seed: 0, path: "1::2" }',
    '{ seed: 1, path: "999999999999" }', '{ seed: -2, path: "0:1',
  ]) {
    const row = vitestFailure(invocation, { file, test: title, message }, 'error', {
      GITHUB_REF: 'refs/heads/pr/1', GITHUB_SHA: 'bad', GITHUB_RUN_ID: '5](', GITHUB_RUN_ATTEMPT: '-2',
    });
    assert.equal(row.seed, null);
    assert.equal(row.path, null);
    assert.equal(row.pr, null);
    assert.equal(row.commit, null);
    assert.equal(row.runId, null);
    assert.equal(row.attempt, 1);
    assert.doesNotMatch(row.command, /DKG_PROPERTY/);
  }
  const valid = vitestFailure(invocation, { file, test: title, message: '{ seed: -2147483648, path: "0" }' }, 'error', {});
  assert.equal(valid.seed, -2147483648);
  assert.equal(valid.path, '0');
});

test('a shortened, changed, file-only or file-less title cannot scope a property replay', () => {
  const invocation = { laneName: 'storage' };
  const message = '{ seed: 0, path: "1:2" }';
  const command = 'pnpm --dir packages/storage exec vitest run';
  for (const [testName, display] of [
    ['x'.repeat(361), 'x'.repeat(360)], ['two\u2028lines', 'two lines'], [file, file],
  ]) {
    const row = vitestFailure(invocation, { file, test: testName, message }, 'failed', {});
    assert.equal(row.test, display);
    assert.equal(row.command, command + ' ' + file);
  }
  const fileless = vitestFailure(invocation, { test: title, message }, 'failed', {});
  assert.equal(fileless.test, title);
  assert.equal(fileless.command, command);
});

test('a broken step summary cannot hide the original result or erase the diagnostic', t => {
  const f = fixture(t);
  f.env.GITHUB_STEP_SUMMARY = path.join(f.report, 'no-directory');
  assert.equal(f.run(failed, { status: 19 }), 19);
  assert.equal(f.read().test, title);
  assert.equal(f.annotations.length, 1);
  assert.equal(fs.existsSync(f.receipt), false);
});
