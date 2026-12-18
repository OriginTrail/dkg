import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { parse } from 'yaml';
import { CI_LANES, WORKSPACE_OWNING_EVM_SCOPES, WORKSPACE_OWNING_LANES, WORKSPACE_RULES, needsSharedBuild, planCi } from '../ci-delta.mjs';
import { CI_MATRICES, COVERAGE_JOBS } from '../ci-lanes.mjs';
import { PRIMARY_LANE_JOBS, validatePrimaryResults } from '../ci-results.mjs';
import { EVM_TEST_SCOPES } from '../../ci/evm-test-scopes.mjs';
import { CONTROLLER_POLICY_FILES } from '../../ci/trusted-controller-pins.mjs';
import { REPO_ROOT, TRUSTED_CI_CONTROLLER_SHA, change, gateNeeds, pullRequestPlan, selectedLanes, sourceFiles, succeeded } from './ci-plan-fixtures.mjs';
import { INSTALL_HOOK_INPUTS } from '../ci-routing.mjs';
import { BROWSER_SUITE_DEFERRED, jobLane, laneExecution, requirement } from './lane-entrypoints.mjs';
import { loadReferences, packageImports, traceLaneLoads, workspaceCatalog, workspaceClosure } from './load-graph.mjs';
import { UNFOLLOWED_LOADS, loadClosureGaps, INSTALL_HOOK_READS, installReadGaps } from './load-closure.mjs';


// The workspaces that `files` import by package name, plus everything those
// workspaces depend on: what code outside the package lanes compiles against.
// Type-only imports count, since they compile.
function importedWorkspaceClosure(files) {
  const workspaceByName = new Map(Object.keys(WORKSPACE_RULES).map((workspace) => [
    JSON.parse(fs.readFileSync(path.join(REPO_ROOT, workspace, 'package.json'), 'utf8')).name,
    workspace,
  ]));
  return workspaceClosure(files.flatMap((file) => packageImports(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))
    .map((name) => workspaceByName.get(name))
    .filter(Boolean)));
}

// Path routing: what individual changed paths select on pull requests -
// git statuses, workspace manifests, repository support areas and the
// per-file triggers (browser surface, Windows lifecycle, identity wallet,
// Blazegraph arm64) - and that the lane a path selects runs or loads it.

test('deletions, renames and copies route every path they touch like edits', () => {
  const deleted = pullRequestPlan([change('packages/network-sim/src/removed.ts', 'D')]);
  assert.equal(deleted.mode, 'delta');
  assert.deepEqual(selectedLanes(deleted), ['kosava_supporting']);

  const from = 'packages/network-sim/src/moved.ts';
  const to = 'packages/query/src/moved.ts';
  const asEdits = pullRequestPlan([change(from), change(to)]);
  for (const status of ['R087', 'C075']) {
    const plan = pullRequestPlan([{ status, paths: [from, to] }]);
    assert.equal(plan.mode, 'delta', status);
    assert.deepEqual(selectedLanes(plan), selectedLanes(asEdits), status);
    assert.deepEqual(plan.evmScopes, asEdits.evmScopes, status);
  }

  // The paths themselves still decide: control-plane files and manifests that
  // appear, disappear or move keep the full profile.
  for (const changeEntry of [
    { status: 'R100', paths: ['.github/workflows/ci.yml', '.github/workflows/ci-old.yml'] },
    { status: 'D', paths: ['scripts/ci/plan-ci.mjs'] },
    { status: 'D', paths: ['packages/network-sim/package.json'] },
    { status: 'A', paths: ['packages/network-sim/package.json'] },
    { status: 'R100', paths: ['packages/network-sim/package.json', 'packages/network-sim/old.json'] },
  ]) {
    assert.equal(pullRequestPlan([changeEntry]).mode, 'full', JSON.stringify(changeEntry));
  }
});

test('multi-workspace PRs select the union of their rules instead of full CI', () => {
  const files = [
    'packages/agent/src/a.ts',
    'packages/cli/src/a.ts',
    'packages/query/src/a.ts',
    'packages/node-ui/src/a.ts',
    'packages/network-sim/src/a.ts',
  ];
  const plan = pullRequestPlan(files.map((filePath) => change(filePath)));
  assert.equal(plan.mode, 'delta');
  const union = new Set(files.flatMap((filePath) => selectedLanes(pullRequestPlan([change(filePath)]))));
  assert.deepEqual(selectedLanes(plan), CI_LANES.filter((lane) => union.has(lane)));
  assert.equal(plan.lanes.tornado_core, false, 'none of these workspaces feeds the core lane');
  assert.doesNotMatch(plan.reasons.join('\n'), /Cross-cutting/);
});

