import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { inspectJunitResults } from '../junit-results.mjs';
import {
  baselineFromDiagnostics,
  compareOxlintBaseline,
  executeOxlint,
  runOxlintBaseline,
} from '../../ci/check-oxlint-baseline.mjs';
import {
  buildVitestJunitInvocation,
  runVitestJunit,
} from '../../ci/run-vitest-junit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const readRepositoryFile = (filePath) => fs.readFileSync(path.join(REPO_ROOT, filePath), 'utf8');
const parseRepositoryYaml = (filePath) => parseYaml(readRepositoryFile(filePath));

const JUNIT_UPLOAD_PATTERN = 'packages/*/test-results/*.xml';

function validateJunitUploadCoverage(workflow) {
  const uploadsByJob = new Map();
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    const runnerSteps = (job.steps ?? []).filter(
      (step) => typeof step?.run === 'string' && /run-vitest-(?:junit|lanes)\.mjs/.test(step.run),
    );
    const uploads = (job.steps ?? []).filter(
      (step) => step?.uses === './.github/actions/upload-vitest-junit',
    );
    if (runnerSteps.length === 0) {
      if (uploads.length > 0) throw new Error(`${jobName} uploads JUnit without running the shared runner`);
      continue;
    }
    if (uploads.length !== 1) {
      throw new Error(`${jobName} must define exactly one Vitest JUnit upload step`);
    }
    for (const step of runnerSteps) assert.doesNotMatch(step.run, /--reporter=junit/);
    uploadsByJob.set(jobName, uploads);
  }

  return uploadsByJob;
}

test('shared Vitest runner derives sharded and unsharded package reports', () => {
  const sharded = buildVitestJunitInvocation([
    '--lane', 'chain', '--shard', '2', '--', 'test/example.test.ts',
  ]);
  assert.deepEqual(sharded.args.slice(2), [
    'exec',
    'vitest',
    'run',
    'test/example.test.ts',
    '--reporter=default',
    '--reporter=junit',
    '--outputFile.junit=test-results/chain-2.xml',
  ]);
  assert.equal(sharded.output, 'test-results/chain-2.xml');

  const unsharded = buildVitestJunitInvocation(['--lane', 'core']);
  assert.deepEqual(unsharded.args.slice(2), [
    'exec',
    'vitest',
    'run',
    '--reporter=default',
    '--reporter=junit',
    '--outputFile.junit=test-results/core.xml',
  ]);
  assert.equal(unsharded.output, 'test-results/core.xml');
  assert.throws(
    () => buildVitestJunitInvocation(['--lane', 'chain', '--shard', 'two']),
    /--shard must be numeric/,
  );
  assert.throws(
    () => buildVitestJunitInvocation(['--lane', '../core']),
    /package directory name/,
  );
  assert.throws(
    () => buildVitestJunitInvocation(['--lane', 'does-not-exist']),
    /package\.json does not exist/,
  );
  assert.throws(
    () => buildVitestJunitInvocation([
      '--lane', 'core', '--', '--reporter=verbose',
    ]),
    /managed by the shared CI runner/,
  );

  const nonVitestScript = buildVitestJunitInvocation(['--lane', 'core'], {
    readPackageJson: () => ({
      scripts: { test: 'node scripts/test.mjs' },
      devDependencies: { vitest: '^4.0.18' },
    }),
  });
  assert.deepEqual(nonVitestScript.args.slice(2, 5), ['exec', 'vitest', 'run'],
    'the CI runner owns Vitest and must not invoke an opaque package test script');
  assert.throws(
    () => buildVitestJunitInvocation(['--lane', 'core'], {
      readPackageJson: () => ({ scripts: { test: 'node scripts/test.mjs' } }),
    }),
    /must declare Vitest as a devDependency/,
  );
});

