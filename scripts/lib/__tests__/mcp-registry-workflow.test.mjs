import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const yaml = (file) => parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const read = () => ({
  jobs: yaml('.github/workflows/publish-mcp-registry.yml').jobs,
  action: yaml('.github/actions/smoke-mcp-listing/action.yml'),
});
const SMOKE_ACTION = './.github/actions/smoke-mcp-listing';
const RECEIVE_ACTION = './.github/actions/receive-mcp-listing';
const START_UP_CHECK = 'node packages/mcp-dkg/scripts/mcp-registry/smoke.mjs "$LISTING"';
const RELEASE_RUN = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";

/**
 * The listing is published only after the start-up check passed. GitHub skips
 * a job when one it needs fails or is skipped, unless its `if` calls a status
 * function such as always(), so the conditions are compared exactly.
 */
function assertSmokeGatesPublish({ jobs, action }) {
  const { smoke, publish } = jobs;
  assert.deepEqual([publish.needs].flat().sort(), ['smoke', 'validate'], 'publish must need validate and smoke');
  assert.equal(publish.if, RELEASE_RUN, 'publish must not run after a failed or skipped smoke job');
  assert.equal(smoke.if, `github.event_name == 'pull_request' || (${RELEASE_RUN})`);
  assert.ok(!smoke['continue-on-error'], 'a failed smoke job must fail');
  const checks = smoke.steps.filter((step) => step.uses === SMOKE_ACTION);
  assert.equal(checks.length, 1, 'smoke must run the start-up check once');
  assert.equal(checks[0].if, "github.event_name == 'workflow_dispatch'", 'every release run must run the start-up check');
  assert.ok(!checks[0]['continue-on-error'], 'a failed start-up check must fail the smoke job');
  const received = smoke.steps.find((step) => step.uses === RECEIVE_ACTION);
  assert.equal(checks[0].with.listing, `${received.with.directory}/server.json`, 'the start-up check must get the received listing');

  const starts = action.runs.steps.filter((step) => step.run?.trim() === START_UP_CHECK);
  assert.equal(starts.length, 1, 'the action must run smoke.mjs once, with nothing that could hide its exit status');
  assert.equal(starts[0].env.LISTING, '${{ inputs.listing }}');
  assert.equal(starts[0].if, undefined, 'the start-up check must not be conditional');
  assert.ok(!starts[0]['continue-on-error'], 'a failed start-up check must fail the action');

  const oidc = Object.entries(jobs).filter(([, job]) => job.permissions?.['id-token']).map(([name]) => name);
  assert.deepEqual(oidc, ['publish'], 'only publish may request the OIDC token');
}

test('the MCP Registry listing is published only after a successful smoke job', () => assertSmokeGatesPublish(read()));

for (const [change, mutate] of [
  ['publish no longer needs smoke', ({ publish }) => { publish.needs = 'validate'; }],
  ['publish runs whatever smoke did', ({ publish }) => { publish.if = `always() && ${publish.if}`; }],
  ['a failed smoke job counts as passed', ({ smoke }) => { smoke['continue-on-error'] = true; }],
  ['a failed start-up check is ignored', ({ smoke }) => { smoke.steps.find((step) => step.uses === SMOKE_ACTION)['continue-on-error'] = true; }],
  ['the action no longer runs smoke.mjs', (_jobs, { runs }) => { runs.steps = runs.steps.filter((step) => step.run?.trim() !== START_UP_CHECK); }],
  ['the action skips smoke.mjs', (_jobs, { runs }) => { runs.steps.find((step) => step.run?.trim() === START_UP_CHECK).if = 'false'; }],
  ['the action ignores a smoke.mjs failure', (_jobs, { runs }) => { runs.steps.find((step) => step.run?.trim() === START_UP_CHECK).run += ' || true'; }],
  ['the start-up check is removed', ({ smoke }) => { smoke.steps = smoke.steps.filter((step) => step.uses !== SMOKE_ACTION); }],
]) {
  test(`the release gate check fails when ${change}`, () => {
    const workflow = read();
    mutate(workflow.jobs, workflow.action);
    assert.throws(() => assertSmokeGatesPublish(workflow), assert.AssertionError);
  });
}