test('package-scoped manifest edits route to their workspace; install inputs stay full', () => {
  const manifest = {
    name: '@origintrail-official/dkg-publisher',
    version: '10.0.0',
    type: 'module',
    exports: { '.': './dist/index.js' },
    scripts: { build: 'tsc', test: 'vitest run' },
    dependencies: { ethers: '^6.13.0' },
  };
  const manifestPlan = (head, entries = [change('packages/publisher/package.json')], base = manifest) => pullRequestPlan(entries, {
    readManifest: (side) => JSON.stringify(side === 'base' ? base : head),
  });
  const without = (object, field) => Object.fromEntries(Object.entries(object).filter(([key]) => key !== field));
  const sourcePlan = pullRequestPlan([change('packages/publisher/src/index.ts')]);

  for (const head of [
    { ...manifest, exports: { ...manifest.exports, './sync': './dist/sync.js' } },
    { ...manifest, scripts: { ...manifest.scripts, 'benchmark:x': 'node bench.mjs' } },
    // Packing hooks run only when packing, which the shared build verifies.
    { ...manifest, scripts: { ...manifest.scripts, prepack: 'pnpm run build' } },
    { ...manifest, version: '10.0.1', files: ['dist'] },
    Object.fromEntries(Object.entries(manifest).reverse()),
  ]) {
    const plan = manifestPlan(head);
    assert.equal(plan.mode, 'delta', JSON.stringify(head));
    assert.deepEqual(selectedLanes(plan), selectedLanes(sourcePlan), JSON.stringify(head));
    assert.deepEqual(plan.evmScopes, sourcePlan.evmScopes);
    assert.match(plan.reasons.join('\n'), /Package-scoped manifest change/);
  }

  for (const [head, reason] of [
    [{ ...manifest, dependencies: { ethers: '^6.14.0' } }, /changed dependencies$/],
    [{ ...manifest, devDependencies: { tsx: '^4.0.0' } }, /changed devDependencies$/],
    [{ ...manifest, type: 'commonjs' }, /changed type$/],
    [{ ...manifest, bin: { dkg: './dist/cli.js' } }, /changed bin$/],
    [{ ...manifest, directories: { bin: './bin' } }, /changed directories$/],
    [{ ...manifest, name: '@origintrail-official/dkg-agent-next' }, /changed name$/],
    // A field only the base has changed too.
    [without(manifest, 'dependencies'), /changed dependencies$/],
    [without(manifest, 'type'), /changed type$/],
    [{ ...manifest, pnpm: { overrides: {} } }, /changed pnpm$/],
    [{ ...manifest, engines: { node: '>=22' } }, /changed engines$/],
    [{ ...manifest, somethingNew: true }, /changed somethingNew$/],
    // Every install-time hook the policy documents, plus any pnpm: hook.
    ...[
      'preinstall', 'install', 'postinstall', 'preprepare', 'prepare', 'postprepare',
      'prepublish', 'dependencies', 'pnpm:devPreinstall', 'pnpm:futureHook',
    ].map((hook) => [
      { ...manifest, scripts: { ...manifest.scripts, [hook]: 'node setup.js' } },
      new RegExp(`install lifecycle scripts ${hook}$`),
    ]),
    [{ ...manifest, scripts: 'node setup.js' }, /scripts is not a JSON object$/],
  ]) {
    const plan = manifestPlan(head);
    assert.equal(plan.mode, 'full', String(reason));
    assert.match(plan.reasons[0], reason);
  }
  // Identical text on both sides means the compared commits are not the diff.
  const identical = manifestPlan(manifest);
  assert.equal(identical.mode, 'full', 'identical base and head');
  assert.match(identical.reasons[0], /identical in both compared commits/);
  const withHook = { ...manifest, scripts: { ...manifest.scripts, postinstall: 'node setup.js' } };
  const removedHook = manifestPlan(manifest, undefined, withHook);
  assert.equal(removedHook.mode, 'full', 'removing an install hook');
  assert.match(removedHook.reasons[0], /install lifecycle scripts postinstall$/);

  const publisherManifest = [change('packages/publisher/package.json')];
  for (const [readManifest, reason] of [
    [undefined, /contents are unavailable to the planner$/],
    [() => { throw new Error('missing blob\nfatal: details'); }, /could not be read and parsed: missing blob$/],
    [() => '{ not json', /could not be read and parsed: .*JSON/],
    [(side) => (side === 'base' ? '[]' : '[1]'), /is not a JSON object$/],
  ]) {
    const plan = pullRequestPlan(publisherManifest, { readManifest });
    assert.equal(plan.mode, 'full', String(readManifest));
    assert.match(plan.reasons[0], /^Workspace manifest could not be compared: packages\/publisher\/package\.json /);
    assert.match(plan.reasons[0], reason);
  }
  assert.equal(manifestPlan(manifest, [change('package.json')]).mode, 'full', 'root manifest');
  assert.equal(manifestPlan(manifest, [change('devnet/v10-stress/package.json')]).mode, 'full', 'devnet workspace');
});

test('every pnpm workspace manifest is compared field by field or keeps full CI', () => {
  // Manifests are install inputs. Package roots are compared field by field
  // (see the test above); every other workspace pnpm installs - devnet
  // suites, CLI test fixtures - must keep the full profile.
  let checked = 0;
  for (const directory of workspaceCatalog().manifests.keys()) {
    const manifest = `${directory}/package.json`;
    if (Object.hasOwn(WORKSPACE_RULES, directory)) continue;
    assert.equal(pullRequestPlan([change(manifest)]).mode, 'full', manifest);
    checked++;
  }
  assert.ok(checked >= 3, 'devnet suites and CLI fixtures are checked');
  assert.match(
    pullRequestPlan([change('packages/cli/test-fixtures/sample-kafka-plugin/package.json')]).reasons[0],
    /^Nested workspace manifest changed/,
  );
});

test('repository support paths route to the lanes that execute them', () => {
  for (const [filePath, expected] of [
    ['devnet/rfc64-gate1-public-open/run.ts', ['tornado_blazegraph', 'tornado_agent']],
    ['devnet/rfc64-persistence-lifecycle/run.ts', ['tornado_blazegraph', 'tornado_agent']],
    ['devnet/_bootstrap/rfc64-evidence.test.ts', ['tornado_blazegraph', 'tornado_agent']],
    ['devnet/rfc64-runtime-provenance.mts', ['tornado_blazegraph', 'tornado_agent', 'bura_cli']],
    ['devnet/rfc64-cp2-private-swm-vm-recovery/batch-plan.ts', ['tornado_blazegraph', 'tornado_agent', 'bura_cli']],
    ['devnet/suites.json', ['tornado_blazegraph', 'tornado_agent']],
    ['test-systems/storage-conformance.test.ts', ['tornado_blazegraph']],
    ['devnet/v10-stress/automated.test.ts', ['tornado_blazegraph', 'tornado_agent']],
    ['devnet/rfc64-gate2-multi-asset-completeness/runtime-load-hook.ts', ['tornado_blazegraph', 'tornado_agent', 'bura_cli']],
    ['devnet/rfc64-gate2-multi-asset-completeness/adapter-process.ts', ['tornado_blazegraph', 'tornado_agent', 'bura_cli']],
    ['bench/publish-async-get.bench.ts', ['bura_cli']],
    ['tools/observability/lib/w1.mjs', []],
    // Repository scripts outside CI tooling, by who runs them: the build job
    // runs the audit scripts and their tests; devnet suites and operator
    // tools run by hand; the CLI smoke test runs the publish helpers. Any
    // other script plans full CI (ci-delta.test.mjs).
    ['scripts/audit-dial-protocol.mjs', []],
    ['scripts/check-npm-metadata.mjs', []],
    ['scripts/devnet-test-invite-flow.sh', []],
    ['scripts/import-ontology.mjs', []],
    ['scripts/repro/wm-persistence-regression.mjs', []],
    ['scripts/repro/async-queue-contention.mjs', []],
    ['scripts/repro/async-queue-contention/verdict.mjs', []],
    ['scripts/lib/__tests__/async-queue-contention-verdict.test.mjs', []],
    ['scripts/repro/rfc64-catalog-durable-head.mts', ['tornado_blazegraph', 'tornado_agent']],
    ['scripts/devnet-publish-helpers.sh', ['bura_cli']],
    // The chain lane runs the ABI sync script (sync-chain-abis.unit.test.ts).
    ['scripts/sync-chain-abis.mjs', ['tornado_core']],
    ['scripts/devnet.sh', ['tornado_blazegraph', 'tornado_agent', 'bura_cli', 'kosava_node_ui_e2e']],
    ['scripts/lib/__tests__/devnet-curated-join-helpers.test.mjs', []],
    ['test-policy/disabled-tests.json', []],
    ['.github/oxlint-baseline.json', []],
    ['.github/CODEOWNERS', []],
    ['.github/PULL_REQUEST_TEMPLATE.md', []],
    ['.github/dependabot.yml', []],
    ['.github/workflows/knip.yml', []],
  ]) {
    const plan = pullRequestPlan([change(filePath)]);
    assert.equal(plan.mode, 'delta', filePath);
    assert.equal(needsSharedBuild(plan), true, `${filePath} still needs the shared build checks`);
    assert.deepEqual(selectedLanes(plan), expected, filePath);
    assert.deepEqual(plan.evmScopes, [], filePath);
  }
});

