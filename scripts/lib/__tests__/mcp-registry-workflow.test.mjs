import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const read = () => parse(fs.readFileSync(path.join(ROOT, '.github/workflows/publish-mcp-registry.yml'), 'utf8'));
const SMOKE_ACTION = './.github/actions/smoke-mcp-listing';
const RELEASE_RUN = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";

/**
 * The listing is published only after the start-up check passed. GitHub skips
 * a job when one it needs fails or is skipped, unless its `if` calls a status
 * function such as always(), so the conditions are compared exactly.
 */
function assertSmokeGatesPublish({ jobs }) {
  const { smoke, publish } = jobs;
  assert.deepEqual([publish.needs].flat().sort(), ['smoke', 'validate'], 'publish must need validate and smoke');
  assert.equal(publish.if, RELEASE_RUN, 'publish must not run after a failed or skipped smoke job');
  assert.equal(smoke.if, `github.event_name == 'pull_request' || (${RELEASE_RUN})`);
  assert.ok(!smoke['continue-on-error'], 'a failed smoke job must fail');
  const checks = smoke.steps.filter((step) => step.uses === SMOKE_ACTION);
  assert.equal(checks.length, 1, 'smoke must run the start-up check once');
  assert.equal(checks[0].if, "github.event_name == 'workflow_dispatch'", 'every release run must run the start-up check');
  assert.ok(!checks[0]['continue-on-error'], 'a failed start-up check must fail the smoke job');
  const oidc = Object.entries(jobs).filter(([, job]) => job.permissions?.['id-token']).map(([name]) => name);
  assert.deepEqual(oidc, ['publish'], 'only publish may request the OIDC token');
}

test('the MCP Registry listing is published only after a successful smoke job', () => assertSmokeGatesPublish(read()));

for (const [change, mutate] of [
  ['publish no longer needs smoke', ({ publish }) => { publish.needs = 'validate'; }],
  ['publish runs whatever smoke did', ({ publish }) => { publish.if = `always() && ${publish.if}`; }],
  ['a failed smoke job counts as passed', ({ smoke }) => { smoke['continue-on-error'] = true; }],
  ['a failed start-up check is ignored', ({ smoke }) => { smoke.steps.find((step) => step.uses === SMOKE_ACTION)['continue-on-error'] = true; }],
  ['the start-up check is removed', ({ smoke }) => { smoke.steps = smoke.steps.filter((step) => step.uses !== SMOKE_ACTION); }],
]) {
  test(`the release gate check fails when ${change}`, () => {
    const workflow = read();
    mutate(workflow.jobs);
    assert.throws(() => assertSmokeGatesPublish(workflow), assert.AssertionError);
  });
}
