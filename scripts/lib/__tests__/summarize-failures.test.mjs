import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { vitestFailure } from '../../ci/vitest-failure.mjs';
import { failureSummary, readFailures } from '../../ci/summarize-failures.mjs';

const run = { runId: '52209735892', commit: 'a'.repeat(40), attempt: 1 };
const row = {
  ...run, titleId: 'b'.repeat(64), lane: 'storage', file: 'test/read-graph-membership.test.ts', test: 'read-graph membership > equals the view route',
  seed: 18606, path: '1676:1:0:5', message: 'expected true to be false', pr: 123, failedAt: '2026-12-28T02:36:46.000Z',
};
const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let index = 0;
  return {
    dir, write: data => fs.writeFileSync(path.join(dir, ++index + '.failure.json'), JSON.stringify(data)),
  };
};

test('writer and reader share CI identity, replay bounds and a command-free summary record', t => {
  const f = fixture(t);
  const env = {
    GITHUB_RUN_ID: '9876543210123456', GITHUB_SHA: run.commit, GITHUB_RUN_ATTEMPT: '2',
    GITHUB_REF: 'refs/pull/123/merge',
  };
  const write = (seed, replayPath, metadata = env) => vitestFailure({ laneName: row.lane }, {
    file: row.file, test: row.test, message: 'failure\n{ seed: ' + seed + ', path: "' + replayPath + '" }',
  }, 'failed', metadata);
  const record = write(-2147483648, '2147483647:0');
  assert.equal(record.runId, env.GITHUB_RUN_ID);
  assert.equal(record.pr, 123);
  assert.equal(record.attempt, 2);
  assert.match(record.command, /DKG_PROPERTY_SEED=-2147483648 DKG_PROPERTY_PATH=2147483647:0/);
  f.write({ ...record, extra: 'untrusted' });
  const parsed = readFailures(f.dir);
  assert.equal(parsed.invalid, 0);
  const { command, shard, ...expected } = record;
  assert.ok(command && shard);
  assert.deepEqual(parsed.reports, [expected]);
  assert.match(failureSummary(parsed, record), /seed -2147483648, path 2147483647:0/);

  const invalid = fixture(t);
  for (const runId of ['0', '98765432101234567', 1234]) {
    const local = write(0, '0', { ...env, GITHUB_RUN_ID: runId });
    assert.equal(local.runId, null);
    invalid.write({ ...record, runId });
  }
  const local = write(0, '0', {});
  assert.equal(local.attempt, 1);
  assert.equal(local.commit, null);
  assert.equal(local.runId, null);
  invalid.write(local);
  assert.deepEqual(readFailures(invalid.dir), { reports: [], invalid: 4 });

  const malformed = fixture(t);
  for (const [seed, path] of [[2147483648, '0'], [1, '2147483648'], [1, '1::2'], [1, '1:'.repeat(80) + '1']]) {
    const bad = write(seed, path);
    assert.equal(bad.seed, null);
    assert.equal(bad.path, null);
    malformed.write({ ...record, seed, path, file: '../unsafe.ts', pr: '123' });
  }
  const records = readFailures(malformed.dir);
  assert.equal(records.reports.length, 4);
  for (const bad of records.reports) {
    assert.equal(bad.seed, null);
    assert.equal(bad.path, null);
    assert.equal(bad.file, null);
    assert.equal(bad.pr, null);
  }
});

test('a green retry shows the original failure without treating unrelated artifacts as current', t => {
  const f = fixture(t);
  f.write({ ...row, runId: '432', message: 'wrong workflow' });
  f.write({ ...row, commit: 'b'.repeat(40), message: 'wrong SHA' });
  f.write({ ...row, attempt: 3, message: 'future' });
  f.write({ ...row, message: 'later report', failedAt: '2026-12-28T02:37:22Z' });
  f.write(row);
  const text = failureSummary(readFailures(f.dir), { ...run, attempt: 2 });
  assert.match(text, /Attempt 1.*earlier/);
  assert.match(text, /No test failure report for this attempt/);
  assert.match(text, /seed 18606, path 1676:1:0:5/);
  const first = text.indexOf(row.message);
  const later = text.indexOf('later report');
  assert.ok(first >= 0 && later > first);
  assert.ok(text.includes('https://github.com/OriginTrail/dkg/actions/runs/' + run.runId + '/attempts/1'));
  assert.doesNotMatch(text, /wrong workflow|wrong SHA|future/);
  assert.match(failureSummary(readFailures(f.dir + '-missing'), { ...run, attempt: 2 }), /First-attempt evidence is unavailable/);
});