test('the browser suite follows the UI surface and the packages its harness compiles against', () => {
  // UI surface: node-ui, its graph-viz dependency and the daemon HTTP API in
  // cli. Harness: the workspaces packages/node-ui/e2e imports, with their
  // dependencies.
  const uiSurface = ['packages/cli', 'packages/graph-viz', 'packages/node-ui'];
  const harness = importedWorkspaceClosure(sourceFiles('packages/node-ui/e2e'));
  assert.ok(harness.has('packages/core'), 'the e2e helpers import dkg-core');
  const triggers = new Set([...uiSurface, ...harness]);
  for (const [workspace, rule] of Object.entries(WORKSPACE_RULES)) {
    if (rule.forceFull) continue;
    assert.equal(rule.lanes.includes('kosava_node_ui_e2e'), triggers.has(workspace), workspace);
  }

  // The deliberate exception: the rest of the runtime scripts/devnet.sh boots
  // (the workspaces it starts and their dependencies). On the PR each runs its
  // own lanes and bura_cli's daemon tests; the browser suite follows after
  // merge. A new runtime dependency fails here until it is a trigger or listed.
  const devnet = fs.readFileSync(path.join(REPO_ROOT, 'scripts/devnet.sh'), 'utf8');
  const booted = workspaceClosure([...devnet.matchAll(/\$REPO_ROOT\/(packages\/[a-z0-9-]+)\//g)].map(([, workspace]) => workspace));
  assert.ok(booted.has('packages/agent'), 'the devnet daemons run the agent');
  const deferred = [...booted].filter((workspace) => !triggers.has(workspace) && !WORKSPACE_RULES[workspace].forceFull).sort();
  assert.deepEqual(deferred, BROWSER_SUITE_DEFERRED);
  for (const workspace of deferred) {
    const plan = pullRequestPlan([change(`${workspace}/src/index.ts`)]);
    assert.equal(plan.lanes.kosava_node_ui_e2e, false, workspace);
    assert.equal(plan.lanes.bura_cli, true, `${workspace} keeps the CLI daemon tests on the PR`);
  }
  for (const filePath of ['packages/node-ui/src/ui/pages/Dashboard.tsx', 'packages/cli/src/daemon/routes/context.ts', 'packages/core/src/constants.ts']) {
    assert.equal(pullRequestPlan([change(filePath)]).lanes.kosava_node_ui_e2e, true, filePath);
  }
  // Protected pushes, merge-queue candidates, nightly runs and `ci:full` keep it.
  for (const plan of [planCi({ eventName: 'push' }), pullRequestPlan([change('packages/agent/src/agent.ts')], { labels: ['ci:full'] })]) {
    assert.equal(plan.lanes.kosava_node_ui_e2e, true);
  }
});

test('the Windows lifecycle job follows the agent lane, which covers the closure its harnesses load', () => {
  // The Windows job runs the SQLite persistence suites and the RFC-64 Gate 0
  // and evidence harnesses, which start a real agent and run on no Linux
  // lane. ci.yml starts it on the agent lane's output and the gate requires it
  // with that lane, so every plan that runs the agent lane runs it too.
  const { jobs } = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
  const windowsLane = jobLane('inventory-windows', jobs['inventory-windows'].if);
  assert.equal(windowsLane, 'tornado_agent');
  const windowsSelected = (filePath) => pullRequestPlan([change(filePath)]).lanes[windowsLane];

  // Derive the closure from what the harnesses actually import, so a new
  // import or dependency cannot silently drop the job.
  const closure = importedWorkspaceClosure([
    ...sourceFiles('devnet/rfc64-persistence-lifecycle'),
    ...sourceFiles('devnet/_bootstrap').filter((file) => path.posix.basename(file).startsWith('rfc64-evidence')),
  ]);
  assert.ok(closure.has('packages/agent'), 'the Gate 0 harness starts a real agent');
  for (const workspace of closure) {
    assert.ok(windowsSelected(`${workspace}/src/index.ts`), workspace);
  }

  // The Windows workflow's own push filter names the same packages.
  const windowsWorkflow = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/rfc64-inventory-windows.yml'), 'utf8'));
  for (const filter of windowsWorkflow.on.push.paths) {
    const workspace = filter.match(/^(packages\/[^/]+)\/\*\*$/)?.[1];
    if (workspace) assert.ok(windowsSelected(`${workspace}/src/index.ts`), filter);
  }

  // Modules the harness loads, new or renamed persistence modules, the
  // harnesses themselves and every suite the job runs all keep the job;
  // unrelated workspaces do not.
  for (const filePath of [
    'packages/agent/src/finalization-recovery-worker.ts',
    'packages/agent/src/rfc64/journal-store-v1.ts',
    'packages/agent/src/finalization-recovery-sqlite-store-v2.ts',
    'packages/storage/src/oxigraph-store.ts',
    'packages/core/src/index.ts',
    'devnet/rfc64-persistence-lifecycle/verify.ts',
    'devnet/_bootstrap/rfc64-evidence.ts',
  ]) {
    assert.equal(windowsSelected(filePath), true, filePath);
  }
  const selectors = windowsWorkflow.jobs['inventory-lifecycle'].strategy.matrix.include
    .flatMap((group) => group.tests.trim().split(/\s+/));
  const agentTests = fs.readdirSync(path.join(REPO_ROOT, 'packages/agent/test'));
  for (const selector of selectors) {
    const matches = agentTests.filter((file) => `test/${file}`.startsWith(selector));
    assert.ok(matches.length > 0, `${selector} matches no agent test`);
    for (const file of matches) {
      assert.equal(windowsSelected(`packages/agent/test/${file}`), true, file);
    }
  }
  for (const filePath of ['packages/node-ui/src/ui/pages/Dashboard.tsx', 'packages/network-sim/src/index.ts']) {
    assert.equal(windowsSelected(filePath), false, filePath);
  }

  // The gate requires the job whenever the plan selects the agent lane.
  const persistence = pullRequestPlan([change('packages/agent/src/sqlite/owned-sqlite-v1.ts')]);
  const needs = gateNeeds(succeeded(
    'build',
    'evm-node-test-artifacts',
    'inventory-windows',
    selectedLanes(persistence).map((lane) => PRIMARY_LANE_JOBS[lane]),
  ));
  assert.deepEqual(validatePrimaryResults({ eventName: 'pull_request', plan: persistence, needs }), []);
  needs['inventory-windows'].result = 'skipped';
  assert.match(
    validatePrimaryResults({ eventName: 'pull_request', plan: persistence, needs }).join('\n'),
    /inventory-windows was selected but ended with skipped/,
  );

  // The Gate 0 harness selects the agent lane, whose code imports its
  // evidence helpers, and Blazegraph (the Gate 1 rollout tests load its
  // process lifecycle), plus the shared build checks; full plans always
  // include the lane.
  const harness = pullRequestPlan([change('devnet/rfc64-persistence-lifecycle/verify.ts')]);
  assert.deepEqual(selectedLanes(harness), ['tornado_blazegraph', 'tornado_agent']);
  assert.equal(needsSharedBuild(harness), true);
  assert.equal(planCi({ eventName: 'push' }).lanes[windowsLane], true);
});

test('each shared lifecycle input runs Gate 2 exactly once with the pinned planner', t => {
  const { jobs } = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
  const command = 'pnpm --dir devnet/rfc64-gate2-multi-asset-completeness run test:integration';
  const fallback = jobs['tornado-agent'].steps.filter(step => step.run === command);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].if, "matrix.sidecars && needs.changes.outputs.bura_cli != 'true'");
  const cli = jobs['bura-cli'].steps.filter(step => step.run === command);
  assert.equal(cli.length, 1);
  assert.equal(cli[0].if, 'matrix.shard == 1');
  for (const [job, lane] of [['bura-cli', 'bura_cli'], ['tornado-agent', 'tornado_agent']]) {
    assert.equal(jobs[job].if, "needs.changes.outputs." + lane + " == 'true'");
    assert.equal(jobs[job].strategy.matrix, "${{ fromJSON(needs.build.outputs.test_matrices)['" + job + "'] }}");
  }
  // Repository checks fetch the protected pin before running these tests.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate2-planner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of CONTROLLER_POLICY_FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), execFileSync('git', [
      '-C', REPO_ROOT, 'cat-file', 'blob', TRUSTED_CI_CONTROLLER_SHA + ':' + file,
    ]));
  }
  for (const file of ['devnet/rfc64-persistence-lifecycle/process-lifecycle.ts',
    'devnet/rfc64-persistence-lifecycle/evidence.ts', 'packages/cli/src/cli.ts']) {
    const changes = path.join(dir, 'changes.z');
    fs.writeFileSync(changes, Buffer.from('M\0' + file + '\0'));
    const { lanes } = JSON.parse(execFileSync(process.execPath, [
      'scripts/ci/plan-ci.mjs', '--event', 'pull_request', '--changes-z', changes,
    ], { cwd: dir, encoding: 'utf8' }));
    const selectCli = lanes.bura_cli;
    const agentRows = CI_MATRICES['tornado-agent'].include.filter(row => lanes.tornado_agent && row.sidecars && !selectCli);
    const cliRows = CI_MATRICES['bura-cli'].include.filter(row => selectCli && row.shard === 1);
    assert.equal(agentRows.length + cliRows.length, 1);
  }
});

