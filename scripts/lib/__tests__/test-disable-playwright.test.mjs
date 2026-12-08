import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';
import { analyzeD1Source, analyzeD2Source } from '../disabled-test-scanner.mjs';
import { githubOutputsForPlan, planCi } from '../ci-delta.mjs';
import { createTestFixtureImportResolver } from '../test-fixture-imports.mjs';
import { analyzeTestSource } from '../disabled-test-scanner.mjs';
import { computeDiffFindings } from '../disabled-test-git.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const gate = path.join(root, 'scripts/ci/check-disabled-tests.mjs');

test('Playwright fixme declarations, runtime annotations and references are audited', () => {
  for (const source of [
    "test.fixme('case', () => {});",
    "test('case', () => { test.fixme(true, 'known failure'); });",
    'const pending = test.fixme;',
  ]) {
    const findings = analyzeD1Source("import { test } from '@playwright/test';\n" + source, 'e2e/browser.spec.ts');
    assert.equal(findings.length, 1, source);
    assert.equal(findings[0].api, 'test.fixme');
  }
});

test('Playwright suite skips retain canonical fingerprints through aliases and chains', () => {
  const direct = analyzeD1Source("describe.skip('suite', () => {});", 'test/browser.spec.ts')[0];
  for (const source of [
    "import { test } from '@playwright/test'; test.describe.skip('suite', () => {});",
    "import { test as check } from '@playwright/test'; check.describe.skip('suite', () => {});",
    "import * as pw from '@playwright/test'; pw.test.describe.skip('suite', () => {});",
    "import { test } from '@playwright/test'; test['describe']['skip']('suite', () => {});",
  ]) {
    const findings = analyzeD1Source(source, 'test/browser.spec.ts');
    assert.equal(findings.length, 1, source);
    assert.equal(findings[0].fingerprint, direct.fingerprint, source);
  }
  for (const source of [
    "import { test } from '@playwright/test'; test.describe('active suite', () => {});",
    "import { test } from '@playwright/test'; function helper(test) { test.describe.skip('ordinary object'); }",
    "import { test } from 'another-library'; test.fixme('ordinary object');",
    "const source = \"test.describe.skip('text')\"; // test.fixme('comment')",
  ]) assert.deepEqual(analyzeD1Source(source, 'test/browser.spec.ts'), [], source);
});

test('static brace exclusions cannot hide test directories or test/spec filename alternatives', () => {
  const patterns = [
    '**/*.{test,spec}.{ts,tsx}', '**/{src,test}/**', '**/{unit,{tests,e2e}}/**',
    '**/{tes{t,ts},src}/**', '**/*.{spec,stories}.ts',
  ];
  for (const pattern of patterns) {
    const findings = analyzeD2Source(`export default { test: { exclude: [${JSON.stringify(pattern)}] } };`, 'vitest.config.ts');
    assert.equal(findings.length, 1, pattern);
    assert.equal(findings[0].value, pattern);
  }
  assert.deepEqual(analyzeD2Source("export default { test: { exclude: ['**/{dist,build}/**', '**/*.{png,jpg}'] } };", 'vitest.config.ts'), []);
});

test('computed exclusion values stay explicit and wrapped static arrays stay inspectable', () => {
  const source = [
    "const staticExclusions = ['**/*.{test,spec}.ts'] as const;",
    'export default { test: { exclude: [',
    '...staticExclusions,',
    '`**/${suite}/**`,',
    'makeExclusions(),',
    "enabled ? 'test/slow/**' : 'test/fast/**',",
    '] } };',
  ].join('\n');
  const findings = analyzeD2Source(source, 'vitest.config.ts');
  assert.equal(findings.length, 4);
  assert.equal(new Set(findings.map(x => x.fingerprint)).size, 4);
});

test('large brace products and ranges fail closed without unbounded expansion', () => {
  for (const pattern of ['**/{1..1000000000}/**', '**/' + '{a,b}'.repeat(20) + '/**']) {
    assert.equal(analyzeD2Source(`export default { test: { exclude: [${JSON.stringify(pattern)}] } };`, 'vitest.config.ts').length, 1);
  }
});

test('local fixtures retain Playwright provenance through extension and re-exports', () => {
  const files = new Map([
    ['e2e/fixtures/base.ts', "import { test as base } from '@playwright/test'; export const test = base.extend<Fixtures>({});"],
    ['e2e/fixtures/rich.ts', "import { test as base } from './base.js'; const rich = base.extend({}); export { rich as test };"],
    ['e2e/fixtures/index.ts', "export { test } from './rich.js';"],
    ['e2e/fixtures/cycle.ts', "export { test } from './cycle.js';"],
    ['e2e/fixtures/ordinary.ts', 'export const test = { fixme() {} };'],
  ]);
  const resolveTestImport = createTestFixtureImportResolver(file => files.get(file));
  for (const name of ['base', 'rich', 'index']) {
    const result = analyzeTestSource(`import { test as check } from '../fixtures/${name}.js'; check.fixme('fixture test', () => {});`,
      'e2e/specs/example.spec.ts', { resolveTestImport });
    assert.equal(result.disabled.length, 1, name);
    assert.equal(result.disabled[0].api, 'test.fixme');
  }
  for (const name of ['cycle', 'ordinary', 'missing']) {
    assert.equal(resolveTestImport(`../fixtures/${name}.js`, 'test', 'e2e/specs/example.spec.ts'), undefined, name);
  }
});

