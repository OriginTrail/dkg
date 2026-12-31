import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { prepareCiRoutes, routeReport } from '../../ci/inspect-ci-routes.mjs';
import { controllerFileReader, GitHubApiError, runCiPolicyInspector } from '../../ci/inspect-ci-policy.mjs';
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
const config = 'packages/cli/src/config-saves.ts';
const wallet = 'packages/cli/src/publisher-wallet-index.ts';
const observability = 'docs/use-dkg/backpressure-observability.md';
const multicall = 'packages/chain/test/fixtures/multicall3-runtime-code.txt';
const readme = 'examples/README.md';
const demo = 'examples/demo/agent-a.mjs';
const solidity = 'packages/evm-module/contracts/Ask.sol';
const abi = 'packages/evm-module/abi/Ask.json';
const buildOnly = 'tools/observability/lib/w1.mjs';
const files = [config, wallet, observability, multicall, readme, demo];

// The fixture describes an older policy explicitly. Only the comparison
// revision and the no-drift control depend on today's routing rules.
const cli = ['tornado_blazegraph', 'bura_cli', 'kosava_node_ui', 'kosava_node_ui_e2e', 'kosava_supporting', 'kosava_hardhat_plugins'];
const chain = ['chain_rpc_node26', 'tornado_core', 'tornado_blazegraph', 'tornado_publisher', 'tornado_agent',
  'bura_cli', 'kosava_supporting', 'kosava_hardhat_plugins'];
const nodeLanes = [...new Set([...cli, ...chain, 'bura_blazegraph_arm64', 'bura_query'])];
const scopes = ['chain', 'publisher', 'agent'];
const staleRoutes = {
  [config]: { lanes: cli }, // No chain scope yet.
  [wallet]: { lanes: cli }, // No agent tests yet.
  [observability]: {},
  [multicall]: { lanes: chain, evmScopes: scopes },
  [readme]: {},
  [demo]: { lanes: nodeLanes, evmScopes: scopes }, // Broader than today's selection.
  [solidity]: { lanes: nodeLanes, evmScopes: scopes, abiFreshnessRelevant: true },
  [abi]: { lanes: nodeLanes, evmScopes: scopes },
  [buildOnly]: {},
};

function plannerFixture(routes) {
  const laneNames = [...nodeLanes, 'contracts'];
  const plans = Object.fromEntries(Object.entries(routes).map(([file, { lanes = [], ...flags }]) => [file, {
    lanes: Object.fromEntries(laneNames.map((lane) => [lane, lanes.includes(lane)])),
    evmScopes: [], abiFreshnessRelevant: false, buildChecks: false, ...flags,
  }]));
  return `
    export const CI_LANES = ${JSON.stringify(laneNames)};
    export const EVM_SCOPES = ${JSON.stringify(scopes)};
    const plans = ${JSON.stringify(plans)};
    export function planCi({ eventName, changeEntries }) {
      const [change] = changeEntries;
      if (eventName !== 'pull_request' || changeEntries.length !== 1 || change.status !== 'M'
        || !Array.isArray(change.paths) || change.paths.length !== 1) {
        throw new Error('Expected a pull request modifying exactly one path');
      }
      return plans[change.paths[0]];
    }
    export function needsSharedBuild(plan) {
      return plan.buildChecks === true || Object.values(plan.lanes).some(Boolean);
    }
  `;
}

function blob(file, source) {
  const bytes = Buffer.from(source);
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { sha, path: file, size: bytes.length, type: 'file', encoding: 'base64', content: bytes.toString('base64') };
}

function fixture(endpoint, { stale = true, paths = files } = {}) {
  if (endpoint === `branches/${branch}`) {
    return { name: branch, protected: true, commit: { sha: commit, commit: { tree: { sha: tree } } } };
  }
  if (endpoint === `compare/${pin}...${commit}?per_page=1`) return { status: 'ahead', merge_base_commit: { sha: pin } };
  if (endpoint === `git/trees/${tree}?recursive=1`) {
    return { sha: tree, truncated: false, tree: paths.map((file) => ({ type: 'blob', path: file })) };
  }
  if (endpoint.startsWith('contents/')) {
    const [file, ref] = endpoint.slice('contents/'.length).split('?ref=');
    assert.ok(CONTROLLER_POLICY_FILES.includes(file));
    assert.ok([pin, commit].includes(ref), endpoint);
    const historical = stale && ref === pin && file === 'scripts/lib/ci-delta.mjs';
    return blob(file, historical ? plannerFixture(staleRoutes) : read(file));
  }
  throw new Error(`unexpected endpoint ${endpoint}`);
}

