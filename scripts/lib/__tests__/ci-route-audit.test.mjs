import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { inspectCiRoutes, routeReport } from '../../ci/inspect-ci-routes.mjs';
import { GitHubApiError, runCiPolicyInspector } from '../../ci/inspect-ci-policy.mjs';
import { CONTROLLER_POLICY_FILES } from '../../ci/trusted-controller-pins.mjs';
import { REPO_ROOT, TRUSTED_CI_CONTROLLER_SHA as pin } from './ci-plan-fixtures.mjs';

const branch = 'testnet-canary';
const commit = 'c'.repeat(40);
const tree = 'd'.repeat(40);
const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const snapshot = {
  controller: { pin },
  checks: { provenance: { status: 'pass', details: { protectedHistory: branch } } },
};
const files = [
  'packages/cli/src/config-saves.ts',
  'packages/cli/src/publisher-wallet-index.ts',
  'docs/use-dkg/backpressure-observability.md',
  'packages/chain/test/fixtures/multicall3-runtime-code.txt',
  'examples/README.md',
  'examples/demo/agent-a.mjs',
];

function fixture(endpoint, stale = true) {
  if (endpoint === `branches/${branch}`) {
    return { name: branch, protected: true, commit: { sha: commit, commit: { tree: { sha: tree } } } };
  }
  if (endpoint === `compare/${pin}...${commit}?per_page=1`) return { status: 'ahead', merge_base_commit: { sha: pin } };
  if (endpoint === `git/trees/${tree}?recursive=1`) {
    return { sha: tree, truncated: false, tree: files.map((file) => ({ type: 'blob', path: file })) };
  }
  if (endpoint.startsWith('contents/')) {
    const [file, ref] = endpoint.slice('contents/'.length).split('?ref=');
    assert.ok(CONTROLLER_POLICY_FILES.includes(file));
    assert.ok([pin, commit].includes(ref), endpoint);
    // Simulate the stale policy with the real planner. A broader demo route
    // is harmless, while the other four files each lose an obligation.
    let source = read(file);
    if (stale && ref === pin) {
      source = source.replaceAll('config-saves', 'config-was-saved')
        .replaceAll('wallet-index', 'old-wallet-index')
        .replaceAll('backpressure-observability', 'old-backpressure')
        .replaceAll('multicall3-runtime-code', 'old-runtime')
        .replaceAll('examples/demo', 'demo');
    }
    const bytes = Buffer.from(source);
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return { sha, path: file, size: bytes.length, type: 'file', encoding: 'base64', content: bytes.toString('base64') };
  }
  throw new Error(`unexpected endpoint ${endpoint}`);
}

test('protected replay reports only lost checks, including non-source files and EVM scopes', async () => {
  const requested = [];
  const result = await inspectCiRoutes(snapshot, (endpoint) => {
    requested.push(endpoint);
    return fixture(endpoint);
  });
  assert.deepEqual(requested.sort(), [
    `branches/${branch}`,
    `compare/${pin}...${commit}?per_page=1`,
    `git/trees/${tree}?recursive=1`,
    ...[pin, commit].flatMap((ref) => ['ci-delta.mjs', 'ci-routing.mjs'].map((file) => `contents/scripts/lib/${file}?ref=${ref}`)),
  ].sort());
  assert.throws(() => fixture(`compare/${pin}...${branch}?per_page=1`), /unexpected endpoint/);
  assert.throws(() => fixture(`contents/scripts/lib/ci-delta.mjs?ref=${branch}`), /testnet-canary/);
  assert.deepEqual(result, {
    revision: commit, tested: 6,
    omissions: [
      { file: files[0], missing: ['evm:chain'] },
      { file: files[1], missing: ['tornado_agent'] },
      { file: files[2], missing: ['bura_cli', 'build'] },
      { file: files[3], missing: ['kosava_node_ui_e2e'] },
    ],
  });
  const fixed = await inspectCiRoutes(snapshot, (endpoint) => fixture(endpoint, false));
  assert.deepEqual(fixed.omissions, []);
  assert.equal(routeReport({ status: 'pass', details: fixed }, pin).warning, undefined);
});

test('ci:full cannot recover a missing Solidity or ABI trigger', () => {
  for (const lane of ['contracts', 'abi-freshness']) {
    const omissions = [{ file: 'fixture.txt', missing: [lane] }];
    const report = routeReport({ status: 'fail', details: { revision: commit, tested: 1, omissions } }, pin);
    for (const text of [report.lines.join('\n'), report.warning]) {
      assert.match(text, /ci:full for Node\/EVM checks only/);
      assert.match(text, /full CI manually on the affected commit for Solidity coverage and ABI freshness/);
      assert.match(text, /wait for the corrected pin/);
    }
  }
});

