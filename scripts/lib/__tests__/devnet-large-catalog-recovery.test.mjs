import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const source = new URL('../../', import.meta.url);

async function run(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-catalog-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const folder of ['scripts', 'bin', 'packages/storage/dist', '.devnet/node1']) {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
  }
  for (const file of ['devnet-test-large-catalog.sh', 'devnet-lib.sh']) {
    fs.copyFileSync(new URL(file, source), path.join(root, 'scripts', file));
  }
  const write = (file, text, executable = false) => fs.writeFileSync(path.join(root, file), text,
    { mode: executable ? 0o755 : 0o644 });
  write('packages/storage/dist/index.js', '');
  write('.devnet/node1/config.json', JSON.stringify({ store: { backend: 'oxigraph-server', options: { port: 7878 } } }));
  write('.devnet/node1/auth.token', 'fixture-token');
  write('.devnet/node1/daemon.log', '');
  write('bin/node', '#!/bin/bash\nif [ "$1" = --import ] && [ "$2" = tsx ]; then shift 2; fi\nexec "$LARGE_CATALOG_TEST_NODE" "$@"\n', true);
  write('bin/curl', '#!/bin/bash\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then shift; printf "{}" > "$1"; fi; shift; done\nprintf 200\n', true);
  write('scripts/devnet.sh', `#!/bin/bash
printf 'restart:%s\\n' "\${DKG_STORE_GRAPH_CATALOG_MAX_BYTES-unset}" >> "$LARGE_CATALOG_TRACE"
printf '%s' "\${DKG_STORE_GRAPH_CATALOG_MAX_BYTES-unset}" > "$DEVNET_DIR/node1/ceiling"
`, true);
  write('scripts/devnet-large-catalog-store.mjs', `import fs from 'node:fs';
const command = process.argv[2];
const scenario = process.env.LARGE_CATALOG_CASE;
const dir = process.env.DEVNET_DIR;
fs.appendFileSync(process.env.LARGE_CATALOG_TRACE, command + '\\n');
if (command === 'load') fs.writeFileSync(dir + '/loaded', 'partial fixture');
if (command === 'remove') fs.rmSync(dir + '/loaded', { force: true });
if ((scenario === 'load-failure' && command === 'load') || (scenario === 'read-failure' && command === 'node-limit')) process.exit(1);
if ((scenario === 'load-term' && command === 'load') || (scenario === 'read-term' && command === 'node-limit')) {
  fs.writeFileSync(dir + '/held', command);
  await new Promise(() => { setInterval(() => {}, 1000); });
}
if (command === 'node-limit') fs.appendFileSync(dir + '/node1/daemon.log', 'STORE_GRAPH_CATALOG_MAX_BYTES\\n');
`);
  const trace = path.join(root, 'trace');
  const child = spawn('bash', [path.join(root, 'scripts/devnet-test-large-catalog.sh')], {
    detached: true,
    env: { ...process.env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
      DEVNET_DIR: path.join(root, '.devnet'), LARGE_CATALOG_NODE: '1', LARGE_CATALOG_LIMIT_BYTES: '1048576',
      LARGE_CATALOG_TEST_NODE: process.execPath, LARGE_CATALOG_TRACE: trace, LARGE_CATALOG_CASE: scenario },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', bytes => { output += bytes; });
  child.stderr.on('data', bytes => { output += bytes; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL'); });
  const ended = once(child, 'exit');
  if (scenario.endsWith('-term')) {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(path.join(root, '.devnet/held'))) {
      assert.equal(child.exitCode, null, output);
      assert.ok(Date.now() < deadline, 'fixture did not reach held step: ' + output);
      await delay(10);
    }
    // The comprehensive runner signals the whole suite group, including the helper.
    process.kill(-child.pid, 'SIGTERM');
  }
  const [status, signal] = await ended;
  assert.equal(signal, null, output);
  assert.equal(status, scenario === 'success' ? 0 : scenario.endsWith('-term') ? 143 : 1, output);
  assert.equal(fs.existsSync(path.join(root, '.devnet/loaded')), false, output);
  assert.equal(fs.readFileSync(path.join(root, '.devnet/node1/ceiling'), 'utf8'), 'unset', output);
  return fs.readFileSync(trace, 'utf8').trim().split('\n');
}

for (const scenario of ['load-failure', 'read-failure', 'load-term', 'read-term', 'success']) {
  test(`large catalog run restores graphs and normal node settings after ${scenario}`, { timeout: 15_000 }, async t => {
    const calls = await run(t, scenario);
    assert.equal(calls[0], 'load');
    assert.deepEqual(calls.slice(-2), ['remove', 'restart:unset']);
    if (scenario.startsWith('read-') || scenario === 'success') {
      assert.deepEqual(calls, ['load', 'restart:unset', 'check', 'restart:1048576', 'node-limit', 'remove', 'restart:unset']);
    } else assert.deepEqual(calls, ['load', 'remove', 'restart:unset']);
  });
}