async function replay(inspection, get) {
  const prepared = await prepareCiRoutes(inspection, get, controllerFileReader(get));
  const result = await prepared.inspect();
  assert.equal(result.revision, prepared.revision);
  return result;
}

test('protected replay reports only lost checks, including non-source files and EVM scopes', async () => {
  const requested = [];
  const result = await replay(snapshot, (endpoint) => {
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
      { file: config, missing: ['evm:chain'] },
      { file: wallet, missing: ['tornado_agent'] },
      { file: observability, missing: ['bura_cli', 'build'] },
      { file: multicall, missing: ['kosava_node_ui_e2e'] },
    ],
  });
  const fixed = await replay(snapshot, (endpoint) => fixture(endpoint, { stale: false }));
  assert.deepEqual(fixed.omissions, []);
  assert.equal(routeReport({ status: 'pass', details: fixed }, pin).warning, undefined);
});

test('a pin that skips demo scripts loses the supporting lane and build', async () => {
  const result = await replay(snapshot, endpoint => {
    const file = 'scripts/lib/ci-delta.mjs';
    if (endpoint === `contents/${file}?ref=${pin}`) return blob(file, plannerFixture({ [demo]: {} }));
    return fixture(endpoint, { paths: [demo] });
  });
  assert.deepEqual(result.omissions, [{ file: demo, missing: ['kosava_supporting', 'build'] }]);
});

test('identical planners import the routing rules from their own revisions', async () => {
  const planner = `
    import { needsBuild } from './ci-routing.mjs';
    export const CI_LANES = ['contracts'];
    export const EVM_SCOPES = [];
    export function planCi({ changeEntries }) {
      return { lanes: { contracts: false }, evmScopes: [], abiFreshnessRelevant: false,
        buildChecks: needsBuild(changeEntries[0].paths[0]) };
    }
    export const needsSharedBuild = plan => plan.buildChecks;
  `;
  const compare = stale => replay(snapshot, endpoint => {
    if (!endpoint.startsWith('contents/')) return fixture(endpoint, { paths: [buildOnly, readme] });
    const [file, ref] = endpoint.slice('contents/'.length).split('?ref=');
    if (file === 'scripts/lib/ci-delta.mjs') return blob(file, planner);
    assert.equal(file, 'scripts/lib/ci-routing.mjs');
    return blob(file, stale && ref === pin ? 'export const needsBuild = () => false;'
      : `export const needsBuild = file => file === ${JSON.stringify(buildOnly)};`);
  });
  assert.deepEqual((await compare(true)).omissions, [{ file: buildOnly, missing: ['build'] }]);
  assert.deepEqual((await compare(false)).omissions, []);
});

test('a current pin reuses the protected planner and downloads its modules once', async () => {
  const downloaded = [];
  const result = await replay({ ...snapshot, controller: { pin: commit } }, (endpoint) => {
    if (endpoint === `compare/${commit}...${commit}?per_page=1`) return { status: 'identical', merge_base_commit: { sha: commit } };
    if (endpoint.startsWith('contents/')) downloaded.push(endpoint);
    return fixture(endpoint);
  });
  assert.deepEqual(downloaded.sort(), [
    `contents/scripts/lib/ci-delta.mjs?ref=${commit}`, `contents/scripts/lib/ci-routing.mjs?ref=${commit}`,
  ]);
  assert.deepEqual(result, { revision: commit, tested: files.length, omissions: [] });
});

test('replay detects a build-only loss when neither planner selects any lane', async () => {
  const result = await replay(snapshot, (endpoint) => fixture(endpoint, { paths: [buildOnly] }));
  assert.deepEqual(result.omissions, [{ file: buildOnly, missing: ['build'] }]);
});

