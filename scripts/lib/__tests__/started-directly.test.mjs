import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// Network suites start these by the path of the checkout as it was entered. Without arguments each only says how it is called.
const CHECKS = [
  'lib/devnet-proof-journal.mjs', 'lib/devnet-publish-one.mjs',
  'lib/qa/content-shapes.mjs', 'lib/qa/context-graph-listing.mjs', 'lib/qa/hub-rotation-authority.mjs', 'lib/qa/hub-rotation-contract.mjs', 'lib/qa/node-log-check.mjs',
];

test('a check answers when the checkout is reached through a link', t => {
  const root = folder(t);
  symlinkSync(SCRIPTS, join(root, 'scripts'), 'junction');
  for (const name of CHECKS) {
    const { status, stderr } = run(join(root, 'scripts', name));
    // One that takes itself for imported says nothing and ends with 0, which its suite takes for a yes.
    assert.notEqual(status, 0, name);
    assert.match(stderr, /usage: |^Expected /, name);
  }
  const contracts = spawnSync('bash', [join(root, 'scripts/test-evm-integration.sh'), 'no-such-scope'], { encoding: 'utf8' });
  assert.deepEqual([contracts.status, contracts.stderr], [1, 'Unknown EVM scope: no-such-scope\n']);
});
