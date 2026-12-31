import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { inspectCiRoutes, routeReport } from '../../ci/inspect-ci-routes.mjs';
import { runCiPolicyInspector } from '../../ci/inspect-ci-policy.mjs';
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
  if (endpoint === `compare/${pin}...main`) return { status: 'diverged' };
  if (endpoint.startsWith(`compare/${pin}...`)) return { status: 'ahead', merge_base_commit: { sha: pin } };
  if (endpoint === `git/trees/${tree}?recursive=1`) {
    return { sha: tree, truncated: false, tree: files.map((file) => ({ type: 'blob', path: file })) };
  }
  if (endpoint.startsWith('contents/')) {
    const [file, ref] = endpoint.slice('contents/'.length).split('?ref=');
    assert.ok(CONTROLLER_POLICY_FILES.includes(file));
    assert.ok([branch, pin, commit].includes(ref));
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
  const result = await inspectCiRoutes(snapshot, fixture);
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
  await assert.rejects(inspectCiRoutes(snapshot, (endpoint) => {
    const reply = fixture(endpoint);
    return endpoint.startsWith('contents/') ? { ...reply, sha: commit } : reply;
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
  const run = (truncated) => runCiPolicyInspector(args, {
    token: 'fixture',
    requestJson: async (endpoint) => {
      const request = endpoint.replace(/^repos\/OriginTrail\/dkg\//, '');
      if (request.startsWith('rules/branches/')) return [];
      if (request.startsWith('git/trees/')) return { ...fixture(request), truncated };
      return fixture(request);
    },
  });
  assert.equal(await run(false), 0);
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).checks.routes.status, 'fail');
  const report = fs.readFileSync(summary, 'utf8');
  assert.match(report, /4 paths would miss checks/);
  assert.match(report, /config-saves.ts.*evm:chain/);
  assert.match(report, /rotate all four pins/);
  assert.equal(await run(true), 1);
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).checks.routes.status, 'error');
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