test('every shared JUnit runner job uploads convention-derived reports', () => {
  const workflow = parseRepositoryYaml('.github/workflows/ci.yml');
  const uploadsByJob = validateJunitUploadCoverage(workflow);
  assert.equal(uploadsByJob.size, 8);
  for (const [, [step]] of uploadsByJob) {
    assert.equal(step.if, 'always()');
    assert.equal(typeof step.with?.['artifact-name'], 'string');
    assert.deepEqual(Object.keys(step.with), ['artifact-name']);
  }

  const mismatchedWorkflow = structuredClone(workflow);
  mismatchedWorkflow.jobs['tornado-publisher'].steps = mismatchedWorkflow.jobs[
    'tornado-publisher'
  ].steps.filter(
    (step) => step?.uses !== './.github/actions/upload-vitest-junit',
  );
  assert.throws(
    () => validateJunitUploadCoverage(mismatchedWorkflow),
    /tornado-publisher must define exactly one Vitest JUnit upload step/,
  );

  const uploadAction = parseRepositoryYaml('.github/actions/upload-vitest-junit/action.yml');
  assert.equal(uploadAction.runs.using, 'composite');
  assert.equal(uploadAction.runs.steps.length, 2);
  const [upload, failures] = uploadAction.runs.steps;
  assert.equal(failures.uses, upload.uses);
  assert.equal(failures['continue-on-error'], true);
  assert.equal(upload['continue-on-error'] ?? false, false);
  assert.equal(failures.with.name, 'failure-${{ github.run_attempt }}-${{ inputs.artifact-name }}');
  assert.equal(failures.with.path, 'packages/*/test-results/*.failure.json');
  assert.equal(failures.if, `always() && hashFiles('${failures.with.path}') != ''`);
  assert.equal(failures.with.overwrite, undefined);
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
  assert.deepEqual(upload.with, {
    name: '${{ inputs.artifact-name }}',
    path: `${JUNIT_UPLOAD_PATTERN}\npackages/*/test-results/*.coverage.json\npackages/adapter-hermes/coverage-python/\n`,
    'retention-days': 14,
    'if-no-files-found': 'ignore',
    // A re-run shard replaces its earlier artifact: two artifacts under one
    // name let the coverage job read the failed attempt's, which has no
    // coverage file ("missing coverage shards").
    overwrite: true,
  });
  for (const report of [
    'packages/example/test-results/example.xml',
    'packages/example/test-results/example-1.xml',
  ]) {
    assert.equal(path.posix.matchesGlob(report, upload.with.path.split('\n')[0]), true);
  }
});

test('shared JUnit runner creates reports and propagates child failures', (t) => {
  const reportPath = path.join(REPO_ROOT, 'packages/rdf-utils/test-results/rdf-utils.xml');
  t.after(() => {
    fs.rmSync(reportPath, { force: true });
    fs.rmSync(reportPath.replace(/\.xml$/, '.failure.json'), { force: true });
  });

  const passed = runVitestJunit([
    '--lane', 'rdf-utils', '--', 'test/rdf-literal.test.ts',
  ]);
  assert.equal(passed, 0);
  const report = fs.readFileSync(reportPath, 'utf8');
  const execution = inspectJunitResults(report);
  assert.ok(execution.executedTests > 0);
  assert.equal(execution.skippedTests, 0);
  assert.match(report, /<testsuite\s+name="test\/rdf-literal\.test\.ts"/);

  const failed = runVitestJunit([
    '--lane', 'rdf-utils', '--', 'test/does-not-exist.test.ts',
  ]);
  assert.notEqual(failed, 0, 'a failing package test must remain CI-gating');

  assert.equal(runVitestJunit(['--lane', 'rdf-utils'], {
    spawnProcess: () => ({ status: 0, signal: null }),
  }), 1, 'a successful child without JUnit XML must fail closed');
  assert.equal(runVitestJunit(['--lane', 'rdf-utils'], {
    spawnProcess: () => ({ status: null, signal: 'SIGTERM' }),
  }), 1);
  assert.equal(runVitestJunit(['--lane', 'rdf-utils'], {
    spawnProcess: () => ({ status: null, signal: null, error: new Error('spawn ENOENT') }),
  }), 2);
});