test('explicit ordinary exports override framework stars in either declaration order', () => {
  for (const explicit of [
    'export const test = { fixme() {}, skip() {} };',
    'const helper = { fixme() {}, skip() {} }; export { helper as test };',
    "export { test } from './ordinary.js';",
    'export function test() {}',
    'export const { test } = { test: { fixme() {}, skip() {} } };',
    'export class test {}',
    "export * as test from './ordinary.js';",
  ]) {
    for (const statements of [
      ["export * from '@playwright/test';", explicit],
      [explicit, "export * from '@playwright/test';"],
    ]) {
      const source = statements.join('\n');
      const files = new Map([
        ['fixture.ts', source],
        ['ordinary.ts', 'export const test = { fixme() {}, skip() {} };'],
        ['framework.ts', "export * from '@playwright/test';"],
      ]);
      const resolveTestImport = createTestFixtureImportResolver(file => files.get(file));
      assert.equal(resolveTestImport('./fixture.js', 'test', 'example.spec.ts'), undefined, source);
      for (const api of ['fixme', 'skip']) {
        assert.deepEqual(analyzeTestSource(`import { test } from './fixture.js'; test.${api}('ordinary helper');`,
          'example.spec.ts', { resolveTestImport }).disabled, [], source);
      }
      assert.equal(resolveTestImport('./framework.js', 'test', 'example.spec.ts'), 'test');
    }
  }
});

test('revision-based fixture analysis keeps directory imports, moves and copies distinct', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-fixture-history-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'scanner test');
  git('config', 'user.email', 'scanner@example.invalid');
  git('config', 'maintenance.auto', 'false');
  fs.mkdirSync(path.join(fixture, 'test/fixtures'), { recursive: true });
  const source = "import { test } from './fixtures'; test.fixme('fixture debt', () => {});\n";
  fs.writeFileSync(path.join(fixture, 'test/fixtures/index.ts'), "export { test } from '@playwright/test';");
  fs.writeFileSync(path.join(fixture, 'test/old.spec.ts'), source);
  git('add', '.'); git('commit', '-qm', 'existing fixture debt');
  const base = git('rev-parse', 'HEAD');
  git('mv', 'test/old.spec.ts', 'test/moved.spec.ts');
  fs.writeFileSync(path.join(fixture, 'test/moved.spec.ts'), source.replace("'./fixtures'", "'./fixtures/index.js'"));
  git('add', '.');
  git('commit', '-qm', 'move fixture test');
  const moved = git('rev-parse', 'HEAD');
  assert.deepEqual(computeDiffFindings(base, moved, fixture).results.map(x => x.verdict), ['grandfathered']);
  fs.writeFileSync(path.join(fixture, 'test/copied.spec.ts'), source);
  git('add', '.'); git('commit', '-qm', 'copy fixture test');
  assert.deepEqual(computeDiffFindings(moved, 'HEAD', fixture).results.map(x => x.verdict), ['new']);
});

test('shared barrel diamonds have bounded work and cyclic misses cannot poison provenance', () => {
  const files = new Map();
  const layers = 24;
  for (let n = 0; n < layers; n++) {
    for (const side of ['a', 'b']) files.set(`fixtures/${side}${n}.ts`, n === layers - 1
      ? 'export const test = { fixme() {} };'
      : `export * from './a${n + 1}.js'; export * from './b${n + 1}.js';`);
  }
  files.set('fixtures/cycle-a.ts', "export * from './cycle-b.js'; export { test } from '@playwright/test';");
  files.set('fixtures/cycle-b.ts', "export * from './cycle-a.js';");
  const resolve = createTestFixtureImportResolver(file => files.get(file), { maxResolutionSteps: layers * 12 });
  assert.equal(resolve('./fixtures/a0.js', 'test', 'example.spec.ts'), undefined);
  assert.equal(resolve('./fixtures/b0.js', 'test', 'example.spec.ts'), undefined);
  assert.equal(resolve('./fixtures/cycle-a.js', 'test', 'example.spec.ts'), 'test');
  assert.equal(resolve('./fixtures/cycle-b.js', 'test', 'example.spec.ts'), 'test');
  const limited = createTestFixtureImportResolver(file => files.get(file), { maxResolutionSteps: 3 });
  assert.throws(() => limited('./fixtures/a0.js', 'test', 'example.spec.ts'), /exceeds 3 steps/);
});

