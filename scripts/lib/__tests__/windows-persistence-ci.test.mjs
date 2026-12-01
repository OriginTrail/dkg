import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { discoverTestSurface, secondaryRoutes } from '../test-inventory-surface.mjs';

const workflow = parse(readFileSync(new URL('../../../.github/workflows/rfc64-inventory-windows.yml', import.meta.url), 'utf8'));
const ciWorkflow = parse(readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const job = workflow.jobs['inventory-lifecycle'];

test('ordinary CI cannot cancel Windows evidence belonging to another nightly run', () => {
  // The old branch-only key cancelled run 40405910651 during its build.
  // Keep the caller's cancellation policy; this reusable job owns one attempt.
  assert.equal(workflow.concurrency.group, 'rfc64-inventory-windows-${{ github.run_id }}-${{ github.run_attempt }}');
  assert.equal(workflow.concurrency['cancel-in-progress'], true);
  assert.ok(ciWorkflow.concurrency.group.includes('nightly-equivalent'));
});

test('the Windows gate runs directly for integration pushes and through CI for pull requests', () => {
  assert.ok(Object.hasOwn(workflow.on, 'workflow_call'));
  assert.deepEqual(workflow.on.push.branches, ['integration/rfc64-devnet']);
  assert.ok(workflow.on.push.paths.includes('packages/agent/**'));
  assert.equal(workflow.on.pull_request, undefined);
  assert.deepEqual(ciWorkflow.on.pull_request.branches, ['main', 'testnet-canary']);
  assert.equal(ciWorkflow.jobs['inventory-windows'].uses, './.github/workflows/rfc64-inventory-windows.yml');
  assert.equal(ciWorkflow.jobs['inventory-windows'].if, "needs.changes.outputs.tornado_agent == 'true'");
});

test('Windows groups run every lifecycle suite exactly once', () => {
  // Every rfc64-inventory-v1 suite, including ones added later, plus these.
  const inventorySuites = readdirSync(new URL('../../../packages/agent/test/', import.meta.url))
    .filter((file) => /^rfc64-inventory-v1-.*\.test\.ts$/.test(file)).map((file) => `test/${file}`);
  assert.ok(inventorySuites.includes('test/rfc64-inventory-v1-rollback.test.ts'));
  const expectedSelectors = [
    'test/finalization-recovery-sqlite-deferred.test.ts',
    'test/finalization-recovery-sqlite-migration.test.ts',
    'test/finalization-recovery-sqlite-store.test.ts',
    ...inventorySuites,
    'test/rfc64-agent-inventory-lifecycle.test.ts',
    'test/rfc64-author-catalog-producer.test.ts',
    'test/rfc64-control-object-store-v1.test.ts',
    'test/rfc64-control-object-store-lifecycle-v1.test.ts',
    'test/rfc64-durable-file-store-v1.test.ts',
    'test/rfc64-secure-filesystem-policy-v1.test.ts',
  ];
  assert.equal(job['runs-on'], 'windows-2025-vs2026');
  assert.equal(job.strategy['fail-fast'], false);
  const selectors = job.strategy.matrix.include.flatMap((group) => group.tests.trim().split(/\s+/));
  assert.deepEqual(selectors.sort(), expectedSelectors.sort());
  assert.equal(new Set(selectors).size, selectors.length);
  // One group produces the RFC-64 Gate 0 evidence; the original two names stay.
  assert.deepEqual(job.strategy.matrix.include.filter((group) => group.evidence).map((group) => group.group), ['inventory']);
  for (const name of ['inventory', 'object-stores']) assert.ok(job.strategy.matrix.include.some((group) => group.group === name), name);
  assert.match(job.steps.find((step) => step.name === 'Run SQLite persistence tests').run,
    /--config vitest\.unit\.config\.ts\s+\$\{\{ matrix.tests \}\}/);
});

test('the Windows Node 22 gate executes the regression launcher and process-tree checks', () => {
  const node = job.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(node.with['node-version'], 22);
  const smoke = job.steps.find((step) => step.run === 'pnpm qa:check-regression-launcher');
  assert.ok(smoke); assert.equal(smoke.if, undefined); assert.equal(smoke['continue-on-error'], undefined);
  const install = job.steps.find((step) => step.name === 'Install dependencies');
  assert.ok(install);
  assert.ok(job.steps.indexOf(smoke) > job.steps.indexOf(install));
});

test('the Windows install tries again after a failed prebuilt download, on the frozen lockfile', () => {
  const install = job.steps.find((step) => step.name === 'Install dependencies');
  const lines = install.run.trim().split('\n').map((line) => line.trim());
  assert.equal(lines[0], 'pnpm install --frozen-lockfile');
  // Each retry runs only after a failure, waits first, and keeps the frozen lockfile.
  assert.equal(lines.length, 3);
  for (const retry of lines.slice(1)) {
    assert.match(retry, /^if \(\$LASTEXITCODE -ne 0\) \{ Start-Sleep -Seconds \d+; pnpm install --frozen-lockfile \}$/);
  }
  assert.equal(install.shell, undefined, 'the retries are PowerShell: the job keeps the Windows default shell');
});

const scripts = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).scripts;
const prefix = 'test:gate0:rfc64-persistence-lifecycle';
const harnessDir = 'devnet/rfc64-persistence-lifecycle';
const unitNames = ['evidence', 'process-lifecycle', 'verifier'];
const unitFiles = unitNames.map((name) => `${harnessDir}/${name}.test.ts`);
const routes = JSON.parse(readFileSync(new URL('../../../test-policy/test-routes.json', import.meta.url), 'utf8'));
const unitRoute = routes.find((entry) => entry.command === `pnpm ${prefix}:unit`);