test('candidate policy selects the CLI canary for individual Gate 2 dependencies', () => {
  for (const file of [
    'packages/cli/src/cli.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/runtime-load-hook.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/test/failed-head.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/test/runtime-provenance.test.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/launch-public-vm.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/launch-live.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/public-vm-launcher.ts',
    'devnet/rfc64-gate2-multi-asset-completeness/test/finalized-mode.integration.test.ts',
    'devnet/rfc64-persistence-lifecycle/process-lifecycle.ts',
    'devnet/rfc64-persistence-lifecycle/evidence.ts',
    ...sourceFiles('devnet').filter(path => /^devnet\/rfc64-runtime-[^/]+$/u.test(path)),
  ]) {
    const plan = pullRequestPlan([change(file)]);
    assert.equal(plan.mode, 'delta', file);
    assert.equal(plan.lanes.bura_cli, true, file);
  }
});

test('each changed path gets one routing decision with a fixed precedence', () => {
  // 1. Global CI inputs, and the fail-closed entries that open the support
  // table, keep full CI with a reason naming what they are.
  for (const [filePath, reason] of [
    ['scripts/ci/plan-ci.mjs', 'Global CI input changed'],
    ['.github/workflows/rfc64-inventory-windows.yml', 'CI control-plane workflow changed'],
    ['.github/workflows/nested/policy.yml', 'Unrecognised path under .github/workflows'],
    ['.github/actions/upload-vitest-junit/action.yml', 'Composite action used by CI jobs changed'],
    ['devnet/v10-stress/package.json', 'Devnet workspace manifest changed'],
  ]) {
    const plan = pullRequestPlan([change(filePath)]);
    assert.equal(plan.mode, 'full', filePath);
    assert.equal(plan.reasons[0], `${reason}: ${filePath}`);
  }
  // 2. A workspace wins over a support area with the same path shape.
  const agentDevnet = pullRequestPlan([change('packages/agent/devnet/rfc64-private-catalog/run.mjs')]);
  assert.deepEqual(selectedLanes(agentDevnet), selectedLanes(pullRequestPlan([change('packages/agent/src/agent.ts')])));
  assert.equal(agentDevnet.buildChecks, false);
  // 3. Support areas declare the shared build checks explicitly.
  for (const filePath of ['.github/CODEOWNERS', 'tools/observability/lib/w1.mjs']) {
    const plan = pullRequestPlan([change(filePath)]);
    assert.equal(plan.mode, 'delta', filePath);
    assert.equal(plan.buildChecks, true, filePath);
    assert.deepEqual(selectedLanes(plan), [], filePath);
  }
  // 4. A path claimed only by a trigger is routed by it alone.
  const imageContract = pullRequestPlan([change('blazegraph-image.json')]);
  assert.deepEqual(selectedLanes(imageContract), ['tornado_blazegraph', 'bura_cli', 'bura_blazegraph_arm64']);
  assert.equal(imageContract.buildChecks, false);
  // 5. Everything else fails closed.
  assert.match(pullRequestPlan([change('new-root-tool.ts')]).reasons[0], /^Unclassified path changed/);
});

test('the mutation pilot configuration selects the core job that runs it', () => {
  for (const file of ['test-policy/stryker.config.mjs', 'test-policy/vitest.mutation.config.ts']) {
    assert.deepEqual(selectedLanes(pullRequestPlan([change(file)])), ['tornado_core'], file);
  }
  // The rest of test-policy/ is still checked by the shared build checks alone.
  assert.deepEqual(selectedLanes(pullRequestPlan([change('test-policy/vitest.properties.config.ts')])), []);
});

