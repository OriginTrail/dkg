import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const yaml = (file) => parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const read = () => {
  const workflow = yaml('.github/workflows/publish-mcp-registry.yml');
  return { workflow, jobs: workflow.jobs, action: yaml('.github/actions/smoke-mcp-listing/action.yml'), receive: yaml('.github/actions/receive-mcp-listing/action.yml') };
};
const SCRIPTS = 'node packages/mcp-dkg/scripts/mcp-registry';
const SMOKE_ACTION = './.github/actions/smoke-mcp-listing';
const RECEIVE_ACTION = './.github/actions/receive-mcp-listing';
const START_UP_CHECK = `${SCRIPTS}/smoke.mjs "$LISTING"`;
const PUBLISH = `${SCRIPTS}/promotion.mjs publish "$LISTING" ./mcp-publisher`;
const PROMOTION_CHECK = `${SCRIPTS}/promotion.mjs check "$LISTING"`;
const WAIT_FOR_NPM = './mcp-publisher wait-for-npm --timeout 5m "$LISTING"';
const RECEIVE_CHECK = `${SCRIPTS}/receive-check.mjs "$EXPECTED_SHA256" "$RELEASE_VERSION" "$LISTING"\necho "listing-path=$LISTING" >> "$GITHUB_OUTPUT"`;
const RECEIVED_LISTING = '${{ steps.received.outputs.listing-path }}';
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
function assertReleaseContract({ workflow, jobs, action, receive }) {
  const { validate, rehearse, smoke, publish } = jobs;
  // Publishing needs a successful start-up check.
  assert.deepEqual([publish.needs].flat().sort(), ['smoke', 'validate'], 'publish must need validate and smoke');
  assert.equal(publish.if, RELEASE_RUN, 'publish must not run after a failed or skipped smoke job');
  assert.equal(smoke.if, RELEASE_RUN);
  for (const job of [validate, smoke]) assert.ok(!job['continue-on-error'], 'a failed job must fail');
  const check = onlyStep(smoke.steps.filter((step) => step.uses === SMOKE_ACTION), 'the start-up check');
  assert.equal(check.with.listing, RECEIVED_LISTING, 'the start-up check must get the received listing');
  // The version is on "latest" and on npm before its code runs.
  const order = [PROMOTION_CHECK, WAIT_FOR_NPM, START_UP_CHECK].map((command) => {
    const step = onlyStep(running(action.runs.steps, command), command);
    assert.equal(step.env.LISTING, '${{ inputs.listing }}');
    return action.runs.steps.indexOf(step);
  });
  assert.deepEqual(order, order.toSorted((a, b) => a - b), 'the start-up check must come after the npm checks');

  // Every job uses the file validate checked, up to the publish command.
  for (const job of [rehearse, smoke, publish]) {
    const received = onlyStep(job.steps.filter((step) => step.uses === RECEIVE_ACTION), 'receiving the listing');
    assert.equal(received.id, 'received');
    assert.deepEqual(received.with, {
      'artifact-id': '${{ needs.validate.outputs.listing-artifact-id }}',
      sha256: '${{ needs.validate.outputs.listing-sha256 }}',
      version: '${{ env.RELEASE_VERSION }}',
      directory: '${{ env.LISTING_DIR }}',
    });
  }
  // The path is an output of the check, so a skipped check leaves it empty.
  const received = onlyStep(running(receive.runs.steps, RECEIVE_CHECK), 'the digest and version check');
  assert.equal(receive.outputs['listing-path'].value, `\${{ steps.${received.id}.outputs.listing-path }}`);
  assert.equal(received.shell, 'bash'); // Stops at the first failed command.
  assert.deepEqual(received.env, {
    EXPECTED_SHA256: '${{ inputs.sha256 }}',
    RELEASE_VERSION: '${{ inputs.version }}',
    LISTING: '${{ inputs.directory }}/server.json',
  });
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
  ['the action no longer requires npm latest', ({ action }) => { action.runs.steps = action.runs.steps.filter((step) => step.run?.trim() !== PROMOTION_CHECK); }],
  ['the action starts the package before the npm checks', ({ action }) => { action.runs.steps.reverse(); }],
  ['the receive action skips its check', ({ receive }) => { running(receive.runs.steps, RECEIVE_CHECK)[0].if = 'false'; }],
  ['the receive action ignores the digest', ({ receive }) => { running(receive.runs.steps, RECEIVE_CHECK)[0].env.EXPECTED_SHA256 = ''; }],
  ['the receive action ignores a failed check', ({ receive }) => { const step = running(receive.runs.steps, RECEIVE_CHECK)[0]; step.run = step.run.replace('\n', ' || true\n'); }],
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
