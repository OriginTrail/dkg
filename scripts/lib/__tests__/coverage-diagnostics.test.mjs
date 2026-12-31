import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';
import { changedCoverage, CoverageShortfall } from '../../ci/check-coverage.mjs';
import { describeCoverageFailure, presentCoverageFailure } from '../../ci/coverage-diagnostics.mjs';
import { buildVitestJunitInvocation } from '../../ci/run-vitest-junit.mjs';
import { preflight } from '../../ci/coverage-preflight.mjs';
import { COVERAGE_JOBS } from '../ci-lanes.mjs';

const sha = 'a'.repeat(40);

test('a measured changed-line shortfall gives an accurate local command and line annotations', () => {
  const file = 'packages/agent/src/vm-publish-finalized.ts';
  const hits = new Map(Array.from({ length: 140 }, (_, i) => [i + 1, i < 123 ? 1 : 0]));
  const changes = new Map([[file, new Set(hits.keys())]]);
  assert.throws(() => changedCoverage({ lines: new Map([['/repo/' + file, hits]]) }, changes, '/repo', 90), error => {
    assert.ok(error instanceof CoverageShortfall);
    const failure = describeCoverageFailure(error, { name: 'agent', base: sha });
    const { summary, annotations } = presentCoverageFailure(failure);
    assert.match(summary, /123\/140 .*87.86%.*90%/);
    assert.ok(summary.includes('node scripts/ci/coverage-preflight.mjs agent ' + sha));
    assert.ok(annotations[1].includes('file=' + file + ',line=124::'));
    assert.equal(annotations.length, 9);
    assert.deepEqual(failure.uncovered[0], { file, line: 124 });
    assert.ok(error.message.includes(file + ':124'));
    const unsafe = [
      { file: 'packages/agent/../outside.ts', line: 1 },
      { file: file + ',title=bad', line: 1 },
      { file, line: 0 }, { file, line: '1::bad' },
    ];
    assert.deepEqual(presentCoverageFailure({ ...failure, uncovered: unsafe }).annotations, [annotations[0]]);
    return true;
  });
});

test('untrusted coverage text is contained in the annotation and summary', () => {
  const bad = describeCoverageFailure(new Error('missing shard\n\u2028\u2029\u202e::warning::%0A</pre><script>'));
  const { summary, annotations } = presentCoverageFailure(bad);
  assert.match(summary, /evidence incomplete/);
  assert.doesNotMatch(summary, /<script>|[\u2028\u2029\u202e]/);
  assert.match(summary, /&lt;script&gt;/);
  assert.doesNotMatch(annotations[0], /[\n\u2028\u2029\u202e]|%0A/);
  assert.equal(bad.command, undefined);
});

test('successful retries refresh the verified report, blocked lanes and missing evidence stay red', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Use the real merge program with a temporary output location so the test
  // cannot overwrite a concurrent coverage verdict in the working tree.
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'maintenance.auto=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  fs.mkdirSync(path.join(root, 'scripts/ci'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'scripts/lib'), path.join(root, 'scripts/lib'), 'dir');
  for (const script of ['coverage-diagnostics.mjs', 'check-coverage.mjs']) {
    fs.symlinkSync(path.join(repo, 'scripts/ci', script), path.join(root, 'scripts/ci', script));
  }
  fs.copyFileSync(path.join(repo, 'scripts/ci/merge-coverage.mjs'), path.join(root, 'scripts/ci/merge-coverage.mjs'));
  const target = path.join(root, 'coverage-results.json');
  const runId = '1234567';
  // An empty plan requires no receipts. A selected package with no
  // receipt, even on a retry of a verified run, must fail verification.
  for (const [index, result] of ['skipped', 'skipped', 'failure', 'cancelled', 'success'].entries()) {
    const attempt = index + 1;
    const needs = Object.fromEntries(Object.keys(COVERAGE_JOBS).map(job => [job, { result: 'skipped' }]));
    needs['tornado-core'] = { result };
    const report = path.join(root, result + '.md');
    const child = spawnSync(process.execPath, [path.join(root, 'scripts/ci/merge-coverage.mjs'), path.join(root, 'scripts/ci')], {
      cwd: repo, encoding: 'utf8',
      env: {
        ...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: report, NEEDS_JSON: JSON.stringify(needs),
        GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: String(attempt),
      },
    });
    if (result === 'skipped') {
      assert.equal(child.status, 0, child.stderr);
      const verified = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.equal(verified.runId, runId);
      assert.equal(verified.attempt, attempt);
      continue;
    }
    assert.equal(child.status, 1, child.stderr);
    assert.equal(fs.existsSync(target), false);
    const summary = fs.readFileSync(report, 'utf8');
    assert.match(child.stdout, /::error title=Coverage/);
    assert.doesNotMatch(summary, /below threshold/);
    if (result === 'success') assert.match(summary, /missing coverage shards/);
    else assert.ok(summary.includes('tornado-core (' + result + ')'));
  }
  const workflow = parse(fs.readFileSync(path.join(repo, '.github/workflows/ci.yml'), 'utf8'));
  const job = workflow.jobs['coverage-results'];
  assert.equal(job.if, 'always()');
  // Two successful attempts publish the latest verified report under one
  // stable name. A failed attempt skips upload and cannot pass the gate.
  const upload = job.steps.find(step => step.with?.name === 'verified-package-coverage');
  assert.equal(upload.if, 'success()');
  assert.equal(upload.with.overwrite, true);
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.match(upload.with.path, /^coverage-results\.json$/m);
  const gate = workflow.jobs['ci-gate'].steps.find(step => step.name === 'Require the coverage verdict');
  assert.match(gate.env.COVERAGE_RESULT, /needs\.coverage-results\.result/);
  assert.equal(gate.run.trim(), 'test "$COVERAGE_RESULT" = success');
});

test('preflight resolves the requested base, refreshes the package and refuses a stale check on failure', () => {
  const calls = [];
  const run = (exe, args) => { calls.push([exe, ...args]); return sha + '\n'; };
  const check = (name, { base }) => calls.push(['check', name, base]);
  preflight(['agent', 'origin/testnet-canary'], { run, check });
  assert.deepEqual(calls[0], ['git', 'rev-parse', '--verify', '--end-of-options', 'origin/testnet-canary^{commit}']);
  assert.deepEqual(calls[1].slice(1), [
    '--dir', 'packages/agent', 'exec', 'vitest', 'run', '--coverage',
    '--coverage.thresholds.lines=0', '--coverage.thresholds.functions=0',
    '--coverage.thresholds.branches=0', '--coverage.thresholds.statements=0',
  ]);
  assert.deepEqual(calls[2], ['check', 'agent', sha]);
  assert.throws(() => preflight(['../foo'], { run, check }), /usage/);
  assert.throws(() => preflight(['storage'], { run: () => { throw new Error('vitest failed'); }, check }), /vitest failed/);
  assert.equal(calls.length, 3);
});

test('preflight prepares Prime Agent and shares collection arguments with CI without its reporters', () => {
  const calls = [];
  const name = 'adapter-prime-agent';
  preflight([name], { run: (exe, args) => calls.push([exe, ...args]), check: () => {} });
  const ci = buildVitestJunitInvocation(['--lane', name], { coverage: true });
  assert.deepEqual(calls[0], [ci.command, '--dir', 'packages/' + name, 'run', 'build:extension']);
  const reporters = ci.args.indexOf('--reporter=default');
  assert.ok(reporters > 0);
  assert.deepEqual(calls[1], [ci.command, '--dir', 'packages/' + name, ...ci.args.slice(2, reporters)]);
});
