import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parse } from 'yaml';

const readWorkflow = name => parse(fs.readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf8'));
const dispatcher = readWorkflow('nightly-ci.yml');
const ci = readWorkflow('ci.yml');
const [dispatch, wait] = dispatcher.jobs.nightly.steps;

function execute(t, step, { runId = '40406058516', apiExit = 0, responses = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-dispatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  const calls = path.join(dir, 'calls');
  // Exercise the actual workflow shell, including jq, without network or timers.
  const stub = `gh() {
    printf '%s\\n' "$@" >> "$CALLS_FILE"
    printf '%s\\n' "$DISPATCH_RUN_ID"
    return "$API_EXIT"
  }
  sleep() { echo "sleep $1" >> "$CALLS_FILE"; }
  curl() {
    echo "curl $*" >> "$CALLS_FILE"
    read -r code body || { echo 400; return; }
    if [[ "$code" == transport ]]; then return 28; fi
    printf '%s' "$body" > "$RUNNER_TEMP/nightly-run.json"
    echo "$code"
  }`;
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', `${stub}\n${step.run}`], {
    encoding: 'utf8', timeout: 5000, input: responses.join('\n') + '\n',
    env: { ...process.env, GH_TOKEN: 'stub', RUNNER_TEMP: dir, GITHUB_API_URL: 'https://api.github.com',
      GITHUB_REPOSITORY: 'OriginTrail/dkg', GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, CALLS_FILE: calls, DISPATCH_RUN_ID: runId,
      API_EXIT: String(apiExit), CI_RUN_ID: runId },
  });
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return { ...result, output: read(output), summary: read(summary), args: read(calls).trim().split('\n') };
}

test('only the dispatcher owns the nightly clock; main and canary push/PR checks remain', () => {
  assert.deepEqual(dispatcher.on.schedule, [{ cron: '23 2 * * *' }]);
  assert.ok(Object.hasOwn(dispatcher.on, 'workflow_dispatch'));
  assert.equal(ci.on.schedule, undefined);
  assert.deepEqual(ci.on.push.branches, ['main', 'testnet-canary']);
  assert.deepEqual(ci.on.pull_request.branches, ['main', 'testnet-canary']);
  assert.ok(Object.hasOwn(ci.on, 'merge_group'));
  assert.deepEqual(ci.on.workflow_dispatch.inputs.profile.options, ['standard', 'nightly-equivalent']);
  assert.deepEqual(ci.permissions, { contents: 'read' });
  assert.deepEqual(dispatcher.permissions, {});
  assert.deepEqual(dispatcher.jobs.nightly.permissions, { actions: 'write' });
  assert.equal(dispatcher.jobs.nightly.if, "github.repository == 'OriginTrail/dkg'");
  assert.equal(dispatcher.jobs.nightly.steps.length, 2);
  assert.ok(dispatcher.jobs.nightly.steps.every(step => !step.uses));
  assert.equal(dispatcher.concurrency['cancel-in-progress'], false);
});

test('dispatch selects the canary workflow and full profile, then links the exact returned run', t => {
  const result = execute(t, dispatch);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.args, ['api', '--method', 'POST', '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2026-03-10', 'repos/OriginTrail/dkg/actions/workflows/ci.yml/dispatches',
    '-f', 'ref=testnet-canary', '-f', 'inputs[profile]=nightly-equivalent', '--jq', '.workflow_run_id']);
  assert.equal(result.output, 'run_id=40406058516\n');
  assert.match(result.summary, /https:\/\/github.com\/OriginTrail\/dkg\/actions\/runs\/40406058516/);
  assert.equal(wait.env.CI_RUN_ID, '${{ steps.dispatch.outputs.run_id }}');
});

test('a refused dispatch or missing run receipt cannot proceed as a successful launch', t => {
  for (const options of [{ apiExit: 1 }, ...['', 'null', '0', '1\n2', 'not-an-id'].map(runId => ({ runId }))]) {
    const result = execute(t, dispatch, options);
    assert.notEqual(result.status, 0, JSON.stringify(options));
    assert.equal(result.output, '');
    assert.equal(result.summary, '');
  }
});

const completed = conclusion => '200 ' + JSON.stringify({ id: 40406058516, status: 'completed', conclusion });

test('transient reads back off on the exact child, reset on progress and never dispatch again', t => {
  const responses = ['404', '502', '200 {"id":40406058516,"status":"in_progress"}', 'transport', '429', completed('success')];
  const result = execute(t, wait, { responses });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.args.filter(line => line.startsWith('sleep ')), ['sleep 5', 'sleep 10', 'sleep 60', 'sleep 5', 'sleep 60']);
  const reads = result.args.filter(line => !line.startsWith('sleep '));
  assert.equal(reads.length, responses.length);
  for (const call of reads) {
    assert.match(call, /^curl .* https:\/\/api\.github\.com\/repos\/OriginTrail\/dkg\/actions\/runs\/40406058516$/);
    assert.doesNotMatch(call, /POST|dispatches/);
  }
});

test('read retries are bounded and cannot hide a terminal failure or a bad receipt', t => {
  const exhausted = execute(t, wait, { responses: [...Array(6).fill('503'), completed('success')] });
  assert.equal(exhausted.status, 1);
  assert.equal(exhausted.args.filter(line => line.startsWith('curl ')).length, 6);
  for (const response of ['401', '403', '200 {}', '200 malformed', '200 {"id":1,"status":"completed","conclusion":"success"}',
    completed('failure'), completed('timed_out'), completed('cancelled'), completed(null)]) {
    const result = execute(t, wait, { responses: [response, completed('success')] });
    assert.ok(result.status > 0, response);
    assert.equal(result.args.length, 1, response);
  }
});

test('the devnet suites run on the nightly profile only, and no other job waits for them', () => {
  assert.deepEqual(ci.jobs['nightly-devnet'], {
    name: 'Devnet suites',
    needs: 'changes',
    if: "needs.changes.outputs.run_node == 'true' && github.event_name == 'workflow_dispatch' && needs.changes.outputs.profile == 'nightly-equivalent'",
    // Which suites turn the run red, and that the others only warn, is tested in network-tests.test.mjs.
    uses: './.github/workflows/network-tests.yml',
    with: { suites: 'night' },
  });
  for (const other of Object.values(ci.jobs)) assert.ok(![other.needs].flat().includes('nightly-devnet'));
});