test('every file a lane runs, or loads by relative path, selects that lane', () => {
  // Seeds: what CI executes (laneSeeds in lane-entrypoints.mjs) - each
  // lane's workspace code and tests, the support files its job commands
  // name, and the repository scripts the workspace scripts CI runs name.
  // What those files load comes from traceLaneLoads and dependenciesOf in
  // load-graph.mjs, which list the forms they follow. Each file reached must
  // select the lane or scope that loads it, or plan full CI.
  const { seeds, unresolved, workspaceSeeds } = laneExecution();
  const trace = traceLaneLoads(seeds, { workspaceSeeds });
  const loadedBy = trace.loaded;

  for (const [target, requirement, why] of [
    ['packages/node-ui/e2e/bootstrap-devnet-runtime.ts', 'kosava_node_ui_e2e', 'the bootstrap failure child fixture imports production orchestration'],
    ['packages/node-ui/e2e/helpers/devnet.ts', 'kosava_node_ui_e2e', 'bootstrap orchestration reads the selected directory through its devnet helper'],
    ['packages/node-ui/src/ui/agent-identity-api.ts', 'evm:chain', 'the wallet integration suite loads shared identity transport through the API'],
    ['packages/node-ui/src/ui/assertion-identity.ts', 'evm:chain', 'the wallet integration suite loads the API assertion decoder'],
    ['packages/node-ui/src/ui/assertions-page.ts', 'evm:chain', 'the wallet integration suite loads shared assertion discovery through the API'],
    ['packages/node-ui/src/ui/knowledge-asset-publish.ts', 'evm:chain', 'the wallet integration suite loads the publish module through the API facade'],
    ['packages/node-ui/src/ui/query-bindings.ts', 'evm:chain', 'assertion discovery decodes terms through the shared binding codec'],
    ['packages/node-ui/src/rdf-literal.ts', 'evm:chain', 'shared assertion discovery decodes reserved UAL literals'],
    ['packages/publisher/src/materialization-assertion-version.ts', 'kosava_node_ui', 'the UI metadata regression loads the shared assertion version reader'],
    ['packages/query/README.md', 'bura_query', 'the query security tests read the README'],
    ['packages/cli/src/extraction/markdown-extractor.ts', 'tornado_agent', 'agent tests import CLI source'],
    ['packages/cli/src/daemon.ts', 'kosava_node_ui', 'node-ui tests scan the CLI daemon sources'],
    ['packages/agent/src/dkg-agent-join.ts', 'tornado_core', 'the chain RPC-site census reads agent sources'],
    ['packages/agent/src/remote-query-handler.ts', 'tornado_core', 'the chain RPC-site census reads the extracted remote query authority check'],
    ['packages/agent/src/sync/exact-assets.ts', 'tornado_agent', 'the Agent stream receiver loads exact asset parsing'],
    ['packages/agent/src/sync/exact-batch-stream-contract.ts', 'tornado_agent', 'the Agent stream tests load the proof contract'],
    ['packages/agent/src/sync/wire-compression.ts', 'tornado_agent', 'the Agent stream receiver loads wire compression'],
    ['packages/core/src/experimental-exact-batch-wire.ts', 'tornado_core', 'the Core stream tests load the fixed wire codec'],
    ['devnet/rfc64-runtime-provenance.mts', 'bura_cli', 'the CLI-started Gate 2 adapter imports the shared runtime modules'],
    ['devnet/rfc64-persistence-lifecycle/process-lifecycle.ts', 'tornado_blazegraph', 'the Blazegraph job runs the Gate 1 rollout tests'],
    ['test-systems/storage-conformance.test.ts', 'tornado_blazegraph', 'pnpm test:conformance runs in the Blazegraph job'],
    ['devnet/rfc64-persistence-lifecycle/verify.ts', 'tornado_agent', 'the reusable Windows workflow, run on the agent lane, runs the Gate 0 harness'],
    ['scripts/devnet.sh', 'bura_cli', 'the CLI Blazegraph smoke fixture sources the devnet bootstrap'],
    ['scripts/copy-cli-runtime-assets.mjs', 'build-output:packages/cli', 'the CLI build copies its runtime assets into the build output every lane restores'],
    ['packages/cli/scripts/verify-node-sqlite-runtime.mjs', 'install', "every job's install runs the root and CLI preinstall hooks"],
    ['packages/cli/markitdown-build-info.json', 'install', "every job's install runs the CLI postinstall, which reads it"],
  ]) {
    assert.ok(loadedBy.get(target)?.has(requirement), why);
  }
  // The ABI sync route rests on a chain test that runs the script, not on the
  // vendored-ABI test's hint that names it.
  const syncTest = 'packages/chain/test/sync-chain-abis.unit.test.ts';
  assert.ok(loadReferences(syncTest, fs.readFileSync(path.join(REPO_ROOT, syncTest), 'utf8')).runs.includes('scripts/sync-chain-abis.mjs'));
  // Every file INSTALL_HOOK_INPUTS routes to full CI is still one an install
  // hook reaches; the gap check below finds any it misses.
  const readInputs = new Set([...INSTALL_HOOK_READS.values()].flatMap(({ reads }) => reads));
  assert.deepEqual(INSTALL_HOOK_INPUTS.filter((file) => !loadedBy.get(file)?.has(requirement.install) && !readInputs.has(file)), [], 'stale INSTALL_HOOK_DEPENDENCIES paths');
  // What install code reads from a directory the trace cannot resolve is
  // declared in INSTALL_HOOK_DEPENDENCIES, and each file it reads plans full CI.
  assert.deepEqual(installReadGaps(trace), { undeclared: [], stale: [], notFull: [], misnamed: [] });
  const coreStreamSeeds = new Map(sourceFiles('packages/core')
    .filter((file) => /^packages\/core\/test\/experimental-exact-batch-.*\.test\.ts$/.test(file))
    .map((file) => [file, new Map([['tornado_core', 'Core stream tests']])]));
  assert.equal(coreStreamSeeds.size, 3, 'trace the transport, loopback and pure wire suites');
  const coreStreamTrace = traceLaneLoads(coreStreamSeeds);
  assert.deepEqual([...coreStreamTrace.loaded.keys()].filter((file) => file.startsWith('packages/agent/')),
    [], 'the fixed Core stream codec and its tests must not load Agent source');
  const { missing, unexplained, computed } = loadClosureGaps(trace, { unresolved });
  assert.deepEqual(missing, [], 'a change to these files must select the lane or EVM scope that loads them');
  // A load the trace cannot follow fails closed until it is listed with the
  // reason it needs no route, and a listed load that is gone is dropped.
  assert.deepEqual(unexplained, [], 'list each computed load in UNFOLLOWED_LOADS with why it needs no route');
  assert.deepEqual([...UNFOLLOWED_LOADS.keys()].filter((entry) => !computed.includes(entry)), [], 'stale UNFOLLOWED_LOADS entries');
});

test('owning lanes and scopes cover every job that runs the workspace', () => {
  // The guard above seeds each workspace's files with its owning lanes, so
  // those are checked here against what CI executes, not against the routing
  // tables: the Vitest topology the lane jobs' matrices are compiled from,
  // the workspaces a lane job's steps filter to (such as the Blazegraph job's
  // storage, EPCIS and agent suites) and the workspace each EVM scope's suites
  // live in.
  const missing = [];
  for (const [job, packages] of Object.entries(COVERAGE_JOBS)) {
    const lane = jobLane(job, '');
    for (const name of Object.keys(packages)) {
      if (!WORKSPACE_OWNING_LANES[`packages/${name}`]?.includes(lane)) missing.push(`${lane} runs the packages/${name} Vitest suite`);
    }
  }
  for (const [scope, { packageDirectory }] of Object.entries(EVM_TEST_SCOPES)) {
    if (!WORKSPACE_OWNING_EVM_SCOPES[packageDirectory]?.includes(scope)) missing.push(`evm:${scope} runs ${packageDirectory} suites`);
  }
  // A job that runs a workspace by filter may be selected through an implied
  // lane (the agent lane brings the Blazegraph job), so check the plan.
  const workspaceByName = new Map(Object.keys(WORKSPACE_RULES).map((workspace) => [
    JSON.parse(fs.readFileSync(path.join(REPO_ROOT, workspace, 'package.json'), 'utf8')).name,
    workspace,
  ]));
  const { jobs } = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
  let filtered = 0;
  for (const [lane, job] of Object.entries(PRIMARY_LANE_JOBS)) {
    const runs = (jobs[job].steps ?? []).map(({ run = '' }) => run).join('\n');
    for (const [, name] of runs.matchAll(/--filter\s+(@origintrail-official\/[\w-]+)/g)) {
      const workspace = workspaceByName.get(name);
      if (!workspace || WORKSPACE_RULES[workspace].forceFull) continue;
      filtered += 1;
      if (!pullRequestPlan([change(`${workspace}/src/index.ts`)]).lanes[lane]) missing.push(`${lane} runs ${workspace} in ${job}`);
    }
  }
  assert.ok(filtered >= 5, 'the lane jobs that filter to a workspace are checked');
  assert.deepEqual(missing, []);
});