test('replay identifies losses ci:full cannot recover, including an isolated ABI check', async () => {
  for (const [file, lane] of [[solidity, 'contracts'], [abi, 'abi-freshness']]) {
    const details = await replay(snapshot, (endpoint) => fixture(endpoint, { paths: [file] }));
    assert.deepEqual(details.omissions, [{ file, missing: [lane] }]);
    const report = routeReport({ status: 'fail', details }, pin);
    for (const text of [report.lines.join('\n'), report.warning]) {
      assert.match(text, /ci:full for Node\/EVM checks only/);
      assert.match(text, /full CI manually on the affected commit for Solidity coverage and ABI freshness/);
      assert.match(text, /wait for the corrected pin/);
    }
  }
});

test('a pin from main verifies separate protected ancestry and replays the canary tree', async () => {
  const main = 'a'.repeat(40);
  const mainTree = 'b'.repeat(40);
  const inspection = {
    controller: { pin },
    checks: { provenance: { status: 'pass', details: { protectedHistory: 'main' } } },
  };
  const requested = [];
  const result = await replay(inspection, (endpoint) => {
    requested.push(endpoint);
    if (endpoint === 'branches/main') {
      return { name: 'main', protected: true, commit: { sha: main, commit: { tree: { sha: mainTree } } } };
    }
    if (endpoint.startsWith('compare/')) {
      assert.equal(endpoint, `compare/${pin}...${main}?per_page=1`);
      return { status: 'ahead', merge_base_commit: { sha: pin } };
    }
    return fixture(endpoint);
  });
  assert.deepEqual(requested.slice(0, 4), [
    `branches/${branch}`, 'branches/main', `compare/${pin}...${main}?per_page=1`, `git/trees/${tree}?recursive=1`,
  ]);
  assert.equal(result.revision, commit);
  await assert.rejects(replay(inspection, (endpoint) => endpoint === 'branches/main'
    ? { name: 'main', protected: false }
    : fixture(endpoint)), /cannot verify protected main/);
});

