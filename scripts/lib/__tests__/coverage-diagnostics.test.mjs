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
import { COVERAGE_JOBS, coverageReceipt } from '../coverage-artifacts.mjs';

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
  const directory = path.join(root, 'receipts');
  fs.mkdirSync(directory);
  const target = path.join(root, 'coverage-results.json');
  const runId = '1234567';
  const skipped = Object.fromEntries(Object.keys(COVERAGE_JOBS).map(job => [job, { result: 'skipped' }]));
  const run = (job, result, attempt) => {
    const needs = { ...skipped, [job]: { result } };
    const report = path.join(root, 'attempt-' + attempt + '.md');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import { mergeCoverage } from './scripts/ci/merge-coverage.mjs'; process.exitCode = mergeCoverage(...process.argv.slice(1));",
      root, directory], {
      cwd: repo, encoding: 'utf8',
      env: {
        ...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: report, NEEDS_JSON: JSON.stringify(needs),
        GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: String(attempt), COVERAGE_BASE: '',
      },
    });
    return { child, report };
  };
  // An empty plan requires no receipts. A selected package with no
  // receipt, even on a retry of a verified run, must fail verification.
  for (const [index, result] of ['skipped', 'skipped', 'failure', 'cancelled', 'success'].entries()) {
    const attempt = index + 1;
    const { child, report } = run('tornado-core', result, attempt);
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
  // A real single-package lane with one executable statement. Keep revision,
  // fingerprint and job status identical while changing only the hit count.
  const pkg = path.join(root, 'packages/query');
  const file = path.join(pkg, 'src/decision.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(pkg, 'coverage'));
  fs.mkdirSync(path.join(root, 'test-policy'));
  fs.writeFileSync(file, 'export const decision = 42;\n');
  fs.writeFileSync(path.join(root, 'test-policy/coverage-baselines.json'), JSON.stringify({
    packages: { query: { thresholds: { lines: 90, statements: 90, branches: 90, functions: 90 } } },
  }));
  const measure = (hits, attempt) => {
    fs.writeFileSync(path.join(pkg, 'coverage/coverage-final.json'), JSON.stringify({
      [file]: { path: file, s: { 0: hits }, f: {}, b: {}, fnMap: {}, branchMap: {},
        statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 27 } } } },
    }));
    const receipt = coverageReceipt(root, 'query', '0', { executedTests: 1 });
    fs.writeFileSync(path.join(directory, 'query.coverage.json'), JSON.stringify(receipt));
    return run('bura-supporting', 'success', attempt);
  };
  const good = measure(1, 6);
  assert.equal(good.child.status, 0, good.child.stdout + good.child.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')).packages.map(p => p.package), ['query']);
  const bad = measure(0, 7);
  assert.equal(bad.child.status, 1, bad.child.stderr);
  assert.match(bad.child.stdout, /::error title=Coverage below threshold for query::query: lines coverage 0%25 is below 90%25/);
  const summary = fs.readFileSync(bad.report, 'utf8');
  assert.match(summary, /Coverage below threshold for query/);
  assert.match(summary, /query: lines coverage 0% is below 90%/);
  assert.ok(summary.includes('node scripts/ci/coverage-preflight.mjs query'));
  assert.equal(fs.existsSync(target), false);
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