test('canonical scripts retain developer build/generate/verify composition', () => {
  assert.equal(scripts[prefix], `pnpm run ${prefix}:generate && pnpm run ${prefix}:verify`);
  assert.equal(scripts[`${prefix}:generate`], `pnpm run ${prefix}:build && pnpm run ${prefix}:generate:only`);
  assert.match(scripts[`${prefix}:build`], /--filter @origintrail-official\/dkg-agent\.\.\./);
  assert.match(scripts[`${prefix}:build`], /--filter '!@origintrail-official\/dkg-evm-module'/);
  assert.equal(scripts[`${prefix}:generate:only`], 'node --experimental-sqlite --import tsx devnet/rfc64-persistence-lifecycle/run.ts');
  assert.equal(scripts[`${prefix}:unit`], `node --import tsx --test ${unitFiles.join(' ')}`);
});

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

test('the required unit route owns exactly the unit files across the repository', () => {
  assert.ok(unitRoute, `expected a test route for pnpm ${prefix}:unit`);
  assert.equal(unitRoute.lane, 'inventory-windows');
  assert.equal(unitRoute.cadence, 'required');
  // Resolve exactly as `pnpm test:inventory` does: no earlier route (such as
  // devnet/**) may shadow a unit file, and a widened pattern may not claim any other test.
  const resolved = secondaryRoutes(discoverTestSurface(repoRoot), routes);
  const isUnitRoute = (route) => ['pattern', 'lane', 'cadence', 'command'].every((key) => route[key] === unitRoute[key]);
  const owned = [...resolved].filter(([, route]) => isUnitRoute(route)).map(([file]) => file);
  assert.deepEqual(owned.sort(), [...unitFiles].sort());
});

test('every Gate 0 harness test, including subdirectories, is a unit file', () => {
  // Fails on a new unrouted harness test and on a missing unit file: Node 22's
  // `node --test` treats each path as a glob and silently skips one that matches
  // nothing while any other listed path exists.
  assert.deepEqual(discoverTestSurface(repoRoot, [harnessDir]).sort(), [...unitFiles].sort());
});

test('the Gate 0 unit tests also run on the Linux agent sidecar shard', () => {
  // Windows skips the POSIX-only cases; the sidecar shard runs every case.
  const posix = ciWorkflow.jobs['tornado-agent'].steps.find((step) => step.run === `pnpm ${prefix}:unit`);
  assert.equal(posix?.if, 'matrix.sidecars');
});

test('each matrix leg builds once and only inventory runs named evidence steps', () => {
  const build = job.steps.find((step) => step.run === `pnpm ${prefix}:build`);
  assert.ok(build);
  assert.equal(build.if, undefined);
  assert.equal(job.steps.filter((step) => step.run === build.run).length, 1);
  assert.equal(job['timeout-minutes'], 40);
  const expectedCommands = [
    'pnpm typecheck:devnet:rfc64-evidence',
    'pnpm test:devnet:rfc64-evidence',
    'pnpm typecheck:gate0:rfc64-persistence-lifecycle',
    `pnpm ${prefix}:unit`,
    `pnpm ${prefix}:generate:only`,
    `pnpm ${prefix}:verify`,
    'pnpm exec tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --types node,vitest/globals --skipLibCheck packages/agent/test/rfc64-inventory-v1-lifecycle.test.ts packages/agent/test/fixtures/rfc64-inventory-v1-child.ts',
  ];
  const evidence = job.steps.filter((step) => step.if === 'matrix.evidence');
  assert.deepEqual(evidence.map((step) => step.run), expectedCommands);
  const snapshot = job.steps.filter((step) => step.if === "matrix.group == 'object-stores'");
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].run.trim(), 'pnpm --filter @origintrail-official/dkg-publisher exec vitest run --config vitest.unit.config.ts test/workspace-snapshot-retirement.test.ts test/workspace-snapshot-write-scope.test.ts test/finalized-snapshot-collector.test.ts');
  assert.ok(!snapshot[0]['continue-on-error']);
  assert.ok(job.steps.indexOf(build) < job.steps.indexOf(snapshot[0]));
  assert.equal(job.steps.filter((step) => step.if).length, evidence.length + snapshot.length);
  assert.ok(evidence.every((step) => step.name && !step['continue-on-error']));
  assert.ok(job.steps.indexOf(build) < job.steps.indexOf(evidence[0]));
  assert.equal(evidence.find((step) => step.run === `pnpm ${prefix}:generate:only`)['timeout-minutes'], 20);
  for (const group of job.strategy.matrix.include) {
    assert.equal(Boolean(group.evidence), group.group === 'inventory');
  }
});