test('unverified revisions and incomplete trees cannot reach a planner import', async () => {
  await assert.rejects(inspectCiRoutes({ ...snapshot, checks: { provenance: { status: 'error' } } },
    () => assert.fail('no requests permitted')), /unverified controller pin/);
  for (const [prefix, override, message] of [
    ['branches/', { protected: false }, /protected testnet-canary tip/],
    ['branches/', { name: 'unreviewed' }, /protected testnet-canary tip/],
    ['compare/', { merge_base_commit: { sha: commit } }, /cannot verify/],
    ['compare/', { status: 'diverged' }, /cannot verify/],
    ['git/trees/', { truncated: true }, /incomplete/],
    ['git/trees/', { sha: pin }, /incomplete/],
    ['git/trees/', { tree: [] }, /invalid/],
  ]) {
    await assert.rejects(inspectCiRoutes(snapshot, (endpoint) => {
      assert.ok(!endpoint.startsWith('contents/'), 'no controller should be loaded');
      return { ...fixture(endpoint), ...(endpoint.startsWith(prefix) ? override : {}) };
    }), message);
  }
  await assert.rejects(inspectCiRoutes({
    ...snapshot, checks: { ...snapshot.checks, freshness: { details: { revision: pin } } },
  }, fixture), /revisions differ/);
  await assert.rejects(inspectCiRoutes(snapshot, (endpoint) => {
    const reply = fixture(endpoint);
    if (endpoint === `contents/scripts/lib/ci-delta.mjs?ref=${pin}`) {
      // Even a valid first module must wait for validation of the second pair.
      const bytes = Buffer.from('throw new Error("imported before validating both planners");');
      const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return { ...reply, content: bytes.toString('base64'), size: bytes.length, sha };
    }
    return endpoint === `contents/scripts/lib/ci-routing.mjs?ref=${commit}` ? { ...reply, sha: pin } : reply;
  }), /invalid Git blob/);
});

test('the inspector warns on omissions and fails the replay step on incomplete evidence', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const summary = path.join(directory, 'summary.md');
  const output = path.join(directory, 'policy.json');
  const args = ['--routes', '--output', output, '--summary', summary,
    '--workflow', path.join(REPO_ROOT, '.github/workflows/ci.yml'),
    '--workflow', path.join(REPO_ROOT, '.github/workflows/evm-integration.yml')];
  const requested = [];
  const run = (fault) => runCiPolicyInspector(args, {
    token: 'fixture',
    requestJson: async (endpoint) => {
      const request = endpoint.replace(/^repos\/OriginTrail\/dkg\//, '');
      requested.push(request);
      // Only the existing provenance lookup compares a branch by name.
      if (request === `compare/${pin}...main`) return { status: 'diverged' };
      if (request === `compare/${pin}...${branch}`) return { status: 'ahead' };
      if (request.startsWith('rules/branches/')) return [];
      if (fault === 'truncated' && request.startsWith('git/trees/')) return { ...fixture(request), truncated: true };
      if (fault === 'unavailable' && request === `contents/scripts/ci/plan-ci.mjs?ref=${commit}`) {
        throw new GitHubApiError(request, 503);
      }
      if (fault === 'missing' && request === `contents/scripts/lib/ci-routing.mjs?ref=${pin}`) {
        throw new GitHubApiError(request, 404);
      }
      if (fault === 'invalid' && request === `contents/scripts/lib/ci-routing.mjs?ref=${commit}`) {
        return { ...fixture(request), sha: pin };
      }
      return fixture(request);
    },
  });
  const checks = () => JSON.parse(fs.readFileSync(output, 'utf8')).checks;
  const assertReads = () => {
    assert.equal(requested.filter((request) => request === `branches/${branch}`).length, 1);
    const expected = [pin, commit].flatMap((ref) => CONTROLLER_POLICY_FILES.map((file) => `contents/${file}?ref=${ref}`));
    assert.deepEqual(requested.filter((request) => request.startsWith('contents/')).sort(), expected.sort());
    requested.length = 0;
  };
  assert.equal(await run(), 0);
  assertReads();
  assert.equal(checks().freshness.details.revision, commit);
  assert.equal(checks().routes.details.revision, commit);
  assert.equal(checks().routes.status, 'fail');
  const report = fs.readFileSync(summary, 'utf8');
  assert.match(report, /4 paths would miss checks/);
  assert.match(report, /config-saves.ts.*evm:chain/);
  assert.match(report, /rotate all four pins/);
  // A failed read outside the two planner modules still makes the shared
  // inspection incomplete. Stop before staging either planner.
  assert.equal(await run('unavailable'), 1);
  assert.equal(checks().freshness.status, 'error');
  assert.match(checks().routes.error, /503/);
  assert.ok(!requested.some((endpoint) => endpoint.startsWith('git/trees/')));
  assertReads();
  assert.equal(await run('missing'), 1);
  assertReads();
  assert.equal(checks().freshness.status, 'fail');
  assert.ok(checks().freshness.details.driftedFiles.includes('scripts/lib/ci-routing.mjs'));
  assert.match(checks().routes.error, /404/);
  assert.equal(await run('invalid'), 1);
  assertReads();
  assert.match(checks().routes.error, /invalid Git blob/);
  assert.equal(await run('truncated'), 1);
  assertReads();
  assert.equal(checks().routes.status, 'error');
  assert.match(fs.readFileSync(summary, 'utf8'), /Incomplete/);
});

test('replay is advisory on protected branches and runs for each controller-policy change', () => {
  const workflow = parse(read('.github/workflows/supply-chain-scan.yml'));
  const job = workflow.jobs['scanner-freshness'];
  for (const file of CONTROLLER_POLICY_FILES) assert.ok(workflow.on.push.paths.includes(file), file);
  assert.match(job.if, /github.ref_protected/);
  assert.match(job.if, /github.repository == 'OriginTrail\/dkg'/);
  assert.doesNotMatch(job.if, /pull_request/);
  assert.match(job.if, /github.event_name == 'schedule'/);
  assert.match(job.if, /github.event_name == 'push'/);
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job['continue-on-error'], true);
  assert.ok(job.steps.some((step) => step.run?.includes('--routes --output ci-policy.json')));
  assert.ok(job.steps.some((step) => step.with?.path === 'ci-policy.json'));
});
