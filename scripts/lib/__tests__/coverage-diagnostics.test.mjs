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
    return true;
  });
});

test('package floors, invalid measurements and unsafe strings are handled separately', () => {
  const floor = describeCoverageFailure(new CoverageShortfall('rdf-utils: functions coverage 92.56% is below 93%'),
    { name: 'rdf-utils', base: 'HEAD; false' });
  assert.equal(floor.command, 'node scripts/ci/coverage-preflight.mjs rdf-utils');
  assert.equal(presentCoverageFailure(floor).annotations.length, 1);
  const bad = describeCoverageFailure(new Error('missing shard\n::warning::%0A</pre><script>'));
  const { summary, annotations } = presentCoverageFailure(bad);
  assert.match(summary, /evidence incomplete/);
  assert.doesNotMatch(summary, /<script>/);
  assert.doesNotMatch(annotations[0], /\n|%0A/);
  assert.equal(bad.command, undefined);
});

test('coverage stays red for a blocked lane and for absent evidence from a green lane', t => {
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
  for (const result of ['failure', 'cancelled', 'success']) {
    const needs = Object.fromEntries(Object.keys(COVERAGE_JOBS).map(job => [job, { result: 'skipped' }]));
    needs['tornado-core'] = { result };
    const report = path.join(root, result + '.md');
    const target = path.join(root, 'coverage-results.json');
    fs.writeFileSync(target, 'stale');
    const child = spawnSync(process.execPath, [path.join(root, 'scripts/ci/merge-coverage.mjs'), path.join(root, 'scripts/ci')], {
      cwd: repo, encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: report, NEEDS_JSON: JSON.stringify(needs) },
    });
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
  assert.equal(job.steps.find(step => step.with?.name === 'verified-package-coverage').if, 'success()');
});

test('preflight resolves the requested base, refreshes the package and refuses a stale check on failure', () => {
  const calls = [];
  const run = (exe, args) => { calls.push([exe, ...args]); return sha + '\n'; };
  const check = (name, { base }) => calls.push(['check', name, base]);
  preflight(['agent', 'origin/testnet-canary'], { run, check });
  assert.deepEqual(calls[0], ['git', 'rev-parse', '--verify', '--end-of-options', 'origin/testnet-canary^{commit}']);
  assert.deepEqual(calls[1].slice(1), ['--dir', 'packages/agent', 'exec', 'vitest', 'run', '--coverage']);
  assert.deepEqual(calls[2], ['check', 'agent', sha]);
  assert.throws(() => preflight(['../foo'], { run, check }), /usage/);
  assert.throws(() => preflight(['storage'], { run: () => { throw new Error('vitest failed'); }, check }), /vitest failed/);
  assert.equal(calls.length, 3);
});
