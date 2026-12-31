import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { TRUSTED_PUBLISHER } from '../package-certification/stage-trusted.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const read = () => parse(fs.readFileSync(path.join(ROOT, '.github/workflows', TRUSTED_PUBLISHER.workflow), 'utf8'));
const COMMAND = 'node scripts/release-packages.mjs';
const CHECK_TAG = `git fetch --force --no-tags origin "refs/tags/$TAG:refs/tags/$TAG"\n${COMMAND} verify-tag --tag "$TAG" --version "\${TAG#v}" --github-signature`;
const FETCH = `${COMMAND} fetch-certified --commit "$(git rev-parse HEAD)" --run "$CERTIFICATION_RUN" --out "$RUNNER_TEMP/certified"`;
const INSTALL = 'pnpm install --frozen-lockfile --ignore-scripts --filter dkg-v10';
const RELEASE = '--tag "$TAG" --version "${TAG#v}" --commit "$(git rev-parse HEAD)" --profile installed-local-rdf-v1 --bundle "$RUNNER_TEMP/certified/package-set" --certificate "$RUNNER_TEMP/certified/package-attempt/receipt.json"';
const CHECK = `${COMMAND} stage-certified --dry-run ${RELEASE}\npackage_set=$(jq -er .packageSetDigest "$RUNNER_TEMP/certified/package-set/manifest.json")\necho "package-set=$package_set" >> "$GITHUB_OUTPUT"`;
const STAGE = `${COMMAND} stage-certified --package-set "$PACKAGE_SET" ${RELEASE}`;
const REFUSE = 'Require a release tag';
// Every step of both jobs, in order. Exact, so nothing that installs, builds or
// publishes can move into the job that can request the OIDC token.
const STEPS = {
  verify: [REFUSE, 'actions/checkout', 'pnpm/action-setup', 'actions/setup-node', CHECK_TAG, FETCH, INSTALL, CHECK],
  stage: ['actions/checkout', 'actions/setup-node', CHECK_TAG, FETCH, STAGE],
};
const describeStep = step => (step.name === REFUSE ? REFUSE : step.uses?.split('@')[0] ?? step.run.trim().replace(/\\\n\s*/g, ''));
const findStep = (job, what) => job.steps.find(step => describeStep(step) === what);

