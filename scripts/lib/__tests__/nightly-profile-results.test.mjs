import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parse } from 'yaml';
import { browserExecutions, summarizeNightlyProfile } from '../../ci/nightly-profile-results.mjs';
import { resolveCiProfile } from '../../ci/resolve-ci-profile.mjs';
import { TRUSTED_CI_CONTROLLER_SHA } from './ci-plan-fixtures.mjs';

// Independent acceptance contract: do not import the verifier's requirement list.
const LIFECYCLE_FILE = 'devnet-local/wm-swm-vm-lifecycle.devnet.spec.ts';
const LIFECYCLE_TESTS = [
  'creates WM assertion on devnet CG',
  'promotes assertion to SWM',
  'full WM → SWM → VM pipeline mints a confirmed on-chain kaId',
  'published entity label appears in VM layer after refresh',
  'operations view loads after publish activity',
  'update endpoint requires a precomputed attestation for on-chain update',
];
const LIFT_TEST = 'generated claim, validate, finalize and restart sequences preserve durable lifecycle state';
const subject = 'a'.repeat(40);
const runId = '40079149573';
const workflow = parse(fs.readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
function packet() {
  return {
    profile: { ...resolveCiProfile({ eventName: 'schedule', runNumber: '13064' }), subject, runId, attempt: '1', repository: 'OriginTrail/dkg', workflow: 'CI' },
    needs: Object.fromEntries(['changes', 'tornado-publisher', 'kosava-node-ui-e2e'].map(job => [job, { result: 'success' }])),
    browsers: Array.from({ length: 7 }, (_, index) => ({ shard: index + 1,
      runtime: { subject, runId, attempt: '1', profile: 'nightly-equivalent', managedLocal: true, seed: '13064', requestedTrials: '1000' },
      tests: (index === 2 ? LIFECYCLE_TESTS : ['another test']).map(title => ({
      title, identity: title, file: index === 2 ? LIFECYCLE_FILE : 'other.spec.ts', project: 'real-node', expectedStatus: 'passed',
      attempts: [{ status: 'passed', durationMs: 10 }],
    })) })),
    campaigns: [{ schemaVersion: 1, identity: LIFT_TEST, subject, runId, profile: 'nightly-equivalent', status: 'passed',
      seed: 13064, requestedTrials: 1000, completedTrials: 1000, interrupted: false, numSkips: 0, durationMs: 42000 }],
  };
}

test('complete actual executions certify; missing/skipped/cancelled/zero discovery never do', () => {
  assert.equal(summarizeNightlyProfile(packet()).status, 'passed');
  const mutations = [
    p => { p.browsers = []; },
    p => { p.browsers[0].tests = []; },
    p => { p.browsers[2].tests.pop(); },
    p => { p.browsers[2].tests[0].attempts = []; },
    p => { p.browsers[2].tests[0].attempts[0].status = 'skipped'; },
    p => { p.browsers[2].tests[0].expectedStatus = 'failed'; },
    p => { p.browsers[2].tests[0].attempts[0].status = 'timedOut'; },
    p => { p.browsers[2].tests[0].attempts[0].status = 'interrupted'; },
    p => { p.campaigns = []; },
    p => { p.campaigns[0].status = 'running'; },
    p => { p.campaigns[0].status = 'failed'; },
    p => { p.campaigns[0].completedTrials = 999; },
    p => { p.campaigns[0].seed = 1; },
    p => { p.campaigns[0].subject = 'b'.repeat(40); },
    p => { p.campaigns[0].interrupted = true; },
    p => { p.campaigns[0].numSkips = 1; },
    p => { delete p.needs['tornado-publisher']; },
    p => { p.needs['kosava-node-ui-e2e'].result = 'cancelled'; },
  ];
  for (const mutate of mutations) {
    const input = packet(); mutate(input);
    assert.equal(summarizeNightlyProfile(input).status, 'failed', String(mutate));
  }
});

for (const [field, wrong] of Object.entries({
  subject: 'b'.repeat(40), runId: '40079149574', profile: 'standard',
  managedLocal: false, seed: '640905', requestedTrials: '100',
})) {
  test(`browser evidence must match the resolved ${field}`, () => {
    for (const value of [wrong, undefined]) {
      const input = packet(); input.browsers[0].runtime[field] = value;
      const result = summarizeNightlyProfile(input);
      assert.equal(result.status, 'failed');
      assert.ok(result.errors.includes('Browser shard 1 does not match the resolved profile'));
    }
  });
}

test('invalid profile settings retain missing browser and failed campaign diagnostics', () => {
  const input = packet(); input.profile.requestedTrials = 100;
  input.browsers = []; input.campaigns[0].status = 'failed';
  const result = summarizeNightlyProfile(input);
  assert.equal(result.status, 'failed');
  assert.match(result.errors.join('\n'), /inconsistent settings/);
  assert.match(result.errors.join('\n'), /browser shard/);
  assert.match(result.errors.join('\n'), /campaign failed/);
});

test('both profiles require a valid resolved record and nonempty run identity', () => {
  for (const profile of ['standard', 'nightly-equivalent']) {
    const input = packet();
    input.profile = { ...input.profile, ...resolveCiProfile({ eventName: 'workflow_dispatch', profile, seed: '13064' }) };
    assert.equal(summarizeNightlyProfile(input).status, 'passed');
    for (const bad of [{ runId: undefined }, { runId: '' }, { seed: '13064' }, { seed: 2147483648 }, { schemaVersion: 2 }]) {
      assert.equal(summarizeNightlyProfile({ ...input, profile: { ...input.profile, ...bad } }).status, 'failed');
    }
  }
});

for (const title of LIFECYCLE_TESTS) {
  test(`certification requires an executed pass for ${title}`, () => {
    for (const mode of ['missing', 'skipped', 'no attempts', 'expected failure']) {
      const input = packet();
      const tests = input.browsers[2].tests;
      const scenario = tests.find(test => test.title === title);
      if (mode === 'missing') tests.splice(tests.indexOf(scenario), 1);
      if (mode === 'skipped') scenario.attempts[0].status = 'skipped';
      if (mode === 'no attempts') scenario.attempts = [];
      if (mode === 'expected failure') scenario.expectedStatus = 'failed';
      const result = summarizeNightlyProfile(input);
      assert.equal(result.status, 'failed', mode);
      assert.ok(result.errors.includes(`Required lifecycle scenario did not pass exactly once: ${title}`), mode);
    }
  });
}

test('every dashboard spec that only the nightly runs has to run, without a skipped test', () => {
  const localSpecs = ['messages.devnet.spec.ts', LIFECYCLE_FILE.split('/')[1]];
  const messages = { title: 'a message', identity: 'a message', file: `devnet-local/${localSpecs[0]}`, project: 'real-node', expectedStatus: 'passed' };
  const verdict = (tests) => {
    const input = packet(); input.browsers[4].tests.push(...tests);
    return summarizeNightlyProfile({ ...input, localSpecs });
  };
  assert.equal(verdict([{ ...messages, attempts: [{ status: 'failed' }, { status: 'passed' }] }]).status, 'passed');
  assert.deepEqual(verdict([]).errors, [`No shard ran devnet-local/${localSpecs[0]}`]);
  assert.deepEqual(verdict([{ ...messages, attempts: [{ status: 'skipped' }] }]).errors, [`Skipped in devnet-local/${localSpecs[0]}: a message`]);
});

test('a failed property remains visible alongside missing browser evidence', () => {
  const input = packet(); input.browsers = []; input.campaigns[0].status = 'failed';
  input.needs['tornado-publisher'].result = 'failure';
  const result = summarizeNightlyProfile(input);
  assert.match(result.errors.join('\n'), /browser shard/);
  assert.match(result.errors.join('\n'), /campaign failed/);
  assert.match(result.errors.join('\n'), /tornado-publisher: failure/);
});

test('browser records retain timed-out and skipped attempts in the denominator', () => {
  const tests = browserExecutions({ suites: [{ title: 'lifecycle', specs: ['passed', 'timedOut', 'skipped'].map(status => ({
    title: status, file: LIFECYCLE_FILE, tests: [{ projectName: 'real-node', expectedStatus: 'passed', results: [{ status, duration: 12, retry: 0 }] }],
  })) }] });
  assert.equal(tests.length, 3);
  assert.deepEqual(tests.map(t => t.attempts[0].status), ['passed', 'timedOut', 'skipped']);
});

test('the existing aggregate gate requires the profile verdict even if coverage also fails', () => {
  const gate = workflow.jobs['ci-gate'];
  assert.ok(gate.needs.includes('profile-results'));
  const step = gate.steps.find(s => s.name === 'Require the execution profile verdict');
  assert.equal(step.if, 'always()');
  assert.equal(step.env.PROFILE_RESULT, '${{ needs.profile-results.result }}');
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    const executed = spawnSync('bash', ['-e', '-c', step.run], { env: { ...process.env, PROFILE_RESULT: result } });
    assert.equal(executed.status === 0, result === 'success');
  }
  assert.equal(gate.steps.find(s => s.name === 'Verify selected lanes completed').if, 'always()');
});