test('unverified revisions and incomplete trees cannot reach a planner import', async () => {
  await assert.rejects(replay({ ...snapshot, checks: { provenance: { status: 'error' } } },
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
    await assert.rejects(replay(snapshot, (endpoint) => {
      assert.ok(!endpoint.startsWith('contents/'), 'no controller should be loaded');
      return { ...fixture(endpoint), ...(endpoint.startsWith(prefix) ? override : {}) };
    }), message);
  }
  await assert.rejects(replay(snapshot, (endpoint) => {
    const reply = fixture(endpoint);
    if (endpoint === `contents/scripts/lib/ci-delta.mjs?ref=${pin}`) {
      // Even a valid first module must wait for validation of the second pair.
      return blob(reply.path, 'throw new Error("imported before validating both planners");');
    }
    return endpoint === `contents/scripts/lib/ci-routing.mjs?ref=${commit}` ? { ...reply, sha: pin } : reply;
  }), /invalid Git blob/);
});

async function audit(t, get = fixture) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const summary = path.join(directory, 'summary.md');
  const output = path.join(directory, 'policy.json');
  const args = ['--routes', '--output', output, '--summary', summary,
    '--workflow', path.join(REPO_ROOT, '.github/workflows/ci.yml'),
    '--workflow', path.join(REPO_ROOT, '.github/workflows/evm-integration.yml')];
  const requested = [];
  const status = await runCiPolicyInspector(args, {
    token: 'fixture',
    requestJson: async (endpoint) => {
      const request = endpoint.replace(/^repos\/OriginTrail\/dkg\//, '');
      requested.push(request);
      // Only the existing provenance lookup compares a branch by name.
      if (request === `compare/${pin}...main`) return { status: 'diverged' };
      if (request === `compare/${pin}...${branch}`) return { status: 'ahead' };
      if (request.startsWith('rules/branches/')) return [];
      return get(request);
    },
  });
  const { checks } = JSON.parse(fs.readFileSync(output, 'utf8'));
  return { status, checks, requested, summary: fs.readFileSync(summary, 'utf8') };
}

function assertReads(requested) {
  assert.equal(requested.filter((request) => request === `branches/${branch}`).length, 1);
  const expected = [pin, commit].flatMap((ref) => CONTROLLER_POLICY_FILES.map((file) => `contents/${file}?ref=${ref}`));
  assert.deepEqual(requested.filter((request) => request.startsWith('contents/')).sort(), expected.sort());
}

test('the inspector limits Markdown rows while preserving all omissions and ABI guidance', async t => {
  const paths = [...Array.from({ length: 100 }, (_, i) => 'packages/cli/src/fixture-' + i + '.ts'), abi];
  const plans = Object.fromEntries(paths.map(file => [file, {}]));
  const { status, checks, summary } = await audit(t, endpoint => {
    const file = 'scripts/lib/ci-delta.mjs';
    if (endpoint === `contents/${file}?ref=${pin}`) return blob(file, plannerFixture(plans));
    if (endpoint === `contents/${file}?ref=${commit}`) {
      const current = Object.fromEntries(paths.map(path => [path,
        path === abi ? { abiFreshnessRelevant: true } : { lanes: ['bura_cli'] }]));
      return blob(file, plannerFixture(current));
    }
    return fixture(endpoint, { paths });
  });
  assert.equal(status, 0);
  assert.equal(checks.routes.status, 'fail');
  const { omissions } = checks.routes.details;
  assert.deepEqual(omissions.map(entry => entry.file), paths);
  assert.deepEqual(omissions.at(-1), { file: abi, missing: ['abi-freshness'] });
  assert.equal(summary.split('\n').filter(line => line.startsWith('| `packages/cli/src/fixture-')).length, 100);
  assert.ok(!summary.includes(abi));
  assert.match(summary, /101 paths would miss checks/);
  assert.match(summary, /Showing the first 100 paths/);
  assert.match(summary, /full CI manually on the affected commit for Solidity coverage and ABI freshness/);
});

test('the inspector uses one protected revision and one read per file for freshness and replay', async (t) => {
  const { status, checks, requested, summary } = await audit(t);
  assert.equal(status, 0);
  assertReads(requested);
  assert.equal(checks.freshness.details.revision, commit);
  assert.equal(checks.routes.details.revision, commit);
  assert.equal(checks.routes.status, 'fail');
  assert.match(summary, /4 paths would miss checks/);
  assert.match(summary, /config-saves.ts.*evm:chain/);
  assert.match(summary, /rotate all four pins/);
});

test('the inspector fails on a missing or string-valued buildChecks flag in either planner', async (t) => {
  for (const revision of [commit, pin]) {
    for (const buildChecks of [undefined, 'true']) {
      const { status, checks, summary } = await audit(t, (endpoint) => {
        const file = 'scripts/lib/ci-delta.mjs';
        if (endpoint === `contents/${file}?ref=${revision}`) {
          return blob(file, plannerFixture({ [buildOnly]: { buildChecks } }));
        }
        return fixture(endpoint, { paths: [buildOnly] });
      });
      assert.equal(status, 1, `buildChecks=${buildChecks} at ${revision}`);
      assert.equal(checks.routes.status, 'error');
      assert.match(checks.routes.error, /invalid CI routing plan/);
      assert.match(summary, /Incomplete/);
      assert.doesNotMatch(summary, /0 paths would miss checks/);
    }
  }
});

test('the inspector rejects duplicate EVM scopes and Solidity plans without ABI freshness', async () => {
  for (const invalid of [{ evmScopes: ['chain', 'chain'] }, { lanes: ['contracts'], abiFreshnessRelevant: false }]) {
    await assert.rejects(replay(snapshot, (endpoint) => {
      const file = 'scripts/lib/ci-delta.mjs';
      if (endpoint === `contents/${file}?ref=${commit}`) return blob(file, plannerFixture({ [solidity]: invalid }));
      return fixture(endpoint, { paths: [solidity] });
    }), /invalid CI routing plan/);
  }
});

test('the inspector reports missing controllers as drift and fails on incomplete evidence', async (t) => {
  // A failed read outside the two planner modules still makes the shared
  // inspection incomplete. Stop before staging either planner.
  const unavailable = await audit(t, (request) => {
    if (request === `contents/scripts/ci/plan-ci.mjs?ref=${commit}`) throw new GitHubApiError(request, 503);
    return fixture(request);
  });
  assert.equal(unavailable.status, 1);
  assert.equal(unavailable.checks.freshness.status, 'error');
  assert.match(unavailable.checks.routes.error, /503/);
  assert.ok(!unavailable.requested.some((endpoint) => endpoint.startsWith('git/trees/')));
  assertReads(unavailable.requested);
  for (const file of CONTROLLER_POLICY_FILES) for (const ref of [pin, commit]) {
    const missing = await audit(t, request => {
      if (request === `contents/${file}?ref=${ref}`) throw new GitHubApiError(request, 404);
      return fixture(request, { stale: false });
    });
    assert.equal(missing.status, 1);
    assertReads(missing.requested);
    assert.equal(missing.checks.freshness.status, 'fail');
    assert.deepEqual(missing.checks.freshness.details.driftedFiles, [file]);
    assert.equal(missing.checks.routes.status, 'error');
    assert.ok(missing.checks.routes.error.includes(file + ' missing (404) at ' + ref));
    assert.ok(!missing.requested.some(endpoint => endpoint.startsWith('git/trees/')));
    assert.match(missing.summary, /Incomplete/);
    assert.doesNotMatch(missing.summary, /0 paths would miss checks/);
  }
  const invalidEntry = await audit(t, request => {
    const value = fixture(request, { stale: false });
    return request === `contents/scripts/ci/plan-ci.mjs?ref=${commit}` ? { ...value, sha: '' } : value;
  });
  assert.equal(invalidEntry.status, 1);
  assert.match(invalidEntry.checks.routes.error, /invalid blob SHA/);
  for (const [endpoint, override, message] of [
    [`contents/scripts/lib/ci-routing.mjs?ref=${commit}`, { sha: pin }, /invalid Git blob/],
    [`git/trees/${tree}?recursive=1`, { truncated: true }, /incomplete/],
  ]) {
    const invalid = await audit(t, (request) => request === endpoint ? { ...fixture(request), ...override } : fixture(request));
    assert.equal(invalid.status, 1);
    assertReads(invalid.requested);
    assert.equal(invalid.checks.routes.status, 'error');
    assert.match(invalid.checks.routes.error, message);
    assert.match(invalid.summary, /Incomplete/);
  }
});

test('replay is advisory on protected branches and runs for each controller-policy change', () => {
  const workflow = parse(read('.github/workflows/supply-chain-scan.yml'));
  const job = workflow.jobs['scanner-freshness'];
  assert.deepEqual(workflow.on.push.branches.toSorted(), ['main', 'testnet-canary']);
  for (const file of CONTROLLER_POLICY_FILES) assert.ok(workflow.on.push.paths.includes(file), file);
  // Pin the full expression, including operators and grouping. Checking its
  // terms alone would miss e.g. `github.ref_protected || ...` admitting PRs.
  assert.equal(job.if.trim().replace(/\s+/g, ' '), [
    "github.repository == 'OriginTrail/dkg' && github.ref_protected &&",
    "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/testnet-canary') &&",
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' || github.event_name == 'push')",
  ].join(' '));
  assert.deepEqual(job.permissions, { contents: 'read' });
  assert.equal(job['continue-on-error'], true);
  const replayStep = job.steps.find(step => step.run?.includes('node scripts/ci/inspect-ci-policy.mjs'));
  assert.ok(replayStep.run.includes('--routes --output ci-policy.json'));
  assert.equal(replayStep.if, undefined);
  for (const file of ['ci.yml', 'evm-integration.yml']) {
    assert.ok(replayStep.run.includes('--workflow .github/workflows/' + file));
  }
  const tooling = job.steps.find(step => step.name === 'Compare pinned CI tooling');
  assert.equal(tooling.if, "always() && github.event_name != 'push'");
  assert.ok(job.steps.some((step) => step.with?.path === 'ci-policy.json'));
});