test('demo suites stay wired into the supporting job', () => {
  // Demo changes route to the supporting lane, whose job runs both demo apps' suites.
  assert.deepEqual(WORKSPACE_OWNING_LANES.demo, ['kosava_supporting']);
  const { jobs } = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
  const supportingRuns = jobs[PRIMARY_LANE_JOBS.kosava_supporting].steps.map(({ run = '' }) => run).join('\n');
  assert.ok(supportingRuns.includes('--filter @origintrail-official/dkg-demo'), 'demo tests must stay in CI');
  const demoManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'demo/package.json'), 'utf8'));
  assert.match(demoManifest.scripts.test, /kafka-streams\/test\/\*\.mjs/);
  assert.match(demoManifest.scripts.test, /epcis-bike\/test\/\*\.mjs/);
});

test('a document a test reads is a CI input; other documentation stays docs-only', () => {
  // PATH_TRIGGERS is the one home of that fact: its claim alone lifts a path
  // out of the docs-only profile (RELEASE_PROCESS.md matches the root *.md
  // documentation rule) and selects the lane whose tests read it.
  // Only that lane: not the rule of the package the document belongs to.
  for (const [filePath, lane] of [['RELEASE_PROCESS.md', 'bura_cli'], ['packages/query/README.md', 'bura_query']]) {
    const plan = pullRequestPlan([change(filePath)]);
    assert.equal(plan.mode, 'delta', filePath);
    assert.deepEqual(selectedLanes(plan), [lane], filePath);
    assert.deepEqual(plan.evmScopes, [], filePath);
  }
  // A claimed file that is not documentation keeps its package rule too.
  const skill = pullRequestPlan([change('packages/cli/skills/dkg-node/SKILL.md')]);
  assert.equal(skill.lanes.bura_cli, true);
  assert.equal(skill.lanes.kosava_supporting, true);
  for (const filePath of ['CHANGELOG.md', 'packages/agent/README.md', 'packages/query/CHANGELOG.md', 'docs/ci-delta-policy.md']) {
    assert.equal(pullRequestPlan([change(filePath)]).mode, 'docs-only', filePath);
  }
});

test('the Blazegraph lane covers agent live suites and scoped query catalogs', () => {
  // The Blazegraph job runs the agent's live Blazegraph suites, so every plan
  // that runs the agent lane selects the Blazegraph lane too: its output
  // starts the job, and the gate requires it.
  const job = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')).jobs['tornado-blazegraph'];
  assert.equal(job.if, "needs.changes.outputs.tornado_blazegraph == 'true'");
  assert.ok(job.steps.some(({ run = '' }) => run.includes('dkg-agent exec vitest run --config vitest.blazegraph.config.ts')));
  assert.ok(job.steps.some(({ run = '' }) => run.includes('DKG_REQUIRE_BLAZEGRAPH=1 pnpm --filter @origintrail-official/dkg-query exec vitest run test/graph-list-reads.test.ts')));
  assert.ok(job.steps.some(({ run = '' }) => run.includes('DKG_REQUIRE_BLAZEGRAPH=1 pnpm --filter @origintrail-official/dkg-query exec vitest run test/scoped-catalog-backend.test.ts')));
  assert.ok(job.steps.some(({ run = '' }) => run.includes('DKG_REQUIRE_BLAZEGRAPH=1 pnpm --filter @origintrail-official/dkg-query exec vitest run test/graph-set-dedup-backend.test.ts')));
  for (const filePath of [
    'packages/query/src/scoped-content-graph-catalog.ts',
    'packages/query/test/scoped-catalog-backend.test.ts',
    'packages/agent/test-live/rfc64-legacy-swm-boundary-v1.blazegraph.test.ts',
    'packages/agent/src/dkg-agent.ts',
    'packages/core/src/index.ts',
    'devnet/v10-stress/automated.test.ts',
  ]) {
    const plan = pullRequestPlan([change(filePath)]);
    assert.equal(plan.lanes.tornado_agent, true, filePath);
    assert.equal(plan.lanes.tornado_blazegraph, true, filePath);
  }
  assert.equal(pullRequestPlan([change('packages/network-sim/src/index.ts')]).lanes.tornado_blazegraph, false);
});

// The share promote lookup differential provisions the image pinned in blazegraph-image.json. The one reader of that file is
// packages/cli/blazegraph-image-metadata.cjs, which validates the whole contract, so the step runs the reader instead of interpreting the
// JSON itself. The step's script runs here against a copy of the reader, a contract fixture and stub docker/curl/pnpm/sleep commands.
function runPromoteLookupStep(t, contract, { readiness = true } = {}) {
  const job = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')).jobs['tornado-blazegraph'];
  const step = job.steps.find(({ name = '' }) => name.startsWith('Share promote lookup live differential on the provisioned Blazegraph image'));
  assert.ok(step, 'the Blazegraph job runs the share promote lookup differential on the provisioned image');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-lookup-step-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['packages/cli/blazegraph-image-metadata.cjs', 'packages/storage/blazegraph-namespace-contract.cjs']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, file), path.join(root, file));
  }
  fs.writeFileSync(path.join(root, 'blazegraph-image.json'), JSON.stringify(contract));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(root, 'calls.log');
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('docker', 'echo "docker $*" >> "$CALLS"\nif [ "$1" = port ]; then printf "0.0.0.0:49321\\n[::]:49321\\n"; fi\nexit 0');
  stub('curl', `echo "curl $*" >> "$CALLS"\nexit ${readiness ? 0 : 22}`);
  stub('sleep', 'exit 0');
  stub('pnpm', 'echo "pnpm $* URL=$BLAZEGRAPH_TEST_URL REQUIRE_U001F_COLLAPSE=$BLAZEGRAPH_REQUIRE_U001F_COLLAPSE" >> "$CALLS"\nexit 0');
  fs.writeFileSync(path.join(root, 'step.sh'), step.run);
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', 'step.sh'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CALLS: calls, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2' },
  });
  return { ...result, calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [] };
}