test('profile setup reaches only execution and coverage consumers; checkout identities stay pinned', () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps ?? [];
    const consumer = steps.some(step => /run-vitest-lanes|playwright test|merge-coverage/.test(step.run ?? ''));
    const setup = steps.filter(step => step.run === 'node scripts/ci/apply-ci-profile.mjs');
    assert.equal(setup.length, consumer ? 1 : 0, name);
    if (consumer) {
      assert.equal(setup[0].env.PROFILE_JSON, '${{ needs.changes.outputs.profile_json }}', name);
      assert.ok(steps.indexOf(setup[0]) < steps.findIndex(step => /run-vitest-lanes|playwright test|merge-coverage/.test(step.run ?? '')), name);
    }
    for (const key of ['DKG_PROPERTY_RUNS', 'DKG_PROPERTY_SEED', 'DKG_CI_PROFILE', 'DKG_CI_SUBJECT', 'PW_DEVNET_LOCAL']) {
      assert.equal(job.env?.[key], undefined, `${name}: duplicated ${key}`);
    }
    for (const step of steps) if (step.uses?.startsWith('actions/checkout@')) {
      assert.equal(step.with.ref, step.with.path === 'trusted-ci' ? TRUSTED_CI_CONTROLLER_SHA : '${{ github.sha }}', name);
    }
  }
  const steps = workflow.jobs.changes.steps;
  assert.ok(steps.findIndex(s => s.id === 'profile') > steps.findIndex(s => s.id === 'plan'));
  // Pull requests and manual runs are superseded; a protected-branch push runs to completion.
  const cancels = (event) => Function('github', `return (${/^\$\{\{(.*)\}\}$/.exec(workflow.concurrency['cancel-in-progress'])[1]})`)({ event_name: event });
  assert.deepEqual(['pull_request', 'workflow_dispatch', 'merge_group', 'push'].map(cancels), [true, true, true, false]);
  // Evaluate the actual workflow's group expression over representative events.
  function group(event, profile = '') {
    const github = { workflow: 'CI', ref: 'refs/heads/candidate', event_name: event, event: { pull_request: {} } };
    const inputs = { profile };
    return workflow.concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => Function('github', 'inputs', `return (${expression})`)(github, inputs));
  }
  assert.equal(group('schedule'), group('workflow_dispatch', 'nightly-equivalent'));
  assert.notEqual(group('push'), group('schedule'));
  assert.equal(group('push'), group('workflow_dispatch', 'standard'));
});