test('changing only a fixture reports the new suppression in its unchanged importing spec', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-fixture-only-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'scanner test'); git('config', 'user.email', 'scanner@example.invalid');
  git('config', 'maintenance.auto', 'false');
  fs.mkdirSync(path.join(fixture, 'test/fixtures'), { recursive: true });
  const helper = path.join(fixture, 'test/fixtures/index.ts');
  fs.writeFileSync(helper, 'export const test = { fixme() {} };');
  fs.writeFileSync(path.join(fixture, 'test/example.spec.ts'), "import { test } from './fixtures'; test.fixme('fixture-only change', () => {});");
  git('add', '.'); git('commit', '-qm', 'ordinary fixture');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(helper, "export { test } from '@playwright/test';");
  git('add', '.'); git('commit', '-qm', 'change fixture only');
  fs.writeFileSync(helper, '// working tree is unrelated');
  assert.deepEqual(computeDiffFindings(base, 'HEAD', fixture).results.map(x => [x.filePath, x.verdict]), [['test/example.spec.ts', 'new']]);
});

test('fixture provenance comes from each compared revision, independent of the working tree', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-fixture-provenance-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'scanner test');
  git('config', 'user.email', 'scanner@example.invalid');
  git('config', 'maintenance.auto', 'false');
  fs.mkdirSync(path.join(fixture, 'test/fixtures'), { recursive: true });
  const helper = path.join(fixture, 'test/fixtures/index.ts');
  const spec = path.join(fixture, 'test/example.spec.ts');
  const source = "import { test } from './fixtures'; test.fixme('newly disabled', () => {});\n";
  fs.writeFileSync(helper, 'export const test = { fixme() {} };');
  fs.writeFileSync(spec, source);
  git('add', '.'); git('commit', '-qm', 'ordinary helper');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(helper, "export { test } from '@playwright/test';");
  fs.writeFileSync(spec, source + '// now a Playwright test\n');
  git('add', '.'); git('commit', '-qm', 'introduce actual test suppression');
  const head = git('rev-parse', 'HEAD');
  fs.writeFileSync(helper, 'export const test = { fixme() {} };');
  fs.writeFileSync(spec, '// unrelated working tree');
  assert.deepEqual(computeDiffFindings(base, head, fixture).results.map(x => x.verdict), ['new']);
  assert.deepEqual(computeDiffFindings(head, base, fixture).results, []);
});

test('the required PR and merge-queue build runs the debt gate on the candidate', () => {
  const workflow = parse(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const eventName of ['pull_request', 'merge_group']) {
    assert.ok(Object.hasOwn(workflow.on, eventName));
    const plan = planCi({ eventName, changeEntries: [{ status: 'M', paths: ['packages/node-ui/e2e/new.spec.ts'] }] });
    assert.equal(githubOutputsForPlan(plan).run_node, 'true', eventName);
  }
  const build = workflow.jobs.build;
  assert.equal(build.if, "needs.changes.outputs.run_node == 'true'");
  assert.equal(build.steps.find(x => x.uses?.startsWith('actions/checkout@')).with.ref, '${{ github.sha }}');
  const lint = build.steps.find(x => x.run === 'pnpm lint');
  assert.ok(lint);
  assert.equal(lint.if, undefined);
  assert.equal(lint['continue-on-error'], undefined);
  assert.match(manifest.scripts.lint, /&& pnpm run lint:tests/);
  assert.match(manifest.scripts['lint:tests'], /&& node scripts\/ci\/check-disabled-tests\.mjs/);
  assert.ok(workflow.jobs['ci-gate'].needs.includes('build'));
});

test('the actual debt gate rejects new Playwright suppressions and brace exclusions', t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'disabled-playwright-gate-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'test-policy'));
  fs.mkdirSync(path.join(fixture, 'e2e'));
  fs.mkdirSync(path.join(fixture, 'e2e/fixtures'));
  fs.writeFileSync(path.join(fixture, 'e2e/fixtures/base.ts'), "import { test as base } from '@playwright/test'; export const test = base.extend({});");
  fs.writeFileSync(path.join(fixture, 'test-policy/disabled-tests.json'), '[]');
  execFileSync('git', ['init', '-q'], { cwd: fixture });
  for (const [file, source, api] of [
    ['e2e/browser.spec.ts', "import { test } from '@playwright/test'; test.fixme('new case', () => {});", 'test.fixme'],
    ['e2e/browser.spec.ts', "import { test } from '@playwright/test'; test.describe.skip('new suite', () => {});", 'describe.skip'],
    ['e2e/browser.spec.ts', "import { test as check } from './fixtures/base.js'; check.fixme('fixture regression', () => {});", 'test.fixme'],
    ['vitest.config.ts', "export default { test: { exclude: ['**/*.{test,spec}.ts'] } };", 'vitest.exclude'],
  ]) {
    fs.writeFileSync(path.join(fixture, file), source);
    const result = spawnSync(process.execPath, [gate], { cwd: fixture, encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: '', DKG_TEST_EXCEPTION_EXPIRY: 'warn' } });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(`(${api})`), result.stderr);
    fs.unlinkSync(path.join(fixture, file));
  }
});
