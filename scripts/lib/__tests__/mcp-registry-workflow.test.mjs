import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const yaml = (file) => parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const read = () => {
  const workflow = yaml('.github/workflows/publish-mcp-registry.yml');
  return { workflow, jobs: workflow.jobs, action: yaml('.github/actions/smoke-mcp-listing/action.yml') };
};
const SCRIPTS = 'node packages/mcp-dkg/scripts/mcp-registry';
const SMOKE_ACTION = './.github/actions/smoke-mcp-listing';
const RECEIVE_ACTION = './.github/actions/receive-mcp-listing';
const START_UP_CHECK = `${SCRIPTS}/smoke.mjs "$LISTING"`;
const PUBLISH = `${SCRIPTS}/promotion.mjs publish "$LISTING" ./mcp-publisher`;
const RECEIVED_LISTING = '${{ env.LISTING_DIR }}/server.json';
const RELEASE_RUN = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";

const running = (steps, command) => steps.filter((step) => step.run?.trim() === command);
/** The one step in `found`, which must run on every run of its job and fail it. */
function onlyStep(found, what) {
  assert.equal(found.length, 1, `${what} must run once, with nothing that could hide its exit status`);
  assert.equal(found[0].if, undefined, `${what} must not be conditional`);
  assert.ok(!found[0]['continue-on-error'], `a failure of ${what} must fail the job`);
  return found[0];
}

/**
 * What a release relies on. GitHub skips a job when one it needs fails or is
 * skipped, unless its `if` calls a status function such as always(), so the
 * conditions are compared exactly.
 */
function assertReleaseContract({ workflow, jobs, action }) {
  const { validate, rehearse, smoke, publish } = jobs;
  // Publishing needs a successful start-up check.
  assert.deepEqual([publish.needs].flat().sort(), ['smoke', 'validate'], 'publish must need validate and smoke');
  assert.equal(publish.if, RELEASE_RUN, 'publish must not run after a failed or skipped smoke job');
  assert.equal(smoke.if, RELEASE_RUN);
  for (const job of [validate, smoke]) assert.ok(!job['continue-on-error'], 'a failed job must fail');
  const check = onlyStep(smoke.steps.filter((step) => step.uses === SMOKE_ACTION), 'the start-up check');
  assert.equal(check.with.listing, RECEIVED_LISTING, 'the start-up check must get the received listing');
  assert.equal(onlyStep(running(action.runs.steps, START_UP_CHECK), 'smoke.mjs').env.LISTING, '${{ inputs.listing }}');

  // Every job uses the file validate checked, up to the publish command.
  for (const job of [rehearse, smoke, publish]) {
    const received = onlyStep(job.steps.filter((step) => step.uses === RECEIVE_ACTION), 'receiving the listing');
    assert.deepEqual(received.with, {
      'artifact-id': '${{ needs.validate.outputs.listing-artifact-id }}',
      sha256: '${{ needs.validate.outputs.listing-sha256 }}',
      version: '${{ env.RELEASE_VERSION }}',
      directory: '${{ env.LISTING_DIR }}',
    });
  }
  const publishStep = onlyStep(running(publish.steps, PUBLISH), 'the publish command');
  assert.equal(publishStep.env.LISTING, RECEIVED_LISTING, 'publish must use the received listing');
  assert.ok(publish.steps.indexOf(publishStep) > publish.steps.findIndex((step) => step.uses === RECEIVE_ACTION));

  // A release run from another ref fails instead of skipping everything.
  const [refCheck] = validate.steps;
  assert.equal(refCheck.if, "github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main'");
  assert.match(refCheck.run, /\nexit 1\s*$/);
  assert.ok(!refCheck['continue-on-error']);

  // Only publish can request the OIDC token. Exact maps, so write-all fails too.
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, job.permissions])), {
    validate: { contents: 'read' },
    rehearse: { contents: 'read' },
    smoke: { contents: 'read' },
    publish: { contents: 'read', 'id-token': 'write' },
  });
}

test('the MCP Registry workflow publishes only the validated listing, after a successful smoke job', () => assertReleaseContract(read()));

const smokeStep = ({ jobs }) => jobs.smoke.steps.find((step) => step.uses === SMOKE_ACTION);
const startUpStep = ({ action }) => running(action.runs.steps, START_UP_CHECK)[0];
for (const [change, mutate] of [
  ['publish no longer needs smoke', ({ jobs }) => { jobs.publish.needs = 'validate'; }],
  ['publish runs whatever smoke did', ({ jobs }) => { jobs.publish.if = `always() && ${jobs.publish.if}`; }],
  ['a failed smoke job counts as passed', ({ jobs }) => { jobs.smoke['continue-on-error'] = true; }],
  ['a failed start-up check is ignored', (files) => { smokeStep(files)['continue-on-error'] = true; }],
  ['the start-up check is removed', ({ jobs }) => { jobs.smoke.steps = jobs.smoke.steps.filter((step) => step.uses !== SMOKE_ACTION); }],
  ['the action no longer runs smoke.mjs', ({ action }) => { action.runs.steps = action.runs.steps.filter((step) => step.run?.trim() !== START_UP_CHECK); }],
  ['the action skips smoke.mjs', (files) => { startUpStep(files).if = 'false'; }],
  ['the action ignores a smoke.mjs failure', (files) => { startUpStep(files).run += ' || true'; }],
  ['publish reads the listing from the checkout', ({ jobs }) => { running(jobs.publish.steps, PUBLISH)[0].env.LISTING = 'server.json'; }],
  ['publish skips the digest from validate', ({ jobs }) => { delete jobs.publish.steps.find((step) => step.uses === RECEIVE_ACTION).with.sha256; }],
  ['a run from another ref is no longer refused', ({ jobs }) => { jobs.validate.steps.shift(); }],
  ['smoke gets every permission', ({ jobs }) => { jobs.smoke.permissions = 'write-all'; }],
  ['publish cannot request the OIDC token', ({ jobs }) => { jobs.publish.permissions['id-token'] = 'none'; }],
]) {
  test(`the release contract check fails when ${change}`, () => {
    const files = read();
    mutate(files);
    assert.throws(() => assertReleaseContract(files), assert.AssertionError);
  });
}