test('coverage is aggregated from required test lanes without a duplicate workflow', () => {
  const workflow = parseRepositoryYaml('.github/workflows/ci.yml');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '.github/workflows/node-coverage.yml')), false);
  assert.ok(workflow.on.merge_group !== undefined);
  assert.ok(workflow.on.workflow_dispatch.inputs.profile.options.includes('nightly-equivalent'));
  const merge = workflow.jobs['coverage-results'];
  assert.equal(merge.if, 'always()');
  assert.equal(merge['continue-on-error'], undefined);
  assert.ok(workflow.jobs['ci-gate'].needs.includes('coverage-results'));
  const predicate = workflow.jobs['ci-gate'].steps.find((step) => step.name === 'Require the coverage verdict');
  assert.match(predicate.run, /test "\$COVERAGE_RESULT" = success/);
  for (const job of ['tornado-core', 'tornado-publisher', 'tornado-agent', 'bura-cli', 'bura-supporting', 'kosava-node-ui', 'kosava-supporting', 'kosava-hardhat-plugins']) {
    assert.ok(merge.needs.includes(job));
    assert.equal(workflow.jobs[job].env.DKG_CI_COVERAGE, '1');
  }
  const turbo = JSON.parse(readRepositoryFile('turbo.json'));
  for (const file of ['vitest.coverage.ts', 'scripts/lib/coverage-scope.mjs', 'scripts/ci/check-coverage.mjs', 'test-policy/coverage-baselines.json']) {
    assert.ok(turbo.tasks['test:coverage'].inputs.includes(`$TURBO_ROOT$/${file}`));
  }
});

test('Oxlint baseline fingerprints accepted diagnostics and fails closed on runner errors', () => {
  const known = {
    code: 'eslint(no-unused-vars)',
    filename: 'packages/a/src/a.ts',
    severity: 'warning',
    message: "Identifier 'knownValue' is declared but never used.",
    sourceText: 'const knownValue = 1;',
    labels: [{
      label: "'knownValue' is declared here",
      span: { offset: 6, length: 10, line: 1, column: 7 },
    }],
  };
  const baseline = baselineFromDiagnostics([known]);
  assert.equal(compareOxlintBaseline({ diagnostics: [known], baseline }).ok, true);
  assert.equal(compareOxlintBaseline({
    diagnostics: [{
      ...known,
      sourceText: '\n\nconst knownValue = 1;',
      labels: [{
        ...known.labels[0],
        span: { offset: 8, length: 10, line: 3, column: 7 },
      }],
    }],
    baseline,
  }).ok, true, 'unrelated line movement must preserve an accepted diagnostic fingerprint');

  const reduced = compareOxlintBaseline({ diagnostics: [], baseline });
  assert.equal(reduced.ok, true, 'removing known debt must not break lint');
  assert.equal(reduced.reductions.length, 1);

  const newPath = compareOxlintBaseline({
    diagnostics: [known, { ...known, filename: 'packages/b/src/new.ts' }],
    baseline,
  });
  assert.equal(newPath.ok, false);
  assert.deepEqual(newPath.regressions[0], {
    rule: 'eslint(no-unused-vars)',
    path: 'packages/b/src/new.ts',
    message: known.message,
    evidence: [{ label: "'knownValue' is declared here", source: 'knownValue' }],
    current: 1,
    allowed: 0,
  });
  const replacement = {
    ...known,
    message: "Identifier 'replacement' is declared but never used.",
    sourceText: 'const replacement = 1;',
    labels: [{
      label: "'replacement' is declared here",
      span: { offset: 6, length: 11, line: 1, column: 7 },
    }],
  };
  const replaced = compareOxlintBaseline({ diagnostics: [replacement], baseline });
  assert.equal(replaced.ok, false,
    'a same-rule warning replacement in the same file must not consume old baseline capacity');
  assert.equal(replaced.regressions[0].message, replacement.message);
  assert.equal(replaced.reductions[0].message, known.message);

  const generated = baselineFromDiagnostics([
    known,
    known,
    {
      ...known,
      code: 'unicorn(prefer-string-starts-ends-with)',
      filename: 'packages/b.ts',
    },
  ]);
  assert.equal(generated.version, 2);
  assert.deepEqual(Object.values(generated.rules['eslint(no-unused-vars)'][
    'packages/a/src/a.ts'
  ]), [2]);
  assert.deepEqual(Object.values(generated.rules['unicorn(prefer-string-starts-ends-with)'][
    'packages/b.ts'
  ]), [1]);
  const roundTripped = JSON.parse(JSON.stringify(generated));
  assert.equal(compareOxlintBaseline({
    diagnostics: [known, known, {
      ...known,
      code: 'unicorn(prefer-string-starts-ends-with)',
      filename: 'packages/b.ts',
    }],
    baseline: roundTripped,
  }).ok, true, 'deterministic nested baseline must survive JSON round-trip');
  assert.equal(runOxlintBaseline([], {
    spawnProcess: () => ({
      status: 0,
      signal: null,
      stdout: JSON.stringify({ diagnostics: [{
        ...known,
        filename: 'scripts/ci/new-lint-debt.mjs',
      }] }),
    }),
  }), 1, 'the real lint entrypoint must reject a warning outside the checked-in baseline');

  assert.throws(
    () => executeOxlint(() => ({ status: null, signal: null, error: new Error('spawn ENOENT') })),
    /spawn ENOENT/,
  );
  assert.throws(
    () => executeOxlint(() => ({ status: null, signal: 'SIGTERM' })),
    /terminated by SIGTERM/,
  );
  assert.throws(
    () => executeOxlint(() => ({
      status: 42,
      signal: null,
      stdout: JSON.stringify({ diagnostics: [] }),
    })),
    /status 42 without error diagnostics/,
  );
});

