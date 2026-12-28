import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const yaml = (file) => parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const read = () => {
  const workflow = yaml('.github/workflows/publish-mcp-registry.yml');
  return { workflow, jobs: workflow.jobs, receive: yaml('.github/actions/receive-mcp-listing/action.yml') };
};
const SCRIPTS = 'node packages/mcp-dkg/scripts/mcp-registry';
const RECEIVE_ACTION = './.github/actions/receive-mcp-listing';
const PUBLISHER_ACTION = './.github/actions/setup-mcp-publisher';
const INSTALL = 'pnpm install --frozen-lockfile --ignore-scripts --filter @origintrail-official/dkg-mcp';
const PROMOTION_CHECK = `${SCRIPTS}/promotion.mjs check "$LISTING"`;
const START_UP_CHECK = `${SCRIPTS}/smoke.mjs "$LISTING"`;
const PUBLISH = `${SCRIPTS}/promotion.mjs publish "$LISTING" ./mcp-publisher`;
const RECEIVE_CHECK = `${SCRIPTS}/receive-check.mjs "$EXPECTED_SHA256" "$RELEASE_VERSION" "$LISTING"\necho "listing-path=$LISTING" >> "$GITHUB_OUTPUT"`;
const RELEASE_RUN = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";

const CHECKOUT = ['actions/checkout', 'actions/setup-node', RECEIVE_ACTION];
// Every step of the jobs that handle the validated listing, in order. Exact,
// so npm code can't move into publish, the job that can request the OIDC
// token, and the start-up check can't run before the npm checks.
const STEPS = {
  rehearse: [...CHECKOUT, 'pnpm/action-setup', INSTALL, `${SCRIPTS}/smoke-rehearsal.mjs "$LISTING"`],
  smoke: [...CHECKOUT, PUBLISHER_ACTION, PROMOTION_CHECK, './mcp-publisher wait-for-npm --timeout 5m "$LISTING"', 'pnpm/action-setup', INSTALL, START_UP_CHECK],
  publish: [...CHECKOUT, PUBLISHER_ACTION, './mcp-publisher validate "$LISTING"', './mcp-publisher login github-oidc', PUBLISH],
};
const describeStep = (step) => step.uses?.split('@')[0] ?? step.run.trim();
const findStep = (steps, what) => steps.find((step) => describeStep(step) === what);

/** A step runs whenever its job does, and its failure fails the job. */
function assertPlainStep(step) {
  assert.equal(step.if, undefined, `"${describeStep(step)}" must not be conditional`);
  assert.ok(!step['continue-on-error'], `a failure of "${describeStep(step)}" must fail the job`);
}

/**
 * What a release relies on. GitHub skips a job when one it needs fails or is
 * skipped, unless its `if` calls a status function such as always(), so the
 * conditions are compared exactly.
 */
function assertReleaseContract({ workflow, jobs, receive }) {
  const { validate, smoke, publish } = jobs;
  assert.deepEqual([publish.needs].flat().sort(), ['smoke', 'validate'], 'publish must need validate and smoke');
  assert.equal(publish.if, RELEASE_RUN, 'publish must not run after a failed or skipped smoke job');
  assert.equal(smoke.if, RELEASE_RUN);
  for (const job of [validate, smoke]) assert.ok(!job['continue-on-error'], 'a failed job must fail');

  // Every job receives the file validate checked and uses only that file.
  for (const [name, expected] of Object.entries(STEPS)) {
    const { steps } = jobs[name];
    assert.deepEqual(steps.map(describeStep), expected, `${name} must run exactly these steps`);
    steps.forEach(assertPlainStep);
    const received = findStep(steps, RECEIVE_ACTION);
    assert.equal(received.id, 'received');
    assert.deepEqual(received.with, {
      'artifact-id': '${{ needs.validate.outputs.listing-artifact-id }}',
      sha256: '${{ needs.validate.outputs.listing-sha256 }}',
      version: '${{ env.RELEASE_VERSION }}',
      directory: '${{ env.LISTING_DIR }}',
    });
    for (const step of steps.filter(({ run }) => run?.includes('$LISTING'))) {
      assert.equal(step.env.LISTING, '${{ steps.received.outputs.listing-path }}', `"${describeStep(step)}" must use the received listing`);
    }
  }
  // The path is an output of the check, so a skipped check leaves it empty.
  const check = findStep(receive.runs.steps, RECEIVE_CHECK);
  assert.ok(check, 'the receive action must check the digest and version');
  assertPlainStep(check);
  assert.equal(receive.outputs['listing-path'].value, `\${{ steps.${check.id}.outputs.listing-path }}`);
  assert.equal(check.shell, 'bash'); // Stops at the first failed command.
  assert.deepEqual(check.env, {
    EXPECTED_SHA256: '${{ inputs.sha256 }}',
    RELEASE_VERSION: '${{ inputs.version }}',
    LISTING: '${{ inputs.directory }}/server.json',
  });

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

const remove = (job, what) => { job.steps = job.steps.filter((step) => describeStep(step) !== what); };
for (const [change, mutate] of [
  ['publish no longer needs smoke', ({ jobs }) => { jobs.publish.needs = 'validate'; }],
  ['publish runs whatever smoke did', ({ jobs }) => { jobs.publish.if = `always() && ${jobs.publish.if}`; }],
  ['a failed smoke job counts as passed', ({ jobs }) => { jobs.smoke['continue-on-error'] = true; }],
  ['the start-up check is removed', ({ jobs }) => { remove(jobs.smoke, START_UP_CHECK); }],
  ['the start-up check is skipped', ({ jobs }) => { findStep(jobs.smoke.steps, START_UP_CHECK).if = 'false'; }],
  ['a failed start-up check is ignored', ({ jobs }) => { findStep(jobs.smoke.steps, START_UP_CHECK)['continue-on-error'] = true; }],
  ['a failed start-up check is hidden', ({ jobs }) => { findStep(jobs.smoke.steps, START_UP_CHECK).run += ' || true'; }],
  ['smoke no longer requires npm latest', ({ jobs }) => { remove(jobs.smoke, PROMOTION_CHECK); }],
  ['the package starts before the npm checks', ({ jobs }) => { jobs.smoke.steps.splice(3, 0, jobs.smoke.steps.pop()); }],
  ['smoke does not install the dependencies', ({ jobs }) => { remove(jobs.smoke, INSTALL); }],
  ['publish runs the npm package', ({ jobs }) => { jobs.publish.steps.splice(-1, 0, findStep(jobs.smoke.steps, START_UP_CHECK)); }],
  ['publish installs from npm', ({ jobs }) => { jobs.publish.steps.splice(-1, 0, findStep(jobs.smoke.steps, INSTALL)); }],
  ['the receive action skips its check', ({ receive }) => { findStep(receive.runs.steps, RECEIVE_CHECK).if = 'false'; }],
  ['the receive action ignores the digest', ({ receive }) => { findStep(receive.runs.steps, RECEIVE_CHECK).env.EXPECTED_SHA256 = ''; }],
  ['the receive action ignores a failed check', ({ receive }) => { const step = findStep(receive.runs.steps, RECEIVE_CHECK); const [firstLine, ...otherLines] = step.run.split('\n'); step.run = [`${firstLine} || true`, ...otherLines].join('\n'); }],
  ['publish reads the listing from the checkout', ({ jobs }) => { findStep(jobs.publish.steps, PUBLISH).env.LISTING = 'server.json'; }],
  ['publish skips the digest from validate', ({ jobs }) => { delete findStep(jobs.publish.steps, RECEIVE_ACTION).with.sha256; }],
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