test('a lapsed test-exception review warns in CI lint and fails only the nightly gate', () => {
  // Producer: the build job's lint step runs the audit in warn mode, and the
  // count the audit writes reaches the job's outputs.
  const scripts = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).scripts;
  assert.match(scripts.lint, /pnpm run lint:tests/);
  assert.match(scripts['lint:tests'], /node scripts\/ci\/check-disabled-tests\.mjs/);
  assert.match(fs.readFileSync(new URL('../../ci/check-disabled-tests.mjs', import.meta.url), 'utf8'), /expired_test_exceptions=\$\{expired\}/);
  const lint = workflow.jobs.build.steps.find((step) => step.name === 'Lint source and repository tooling');
  assert.equal(lint.id, 'lint');
  assert.equal(lint.run, 'pnpm lint');
  assert.equal(lint.env.DKG_TEST_EXCEPTION_EXPIRY, 'warn');
  assert.equal(workflow.jobs.build.outputs.expired_test_exceptions, '${{ steps.lint.outputs.expired_test_exceptions }}');

  // Consumer: the gate reads that output, only under the nightly profile.
  const gate = workflow.jobs['ci-gate'];
  assert.ok(gate.needs.includes('build') && gate.needs.includes('changes'));
  const step = gate.steps.find((candidate) => candidate.name === 'Require renewed test exceptions on the nightly profile');
  assert.equal(step.if, "always() && needs.changes.outputs.profile == 'nightly-equivalent'");
  assert.equal(step.env.EXPIRED_TEST_EXCEPTIONS, '${{ needs.build.outputs.expired_test_exceptions }}');
  assert.equal(resolveCiProfile({ eventName: 'schedule', runNumber: '1' }).profile, 'nightly-equivalent');
  for (const [count, status] of [['0', 0], ['', 0], ['1', 1], ['5', 1]]) {
    const result = spawnSync('bash', ['-e', '-c', step.run], { env: { ...process.env, EXPIRED_TEST_EXCEPTIONS: count }, encoding: 'utf8' });
    assert.equal(result.status, status, `${JSON.stringify(count)}: ${result.stdout}${result.stderr}`);
    if (status) assert.match(result.stdout, new RegExp(`::error::${count} test exception\\(s\\) are past their review deadline`));
  }
});
