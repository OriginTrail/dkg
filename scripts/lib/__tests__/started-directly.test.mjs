import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
  const inline = spawnSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(join(root, 'real/check.mjs'))}; console.log('inline');`, 'word'], { encoding: 'utf8' });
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

// Shell scripts start these by a path below the checkout as it was entered, so also through a link.
test('no script of the network and contract tests compares the path it was started with as it is', () => {
  const files = [
    'run-evm-integration.mjs',
    ...readdirSync(SCRIPTS).filter(name => /^devnet-.*\.mjs$/.test(name)),
    ...readdirSync(join(SCRIPTS, 'lib'), { recursive: true }).filter(name => name.endsWith('.mjs') && !name.includes('__tests__')).map(name => `lib/${name}`),
  ];
  for (const known of ['devnet-soak-rs-publisher.mjs', 'lib/core-constant.mjs', 'lib/qa/node-log-check.mjs']) assert.ok(files.includes(known), known);
  // Compared by hand it has to be the real path. The gateway is copied alone into a container and started there by that path.
  const asItIs = /(?<!realpathSync\()process\.argv\[1\](?! &&)/;
  assert.deepEqual(files.filter(name => asItIs.test(readFileSync(join(SCRIPTS, name), 'utf8'))), ['lib/package-certification/fixture-gateway.mjs']);
});
