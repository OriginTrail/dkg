import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SCRIPTS = fileURLToPath(new URL('../../', import.meta.url));
const run = (file, input = '') => spawnSync(process.execPath, [file], { input, encoding: 'utf8' });

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-started-directly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a script does its work when it is started, by whatever path, and not when it is imported', t => {
  const root = folder(t);
  mkdirSync(join(root, 'real'));
  writeFileSync(join(root, 'real/check.mjs'), `import { startedDirectly } from ${JSON.stringify(new URL('../started-directly.mjs', import.meta.url).href)};
if (startedDirectly(import.meta.url)) console.log('checked');
`);
  writeFileSync(join(root, 'real/caller.mjs'), "import './check.mjs';\nconsole.log('called');\n");
  symlinkSync(join(root, 'real'), join(root, 'linked'), 'junction');
  assert.equal(run(join(root, 'real/check.mjs')).stdout, 'checked\n');
  assert.equal(run(join(root, 'linked/check.mjs')).stdout, 'checked\n');
  assert.equal(run(join(root, 'real/caller.mjs')).stdout, 'called\n');
  assert.equal(run(join(root, 'linked/caller.mjs')).stdout, 'called\n');
  // Node without a file, whose first argument is no path at all.
  const inline = spawnSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(pathToFileURL(join(root, 'real/check.mjs')).href)}; console.log('inline');`, 'word'], { encoding: 'utf8' });
  assert.equal(inline.stdout, 'inline\n');
});

test('a check judges when the checkout is reached through a link', t => {
  const root = folder(t);
  symlinkSync(SCRIPTS, join(root, 'scripts'), 'junction');
  const log = run(join(root, 'scripts/lib/qa/node-log-check.mjs'));
  assert.deepEqual([log.status, log.stderr], [2, 'usage: node-log-check.mjs <run stamp> <author|receiver>\n']);
  const contracts = spawnSync('bash', [join(root, 'scripts/test-evm-integration.sh'), 'no-such-scope'], { encoding: 'utf8' });
  assert.deepEqual([contracts.status, contracts.stderr], [1, 'Unknown EVM scope: no-such-scope\n']);
});

/**
 * Whether a module compares the address it was loaded from with something that
 * holds no real path. Node takes `import.meta.url` from the real path, so such
 * a comparison is false for a script that was started through a link.
 */
function comparesAddressAsItIs(source) {
  const tree = ts.createSourceFile('module.mjs', source, ts.ScriptTarget.Latest, true);
  const equals = [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken];
  const some = (node, matches) => matches(node) || (ts.forEachChild(node, child => some(child, matches)) ?? false);
  const address = node => node.getText(tree) === 'import.meta.url';
  const real = node => ts.isIdentifier(node) && node.text.startsWith('realpath');
  return some(tree, node => ts.isBinaryExpression(node) && equals.includes(node.operatorToken.kind) && some(node, address) && !some(node, real));
}

test('a comparison with the module\'s own address is told from other uses of the two', () => {
  for (const source of [
    'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();',
    'const started = process.argv.at(1);\nif (pathToFileURL(resolve(started)).href === import.meta.url) main();',
    'const [, started] = process.argv;\nif (started === fileURLToPath(import.meta.url)) main();',
    'if (import.meta.url !== `file://${process.argv[1]}`) return;',
  ]) assert.equal(comparesAddressAsItIs(source), true, source);
  for (const source of [
    'const entry = process.argv[1]; // import.meta.url === entry',
    'const here = fileURLToPath(import.meta.url);\nif (process.argv[1] === "all") main();',
    'if (startedDirectly(import.meta.url)) main();',
    'if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();',
  ]) assert.equal(comparesAddressAsItIs(source), false, source);
});

// Shell scripts start these by a path below the checkout as it was entered, so also through a link.
test('no script of the network and contract tests compares its address with the path it was started with as it is', () => {
  const files = [
    'run-evm-integration.mjs',
    ...readdirSync(SCRIPTS).filter(name => /^devnet-.*\.mjs$/.test(name)),
    ...readdirSync(join(SCRIPTS, 'lib'), { recursive: true }).map(name => `lib/${name.replaceAll('\\', '/')}`).filter(name => name.endsWith('.mjs') && !name.includes('__tests__')),
  ];
  for (const known of ['devnet-soak-rs-publisher.mjs', 'lib/core-constant.mjs', 'lib/qa/node-log-check.mjs']) assert.ok(files.includes(known), known);
  // This one is copied alone into a container, and started there by its real path.
  const alone = 'lib/package-certification/fixture-gateway.mjs';
  assert.deepEqual(files.filter(name => name !== alone && comparesAddressAsItIs(readFileSync(join(SCRIPTS, name), 'utf8'))), []);
});
