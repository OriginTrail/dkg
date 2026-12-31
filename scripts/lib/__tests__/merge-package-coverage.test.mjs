import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergePackageCoverage } from '../merge-package-coverage.mjs';
import { checkPackageCoverage } from '../../ci/check-coverage.mjs';
import { describeCoverageFailure, presentCoverageFailure } from '../../ci/coverage-diagnostics.mjs';
import { preflight } from '../../ci/coverage-preflight.mjs';

test('shards merge hit maps, retain untouched source and enforce package floors', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-merge-coverage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'packages/core');
  fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'test-policy'));
  const span = (line) => ({ start: { line, column: 0 }, end: { line, column: 25 } });
  const file = 'packages/core/src/decision.ts';
  const untouched = 'packages/core/src/untouched.ts';
  fs.writeFileSync(path.join(root, file), 'export const a = 1;\nexport const b = 2;\n');
  fs.writeFileSync(path.join(root, untouched), 'export const c = 3;\n');
  const coverage = (filename, hits) => ({ path: filename, statementMap: Object.fromEntries(hits.map((_, i) => [i, span(i + 1)])), s: Object.fromEntries(hits.map((hit, i) => [i, hit])), fnMap: {}, f: {}, branchMap: {}, b: {} });
  const receipts = [[1, 0], [0, 1]].map((hits) => ({ package: 'core', coverage: { [file]: coverage(file, hits), [untouched]: coverage(untouched, [0]) } }));
  const map = mergePackageCoverage(root, 'core', receipts);
  assert.deepEqual(map.fileCoverageFor(path.join(root, file)).s, { 0: 1, 1: 1 });
  assert.equal(map.getCoverageSummary().lines.pct, 66.66);
  const lcov = fs.readFileSync(path.join(directory, 'coverage/lcov.info'), 'utf8');
  assert.match(lcov, /SF:src\/decision.ts\n/);
  const untouchedRecord = lcov.split('end_of_record').find((record) => record.includes('SF:src/untouched.ts\n'));
  assert.match(untouchedRecord, /^DA:1,0$/m);
  const policy = { packages: { core: { thresholds: { lines: 66, statements: 66, functions: 100, branches: 100 } } } };
  const writePolicy = () => fs.writeFileSync(path.join(root, 'test-policy/coverage-baselines.json'), JSON.stringify(policy));
  writePolicy();
  assert.equal(checkPackageCoverage('core', { root }).sourceFiles, 2);
  const measured = expected => error => {
    const failure = describeCoverageFailure(error, { name: 'core', base: 'HEAD; false' });
    assert.equal(failure.title, 'Coverage below threshold for core');
    assert.match(failure.details, expected);
    assert.equal(failure.command, 'node scripts/ci/coverage-preflight.mjs core');
    assert.equal(presentCoverageFailure(failure).annotations.length, 1);
    return true;
  };
  const incomplete = expected => error => {
    const failure = describeCoverageFailure(error, { name: 'core' });
    assert.match(failure.title, /evidence incomplete or invalid/);
    assert.match(failure.details, expected);
    assert.equal(failure.command, undefined);
    return true;
  };
  policy.packages.core.thresholds.lines = 67; writePolicy();
  // A passing suite below the floor must reach the same verifier as CI.
  assert.throws(() => preflight(['core'], {
    run: (_exe, args) => {
      assert.ok(args.includes('--coverage.thresholds.lines=0'));
      mergePackageCoverage(root, 'core', receipts);
    },
    check: name => checkPackageCoverage(name, { root }),
  }), measured(/lines coverage 66.66% is below 67/));
  policy.packages.core.thresholds.lines = 66;
  policy.packages.core.preservedFiles = { 'src/untouched.ts': { lines: 1 } }; writePolicy();
  const check = () => checkPackageCoverage('core', { root });
  assert.throws(check, measured(/preserved lines floor/));

  const summary = path.join(directory, 'coverage/coverage-summary.json');
  const report = JSON.parse(fs.readFileSync(summary, 'utf8'));
  delete report[path.join(root, untouched)].lines.pct;
  fs.writeFileSync(summary, JSON.stringify(report));
  assert.throws(check, incomplete(/missing or invalid preserved lines/));
  delete report.total.functions.pct;
  fs.writeFileSync(summary, JSON.stringify(report));
  assert.throws(check, incomplete(/missing or invalid functions/));
  const escaped = [{ package: 'core', coverage: { 'packages/core/src/../../secret.ts': coverage('secret.ts', [1]) } }];
  assert.throws(() => mergePackageCoverage(root, 'core', escaped), /escaped production source/);
  assert.throws(() => mergePackageCoverage(root, 'core', []), /no coverage to merge/);
});
