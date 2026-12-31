import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { failureSummary, readFailures } from '../../ci/summarize-failures.mjs';

const run = { runId: '52209735892', commit: 'a'.repeat(40), attempt: 1 };
const row = {
  ...run, lane: 'storage', file: 'test/read-graph-membership.test.ts', test: 'read-graph membership > equals the view route',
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
  assert.ok(text.indexOf(row.message) < text.indexOf('later report'));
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
  assert.match(text, /#100/);
  assert.doesNotMatch(text, /#10[1234]|#123/);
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
    assert.match(step.if, /always\(\).*failure\(\).*github.run_attempt/);
    assert.equal(step['continue-on-error'], true);
  }
  const merge = job.steps.find(step => step.run?.includes('merge-coverage.mjs'));
  assert.ok(merge);
  assert.equal(merge['continue-on-error'], undefined);
});