test('the share promote lookup step reads the pinned Blazegraph image through its canonical reader', (t) => {
  const contract = { image: 'example.invalid/blazegraph:9@sha256:abc', containerPort: 9999, dataPath: '/data' };
  const container = 'dkg-ci-promote-lookup-blazegraph-42-2';
  const ok = runPromoteLookupStep(t, contract);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.deepEqual(ok.calls, [
    `docker run -d --name ${container} -p 127.0.0.1::9999 example.invalid/blazegraph:9@sha256:abc`,
    `docker port ${container} 9999/tcp`,
    'curl -sf -o /dev/null --max-time 2 http://127.0.0.1:49321/bigdata/status',
    'pnpm --filter @origintrail-official/dkg-publisher exec vitest run --config vitest.blazegraph.config.ts test-live/async-promote-bounded-lookup.blazegraph.test.ts'
      + ' URL=http://127.0.0.1:49321/bigdata/namespace/kb/sparql REQUIRE_U001F_COLLAPSE=1',
    `docker rm -f ${container}`,
  ]);

  // The reader rejects a contract it does not accept, so the step stops before any container exists; a private
  // interpretation of the JSON would pass the string port straight to docker.
  const invalid = runPromoteLookupStep(t, { ...contract, containerPort: '9999' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /containerPort must be an integer from 1 through 65535/);
  assert.deepEqual(invalid.calls, []);

  // A pinned image that never serves still fails the step with the container removed.
  const unready = runPromoteLookupStep(t, contract, { readiness: false });
  assert.equal(unready.status, 1);
  assert.match(unready.stdout, /::error::Pinned Blazegraph image did not serve \/bigdata\/status within 120s/);
  assert.equal(unready.calls.at(-1), `docker rm -f ${container}`);
  assert.equal(unready.calls.some((call) => call.startsWith('pnpm')), false);
});

test('primary persistence integration keeps the Agent wrapper in the Agent layer', () => {
  const wrapper = 'packages/agent/src/internal/context-graph-cache-invalidating-store.ts';
  const traceTest = (file, lane) => traceLaneLoads(new Map([
    [file, new Map([[lane, 'primary persistence integration']])],
  ]));
  const publisher = traceTest('packages/publisher/test/async-lift-primary-persistence.blazegraph.integration.test.ts', 'tornado_publisher');
  assert.deepEqual([...publisher.loaded.keys()].filter(file => file.startsWith('packages/agent/')), []);
  const agent = traceTest('packages/agent/test-live/primary-persistence-cache-wrapper.blazegraph.test.ts', 'tornado_agent');
  assert.equal(agent.loaded.get(wrapper)?.has('tornado_agent'), true);
  assert.equal(agent.loaded.get('packages/publisher/test/_helpers/primary-persistence-blazegraph.ts')?.has('tornado_agent'), true);
  const plan = pullRequestPlan([change(wrapper)]);
  assert.equal(plan.mode, 'delta');
  assert.equal(plan.lanes.tornado_agent, true);
  assert.equal(plan.lanes.tornado_blazegraph, true);
  assert.equal(plan.lanes.tornado_publisher, false);
});

test('identity-wallet browser actions select the real-EVM chain scope', () => {
  // Every shape IDENTITY_WALLET_EVM_PATTERNS matches, including the extension
  // alternation (the .tsx spelling is a shape probe, not an existing file).
  for (const filePath of [
    'packages/node-ui/src/ui/web3/identityWalletActions.ts',
    'packages/node-ui/src/ui/web3/identityWalletActions.tsx',
    'packages/node-ui/src/ui/web3/browserWalletTransaction.ts',
    'packages/node-ui/src/ui/pages/identity-wallets/useIdentityWalletManagement.ts',
    'packages/node-ui/src/ui/web3/session.ts',
    'packages/node-ui/src/ui/stores/wallet.ts',
    'packages/node-ui/integration/identity-wallet-actions-v10.test.ts',
    'packages/cli/src/daemon/routes/identity-wallets.ts',
    'packages/cli/src/context-graph-identifiers.ts',
  ]) {
    const plan = pullRequestPlan([change(filePath)]);
    assert.deepEqual(plan.evmScopes, ['chain'], filePath);
    assert.match(plan.reasons.join('\n'), /identity-wallet browser actions/, filePath);
  }

  for (const filePath of [
    'packages/node-ui/src/ui/pages/Dashboard.tsx',
    'packages/cli/src/daemon/routes/context.ts',
  ]) {
    assert.deepEqual(pullRequestPlan([change(filePath)]).evmScopes, [], filePath);
  }

  // The planner cannot import the manifest (it runs from the
  // trusted-controller sparse checkout), so link the two copies from here:
  // every node-ui file the chain scope actually RUNS must also be a planner
  // trigger, and renaming or moving the journey fails here instead of
  // silently shrinking the lane.
  const nodeUiChainFiles = EVM_TEST_SCOPES.chain.files
    .filter((file) => file.startsWith('../node-ui/'))
    .map((file) => file.replace('../node-ui/', 'packages/node-ui/'));
  assert.ok(nodeUiChainFiles.length > 0);
  for (const filePath of nodeUiChainFiles) {
    assert.deepEqual(pullRequestPlan([change(filePath)]).evmScopes, ['chain'], filePath);
  }
});

test('Blazegraph provisioning changes include the native arm64 contract lane', () => {
  const rootContract = pullRequestPlan([change('blazegraph-image.json')]);
  // The Blazegraph job also runs the share promote lookup differential on the pinned image, so a bump of it re-runs that lane.
  assert.deepEqual(selectedLanes(rootContract), ['tornado_blazegraph', 'bura_cli', 'bura_blazegraph_arm64']);
  // The arm64 job's contract check runs the CLI's metadata parser, which
  // loads the storage package's namespace contract.
  assert.ok(pullRequestPlan([change('packages/storage/blazegraph-namespace-contract.cjs')]).lanes.bura_blazegraph_arm64);

  const cliProvisioner = pullRequestPlan([
    change('packages/cli/src/daemon/blazegraph-new-provisioner.ts'),
  ]);
  assert.deepEqual(selectedLanes(cliProvisioner), [
    'tornado_blazegraph',
    'bura_cli',
    'bura_blazegraph_arm64',
    'kosava_node_ui',
    'kosava_node_ui_e2e',
    'kosava_supporting',
    'kosava_hardhat_plugins',
  ]);
});

// The publisher queue graph coverage test
// (packages/publisher/test/async-lift-queue-graph-coverage.test.ts) scans every
// workspace's src for the queue's graph IRIs, graph constants and source
// labels. A path pattern cannot see what a file says, and widening the
// publisher lane to all of agent and cli src would send it to every agent-only
// or cli-only PR, so this scan stands in for the content check: the repository
// checks job runs it on every PR that changes code, and it fails until a file
// that names the queue selects the lane that runs the coverage test.
const QUEUE_GRAPH_LANE = 'tornado_publisher';
const QUEUE_GRAPH_COVERAGE_TEST = 'packages/publisher/test/async-lift-queue-graph-coverage.test.ts';
const QUEUE_GRAPH_STRING = /urn:dkg:publisher|publisher\.(?:asyncLift\.|queueUsage\.lift)/;
const QUEUE_GRAPH_IDENTIFIERS = new Set([
  'DEFAULT_CONTROL_GRAPH_URI', 'DEFAULT_WALLET_LOCK_GRAPH_URI', 'DEFAULT_JOURNAL_GRAPH_URI', 'DEFAULT_GRAPH_URI',
]);

// What the code of one file names of the publisher queue: string and template
// literals and identifiers, never comments.
function queueVocabulary(file, text) {
  const hits = [];
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (QUEUE_GRAPH_STRING.test(node.text)) hits.push(node.text);
    } else if (ts.isIdentifier(node) && QUEUE_GRAPH_IDENTIFIERS.has(node.text)) {
      hits.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind));
  return hits;
}

