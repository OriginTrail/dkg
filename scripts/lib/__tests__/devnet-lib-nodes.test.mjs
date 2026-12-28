import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const LIB = fileURLToPath(new URL('../../devnet-lib.sh', import.meta.url));
// macOS ships bash 3.2 here, which expands braces inside quoted command substitutions.
const BASH = existsSync('/bin/bash') ? '/bin/bash' : 'bash';

/** One server that stands for node 1 and node 2, whatever port is asked. `answer` gets (path, body). */
async function devnet(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), 'dkg-devnet-lib-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const server = createServer((req, res) => {
    let input = '';
    req.on('data', chunk => { input += chunk; });
    req.on('end', () => {
      const body = input ? JSON.parse(input) : undefined;
      calls.push({ path: req.url, body });
      const [status, value] = answer(req.url, body, calls);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  for (const node of ['node1', 'node2']) {
    mkdirSync(join(dir, node));
    writeFileSync(join(dir, node, 'auth.token'), 'stub-token\n');
  }
  writeFileSync(join(dir, 'node2/multiaddr'), '/ip4/127.0.0.1/tcp/10002/p2p/peer-two\n');
  const run = command => new Promise(done => {
    // No waiting: a sleep in the helpers costs nothing here.
    const child = spawn(BASH, ['-c', `set -euo pipefail; . "$1"; node_port() { echo ${server.address().port}; }; sleep() { :; }; ${command}`, 'bash', LIB],
      { env: { ...process.env, DEVNET_DIR: dir, API_PORT_BASE: '1' } });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('close', status => done({ status, output }));
  });
  return { calls, run };
}

test('rejoin_node has every other node dial the node, and returns once the connection is there', async t => {
  const { calls, run } = await devnet(t, (path, _body, seen) => path === '/api/connections'
    ? [200, { connections: seen.some(call => call.path === '/api/connect') ? [{ peerId: 'peer-two', openedAt: 5 }] : [{ peerId: 'other', openedAt: 9 }] }]
    : [200, {}]);
  const { status, output } = await run('rejoin_node 2; connection_opened_at 1 peer-two');
  assert.equal(status, 0, output);
  assert.equal(output, '5');
  assert.deepEqual(calls.filter(({ path }) => path === '/api/connect').map(({ body }) => body),
    [{ multiaddr: '/ip4/127.0.0.1/tcp/10002/p2p/peer-two' }]);
});

test('rejoin_node fails and names the node that has no connection', async t => {
  const { run } = await devnet(t, path => path === '/api/connections' ? [200, { connections: [] }] : [200, { connected: true }]);
  const { status, output } = await run('rejoin_node 2');
  assert.equal(status, 1);
  assert.match(output, /no connection to node2 from: node1/);
});

test('share_statement asks an incomplete share again and stops at a refusal', async t => {
  let shares = 0;
  const { calls, run } = await devnet(t, path => path.endsWith('/swm/share') && ++shares < 3 ? [503, { retryable: true }] : [200, {}]);
  assert.equal((await run('share_statement 1 graph asset urn:x "some text"')).status, 0);
  assert.equal(shares, 3);
  const write = calls.find(({ path }) => path.endsWith('/wm/write'));
  assert.deepEqual(write.body, { contextGraphId: 'graph', quads: [{ subject: 'urn:x', predicate: 'http://schema.org/name', object: '"some text"', graph: '' }] });

  const refused = await devnet(t, path => path.endsWith('/wm/finalize') ? [409, { error: 'not now' }] : [200, {}]);
  const { status, output } = await refused.run('share_statement 1 graph asset urn:x text');
  assert.equal(status, 1);
  assert.match(output, /finalize asset on node1: 409\n.*not now/);
  assert.ok(!refused.calls.some(({ path }) => path.endsWith('/swm/share')));
});