test('CI keeps one explicit repository lint gate', () => {
  const workflow = parseRepositoryYaml('.github/workflows/ci.yml');
  const lintSteps = Object.values(workflow.jobs).flatMap((job) => (
    (job.steps ?? []).filter((step) => step?.run === 'pnpm lint')
  ));
  assert.deepEqual(lintSteps.map((step) => step.name), [
    'Lint source and repository tooling',
  ]);
});


test('required CI rejects a stale private workspace version before installing dependencies', (t) => {
  const steps = parseRepositoryYaml('.github/workflows/ci.yml').jobs.build.steps;
  const gate = steps.find((step) => step.name === 'Verify release workspace versions');
  assert.ok(gate, 'required CI must check the complete release version set');
  assert.equal(gate.if, undefined);
  assert.notEqual(gate['continue-on-error'], true);
  assert.ok(steps.indexOf(gate) < steps.findIndex((step) => step.name === 'Install dependencies'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-version-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of [
    'scripts/release-packages.mjs', 'scripts/lib/release-policy.mjs',
    'scripts/lib/release-process.mjs', 'scripts/lib/build-info.mjs',
    'scripts/copy-cli-runtime-assets.mjs', 'packages/cli/blazegraph-image-metadata.cjs',
    'packages/storage/blazegraph-namespace-contract.cjs',
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'dkg-v10', private: true, version: '1.2.3' }));
  const manifest = path.join(root, 'packages/kafka-source/package.json');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  const writeVersion = (version) => fs.writeFileSync(manifest, JSON.stringify({
    name: '@origintrail-official/dkg-source-kafka', private: true, version,
  }));
  const execute = () => spawnSync('bash', ['-e', '-c', gate.run], { cwd: root, encoding: 'utf8' });
  writeVersion('0.1.0');
  const refused = execute();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /packages\/kafka-source\/package.json: 0\.1\.0/);
  writeVersion('1.2.3');
  const accepted = execute();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /version check passed: 2 package.json files at 1\.2\.3/);
});