// The files of `files` that name the queue and whose change does not select
// the lane that runs the coverage test.
function queueGraphRoutingGaps(files, read) {
  return files
    .filter((file) => queueVocabulary(file, read(file)).length > 0)
    .filter((file) => !pullRequestPlan([change(file)]).lanes[QUEUE_GRAPH_LANE]);
}

test('a source file that names a publisher queue graph or label selects the lane that runs the coverage test', () => {
  const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
  const sources = Object.keys(WORKSPACE_RULES)
    .filter((workspace) => fs.existsSync(path.join(REPO_ROOT, workspace, 'src')))
    .flatMap((workspace) => sourceFiles(`${workspace}/src`))
    .filter((file) => /\.(?:ts|tsx|mts)$/.test(file) && !file.endsWith('.d.ts'));
  // The cheap text filter first; the code scan decides.
  const naming = sources.filter((file) => /urn:dkg:publisher|publisher\.(?:asyncLift|queueUsage)|_GRAPH_URI/.test(read(file)))
    .filter((file) => queueVocabulary(file, read(file)).length > 0);
  // The scan sees the one reference outside the publisher package and the queue's own definitions.
  assert.ok(naming.includes('packages/cli/src/daemon/chain-reset-wipe.ts'), 'the cli chain-reset wipe names the queue prefix');
  assert.ok(naming.includes('packages/publisher/src/async-lift-control-plane.ts'), 'the queue defines its graph IRIs');
  assert.deepEqual(queueGraphRoutingGaps(naming, read), [],
    'add each of these files to the publisher queue graph coverage trigger in PATH_TRIGGERS (ci-routing.mjs)');

  // The one file outside the publisher package that names the queue is routed by its trigger, and the storage
  // routing test the coverage test reads by the storage rule: each adds the publisher lane to its package's rule.
  const wipe = pullRequestPlan([change('packages/cli/src/daemon/chain-reset-wipe.ts')]);
  assert.match(wipe.reasons.join('\n'), /publisher queue graph coverage test/);
  assert.ok(wipe.lanes.tornado_publisher && wipe.lanes.bura_cli);
  assert.ok(pullRequestPlan([change('packages/storage/test/store-control-routing.test.ts')]).lanes.tornado_publisher);
  assert.ok(pullRequestPlan([change(QUEUE_GRAPH_COVERAGE_TEST)]).lanes.tornado_publisher);

  // The trigger is not widened: the rest of agent and cli src stays off the publisher lane, and only a file
  // that names the queue (the scan above) is added to it.
  for (const file of [
    'packages/agent/src/internal/context-graph-cache-invalidating-store.ts',
    'packages/agent/src/dkg-agent-publish.ts',
    'packages/cli/src/daemon/resource-usage-log.ts',
    'packages/cli/src/publisher-runner.ts',
    'packages/cli/src/daemon/routes/publisher.ts',
  ]) {
    assert.equal(pullRequestPlan([change(file)]).lanes.tornado_publisher, false, file);
  }
});

test('the queue scan sees the references a new agent or cli file would add, and not a comment', () => {
  const planted = {
    'packages/agent/src/planted-iri.ts': "const journal = 'urn:dkg:publisher:journal';",
    'packages/agent/src/planted-template.ts': 'const g = `urn:dkg:publisher:${name}`;',
    'packages/cli/src/daemon/planted-label.ts': "await store.query(q, { source: 'publisher.asyncLift.sneaky' });",
    'packages/cli/src/planted-queue-usage.ts': "const s = 'publisher.queueUsage.liftJournal';",
    'packages/agent/src/planted-constant.ts': "import { DEFAULT_WALLET_LOCK_GRAPH_URI } from './x.js'; use(DEFAULT_WALLET_LOCK_GRAPH_URI);",
    'packages/agent/src/planted-comment.ts': "// the queue lives in urn:dkg:publisher:control-plane, see publisher.asyncLift.getStatus\n/* DEFAULT_GRAPH_URI */\nexport {};",
    'packages/agent/src/planted-unrelated.ts': "const g = 'urn:dkg:agent:cg';",
  };
  const read = (file) => planted[file];
  // None of them is a file a trigger names, so none selects the lane by its path: the gaps are what the scan reports,
  // and the routing test above fails with exactly this list for a file like them.
  assert.deepEqual(queueGraphRoutingGaps(Object.keys(planted), read), [
    'packages/agent/src/planted-iri.ts',
    'packages/agent/src/planted-template.ts',
    'packages/cli/src/daemon/planted-label.ts',
    'packages/cli/src/planted-queue-usage.ts',
    'packages/agent/src/planted-constant.ts',
  ]);
  // A file that is routed (the one the trigger names, and any publisher file) is not a gap.
  assert.deepEqual(queueGraphRoutingGaps(['packages/cli/src/daemon/chain-reset-wipe.ts'], () => "const p = 'urn:dkg:publisher:';"), []);
  assert.deepEqual(queueGraphRoutingGaps(['packages/publisher/src/x.ts'], () => "const p = 'publisher.asyncLift.x';"), []);
});

test('the queue scan runs in the repository checks of every PR that changes code, and reads what the coverage test reads', () => {
  const ci = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
  const checks = ci.jobs['repository-checks'];
  assert.equal(checks.if, "needs.changes.outputs.run_node == 'true'");
  assert.ok(checks.steps.some(({ run = '' }) => run.trim() === 'pnpm run test:scripts'));
  const scripts = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts;
  assert.match(scripts['test:scripts'], /scripts\/lib\/__tests__\/\*\.test\.mjs/);
  // Every code change that does not select the publisher lane still plans the build job, and the
  // repository checks with it, so the scan runs.
  for (const file of ['packages/agent/src/planted-iri.ts', 'packages/cli/src/daemon/planted-label.ts', 'packages/node-ui/src/planted.ts']) {
    const plan = pullRequestPlan([change(file, 'A')]);
    assert.equal(plan.mode, 'delta', file);
    assert.equal(needsSharedBuild(plan), true, file);
  }
  // The scan's vocabulary is the coverage test's: its graph IRIs, constants and label patterns.
  const coverage = fs.readFileSync(path.join(REPO_ROOT, QUEUE_GRAPH_COVERAGE_TEST), 'utf8');
  for (const needle of [
    'urn:dkg:publisher:control-plane', 'urn:dkg:publisher:wallet-locks', 'urn:dkg:publisher:journal', "'urn:dkg:publisher:'",
    ...QUEUE_GRAPH_IDENTIFIERS, 'asyncLift\\.', 'queueUsage\\.lift',
  ]) {
    assert.ok(coverage.includes(needle), `the coverage test no longer names ${needle}; keep this scan in step`);
  }
});