test('only earlier observations of the same package, file and test on a different PR match', t => {
  const f = fixture(t), history = fixture(t);
  f.write(row);
  const old = { ...row, pr: 100, runId: '111', failedAt: '2026-12-24T02:36:46Z' };
  history.write(old);
  history.write({ ...old, pr: 101, lane: 'publisher' });
  history.write({ ...old, pr: 102, test: 'different test' });
  history.write({ ...old, pr: 103, file: 'other.ts' });
  history.write({ ...old, pr: 104, failedAt: '2026-12-29T02:36:46Z' });
  history.write({ ...old, pr: row.pr });
  const text = failureSummary(readFailures(f.dir), { ...run, history: readFailures(history.dir) });
  assert.ok(text.includes('[#100](https://github.com/OriginTrail/dkg/pull/100)'));
  const fork = failureSummary(readFailures(f.dir), { ...run, history: readFailures(history.dir), repository: 'example/dkg-fork' });
  assert.ok(fork.includes('[#100](https://github.com/example/dkg-fork/pull/100)'));
  assert.ok(fork.includes('https://github.com/example/dkg-fork/actions/runs/' + run.runId + '/attempts/1'));
  assert.doesNotMatch(text, /#10[1234]|#123/);
});

test('only identical full titles match across PRs when display text collides', t => {
  const current = fixture(t), history = fixture(t);
  const record = (title, pr) => ({
    ...vitestFailure({ laneName: row.lane }, { file: row.file, test: title, message: row.message }, 'failed', {
      GITHUB_RUN_ID: pr === row.pr ? run.runId : String(pr), GITHUB_SHA: run.commit, GITHUB_REF: 'refs/pull/' + pr + '/merge',
    }),
    failedAt: pr === row.pr ? row.failedAt : '2026-12-24T02:36:46Z',
  });
  const prefix = 'X'.repeat(360);
  const first = record(prefix + ' case A', row.pr);
  const second = record(prefix + ' case B', 101);
  assert.equal(first.test, second.test);
  assert.notEqual(first.titleId, second.titleId);
  current.write(first);
  const match = record(prefix + ' case A', 100);
  history.write(match);
  history.write(match);
  history.write(second);
  history.write({ ...match, pr: 102, titleId: undefined });
  history.write({ ...match, pr: 103, titleId: '</pre><script>' });
  current.write(record('parameter\nvalue', row.pr));
  history.write(record('parameter value', 104));
  const text = failureSummary(readFailures(current.dir), { ...run, history: readFailures(history.dir) });
  assert.equal(text.match(/#100/g)?.length, 1);
  assert.doesNotMatch(text, /#10[1234]|<script>|case A|case B/);
  assert.ok(!text.includes(first.titleId));
});

test('malformed diagnostics, commands and markup cannot become trusted output', t => {
  const f = fixture(t);
  f.write({ ...row, message: '</pre><script>\n\u2028\u2029\u202e::error::hello', command: 'untrusted command' });
  f.write({ ...row, lane: 'made-up' });
  fs.writeFileSync(path.join(f.dir, 'junk.failure.json'), '{');
  f.write({ ...row, test: 'x'.repeat(40000) });
  const records = readFailures(f.dir);
  assert.equal(records.invalid, 3);
  assert.equal(records.reports.length, 1);
  const text = failureSummary(records, run);
  assert.doesNotMatch(text, /<script>|[\u2028\u2029\u202e]|\n::error|untrusted command/);
  assert.throws(() => failureSummary(records, { ...run, runId: 'hello' }));
});

test('diagnostics run on failure and retries and cannot replace coverage verification', () => {
  const workflow = parse(fs.readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const job = workflow.jobs['coverage-results'];
  const [download, summary] = job.steps.slice(-2);
  assert.equal(download.with.pattern, 'failure-*-vitest-*');
  assert.match(summary.run, /summarize-failures\.mjs/);
  for (const step of [download, summary]) {
    // A failed first attempt and a successful retry both collect diagnostics.
    // A successful first attempt skips the download and summary.
    assert.equal(step.if, "always() && (failure() || github.run_attempt != '1')");
    assert.equal(step['continue-on-error'], true);
  }
  const merge = job.steps.find(step => step.run?.includes('merge-coverage.mjs'));
  assert.ok(merge);
  assert.equal(merge['continue-on-error'], undefined);
});