/** What the npm approval of a release relies on. */
function assertStagingContract(workflow) {
  assert.deepEqual(Object.keys(workflow.on), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push, { tags: ['v[0-9]+.[0-9]+.[0-9]+'] });
  assert.equal(workflow.on.workflow_dispatch.inputs['certification-run'].required, false);
  assert.deepEqual(workflow.concurrency, { group: 'stage-npm-packages-${{ github.ref }}', 'cancel-in-progress': false });
  // An exact Node.js version, and with it the npm that stages. No token, secret or npm configuration.
  assert.deepEqual(Object.keys(workflow.env), ['TAG', 'NODE_VERSION']);
  assert.equal(workflow.env.TAG, '${{ github.ref_name }}');
  assert.match(workflow.env.NODE_VERSION, /^\d+\.\d+\.\d+$/);
  assert.doesNotMatch(JSON.stringify(workflow), /secrets\.|_TOKEN":"(?!\$\{\{ github\.token \}\}")|registry-url|_auth/i);

  const { verify, stage } = workflow.jobs;
  assert.deepEqual(Object.keys(workflow.jobs), Object.keys(STEPS));
  assert.equal(verify.if, `github.repository == '${TRUSTED_PUBLISHER.repository}'`);
  assert.equal(stage.if, `github.repository == '${TRUSTED_PUBLISHER.repository}' && github.ref_type == 'tag'`);
  // GitHub skips stage when verify fails, unless its `if` calls a status function such as always().
  assert.equal(stage.needs, 'verify');
  // npm accepts the token of this file, repository and environment only.
  assert.equal(stage.environment, TRUSTED_PUBLISHER.environment);
  assert.equal(verify.environment, undefined);
  // Only stage can request the OIDC token. Exact maps, so write-all fails too.
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual([verify.permissions, stage.permissions], [{ contents: 'read', actions: 'read' }, { contents: 'read', actions: 'read', 'id-token': 'write' }]);

  for (const [name, expected] of Object.entries(STEPS)) {
    const job = workflow.jobs[name];
    assert.ok(!job['continue-on-error'], 'a failed job must fail');
    assert.deepEqual(job.steps.map(describeStep), expected, `${name} must run exactly these steps`);
    for (const step of job.steps) {
      assert.ok(!step['continue-on-error'], `a failure of "${describeStep(step)}" must fail the job`);
      if (step.uses) assert.match(step.uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/, 'actions are pinned to a full commit SHA');
      if (step.name !== REFUSE) assert.equal(step.if, undefined, `"${describeStep(step)}" must not be conditional`);
      // The tag, the run ID and the digest reach the shell as variables only.
      if (step.run) assert.ok(!step.run.includes('${{'), `"${describeStep(step)}" must not hold an expression`);
    }
    assert.deepEqual(findStep(job, 'actions/checkout').with, { 'fetch-depth': 0, 'persist-credentials': false });
    assert.deepEqual(findStep(job, 'actions/setup-node').with, { 'node-version': '${{ env.NODE_VERSION }}', 'package-manager-cache': false });
    assert.deepEqual(findStep(job, CHECK_TAG).env, { GH_TOKEN: '${{ github.token }}' });
    assert.deepEqual(findStep(job, FETCH).env, { GH_TOKEN: '${{ github.token }}', CERTIFICATION_RUN: '${{ inputs.certification-run }}' });
  }

  // A run from a branch fails instead of skipping everything.
  const [refuse] = verify.steps;
  assert.equal(refuse.if, "github.ref_type != 'tag'");
  assert.match(refuse.run, /\nexit 1\s*$/);
  // The digest of the set verify checked is all that stage takes from it.
  assert.deepEqual(verify.outputs, { 'package-set': `\${{ steps.${findStep(verify, CHECK).id}.outputs.package-set }}` });
  assert.deepEqual(findStep(stage, STAGE).env, { PACKAGE_SET: '${{ needs.verify.outputs.package-set }}' });
}

test('the staging workflow stages only the checked packages of a verified release tag', () => assertStagingContract(read()));

const remove = (job, what) => { job.steps = job.steps.filter(step => describeStep(step) !== what); };
const addRun = (job, run) => job.steps.splice(-1, 0, { run });
for (const [change, mutate] of [
  ['it runs on pull requests', workflow => { workflow.on.pull_request = {}; }],
  ['it runs on pushes to a branch', workflow => { workflow.on.push.branches = ['main']; }],
  ['a newer run cancels one that is staging', workflow => { workflow.concurrency['cancel-in-progress'] = true; }],
  ['the npm version is left open', workflow => { workflow.env.NODE_VERSION = '24'; }],
  ['it reads an npm token', ({ jobs }) => { findStep(jobs.stage, STAGE).env.NODE_AUTH_TOKEN = '${{ secrets.NPM_TOKEN }}'; }],
  ['the workflow gets permissions', workflow => { workflow.permissions = 'read-all'; }],
  ['verify can request the OIDC token', ({ jobs }) => { jobs.verify.permissions['id-token'] = 'write'; }],
  ['stage gets every permission', ({ jobs }) => { jobs.stage.permissions = 'write-all'; }],
  ['a third job is added', ({ jobs }) => { jobs.promote = structuredClone(jobs.stage); }],
  ['stage no longer needs verify', ({ jobs }) => { delete jobs.stage.needs; }],
  ['stage runs whatever verify did', ({ jobs }) => { jobs.stage.if = `always() && ${jobs.stage.if}`; }],
  ['stage runs from a branch', ({ jobs }) => { jobs.stage.if = "github.repository == 'OriginTrail/dkg'"; }],
  ['stage runs in a fork', ({ jobs }) => { jobs.stage.if = "github.ref_type == 'tag'"; }],
  ['stage leaves the environment', ({ jobs }) => { delete jobs.stage.environment; }],
  ['a run from a branch is no longer refused', ({ jobs }) => { jobs.verify.steps.shift(); }],
  ['the tag check is removed from verify', ({ jobs }) => { remove(jobs.verify, CHECK_TAG); }],
  ['the tag check is removed from stage', ({ jobs }) => { remove(jobs.stage, CHECK_TAG); }],
  ['a failed tag check is ignored', ({ jobs }) => { findStep(jobs.stage, CHECK_TAG)['continue-on-error'] = true; }],
  ['the signature is no longer checked', ({ jobs }) => { const step = findStep(jobs.stage, CHECK_TAG); step.run = step.run.replace(' --github-signature', ''); }],
  ['the packages are not checked against the source', ({ jobs }) => { remove(jobs.verify, CHECK); }],
  ['the check is skipped', ({ jobs }) => { findStep(jobs.verify, CHECK).if = 'false'; }],
  ['stage installs dependencies', ({ jobs }) => { addRun(jobs.stage, INSTALL); }],
  ['stage builds', ({ jobs }) => { addRun(jobs.stage, 'pnpm build'); }],
  ['stage publishes directly', ({ jobs }) => { addRun(jobs.stage, 'npm publish'); }],
  ['stage approves', ({ jobs }) => { addRun(jobs.stage, 'npm stage approve'); }],
  ['stage moves a dist-tag', ({ jobs }) => { addRun(jobs.stage, 'npm dist-tag add'); }],
  ['stage takes files from verify', ({ jobs }) => { jobs.stage.steps.splice(-1, 0, { uses: `actions/download-artifact@${'a'.repeat(40)}` }); }],
  ['verify hands on more than the digest', ({ jobs }) => { jobs.verify.outputs.bundle = '${{ steps.check.outputs.bundle }}'; }],
  ['stage does not compare the digest', ({ jobs }) => { const step = findStep(jobs.stage, STAGE); step.run = step.run.replace('--package-set "$PACKAGE_SET" ', ''); }],
  ['stage computes the digest itself', ({ jobs }) => { findStep(jobs.stage, STAGE).env.PACKAGE_SET = ''; }],
  ['the run ID is pasted into the shell', ({ jobs }) => { const step = findStep(jobs.verify, FETCH); step.run = step.run.replace('"$CERTIFICATION_RUN"', '${{ inputs.certification-run }}'); }],
  ['an action follows a tag', ({ jobs }) => { jobs.stage.steps[0].uses = 'actions/checkout@v7'; }],
  ['the checkout keeps its credentials', ({ jobs }) => { jobs.stage.steps[0].with['persist-credentials'] = true; }],
  ['a cache is restored', ({ jobs }) => { findStep(jobs.stage, 'actions/setup-node').with.cache = 'npm'; }],
]) {
  test(`the staging contract check fails when ${change}`, () => {
    const workflow = read();
    mutate(workflow);
    assert.throws(() => assertStagingContract(workflow), assert.AssertionError);
  });
}
