// What the devnet scripts written in Node share (scripts/lib/devnet-check-run.mjs).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkRun, devnetFromEnv, everyStep, until } from '../devnet-check-run.mjs';

test('a run passes only when something was checked and nothing failed', async () => {
  const lines = [];
  const start = () => checkRun(line => lines.push(line));
  assert.equal(start().finish(), 1);
  const good = start();
  assert.equal(await good.check('one', async () => '3 s'), true);
  assert.equal(good.finish(), 0);
  const mixed = start();
  await mixed.check('one', () => {});
  assert.equal(await mixed.check('two', async () => { throw new Error('not there'); }), false);
  assert.equal(mixed.finish(), 1);
  assert.deepEqual(lines, ['0 passed, 0 failed', '  PASS: one (3 s)', '1 passed, 0 failed', '  PASS: one', '  FAIL: two: not there', '1 passed, 1 failed']);
});

test('a wait that ends without success says what was seen last', async () => {
  let looks = 0;
  assert.equal((await until(async () => ({ ok: ++looks === 2, why: 'early' }), 1, 1)).ok, true);
  await assert.rejects(until(async () => ({ ok: false, why: 'node 3 holds []' }), 0.01, 1), /not within 0\.01s, last seen: node 3 holds \[\]/);
});

test('an answer that is no result is an error, never an empty list of rows', async (t) => {
  let status = 200, body = { result: { bindings: [{ s: '<urn:x>' }] } };
  const server = createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = status; res.end(JSON.stringify(body)); }); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const devnet = devnetFromEnv({ DEVNET_DIR: '/nonexistent', API_PORT_BASE: String(server.address().port) });
  assert.deepEqual(await devnet.rows(1, {}), { rows: [{ s: '<urn:x>' }] });
  body = { result: { bindings: [] } };
  assert.deepEqual(await devnet.rows(1, {}), { rows: [] });
  body = { result: {} };
  assert.match((await devnet.rows(1, {})).error, /INVALID_BINDINGS/);
  [status, body] = [503, { error: 'busy' }];
  assert.match((await devnet.rows(1, {})).error, /HTTP_ERROR, HTTP 503/);
  assert.throws(() => devnet.stored(1, '?s ?p ?o'), /the store of node 1 could not be read/);
  await assert.rejects(devnet.ask(1, 'GET', '/api/status'), /node 1 GET \/api\/status: HTTP 503 .*busy/);
});

test('a node connects to another one by its saved address, and a refusal is an error', async (t) => {
  let answer = { connected: true };
  const asked = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    asked.push([req.url, JSON.parse(body)]);
    res.end(JSON.stringify(answer));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = mkdtempSync(join(tmpdir(), 'devnet-connect-'));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true }); });
  mkdirSync(join(dir, 'node2'));
  writeFileSync(join(dir, 'node2/multiaddr'), '/ip4/127.0.0.1/tcp/1/p2p/two\n');
  const devnet = devnetFromEnv({ DEVNET_DIR: dir, API_PORT_BASE: String(server.address().port) });
  await devnet.connect(1, 2);
  assert.deepEqual(asked, [['/api/connect', { multiaddr: '/ip4/127.0.0.1/tcp/1/p2p/two' }]]);
  answer = { error: 'dial failed' };
  await assert.rejects(devnet.connect(1, 2, 0.01), /node 1 to node 2: HTTP 200 .*dial failed/);
  await assert.rejects(devnet.connect(1, 3), /node 3 has no saved address/);
});

test('a request is repeated while the node marks its refusal as retryable, and only then', async (t) => {
  let replies = [];
  const server = createServer((req, res) => { req.resume(); req.on('end', () => {
    const [status, body] = replies.length > 1 ? replies.shift() : replies[0];
    res.statusCode = status; res.end(JSON.stringify(body));
  }); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const devnet = devnetFromEnv({ DEVNET_DIR: '/nonexistent', API_PORT_BASE: String(server.address().port) });
  const busy = [503, { error: 'busy', retryable: true }], good = [200, { state: 'finalized' }];
  const settled = (answers, seconds = 30) => { replies = answers; return devnet.settled(1, 'GET', '/x', undefined, seconds, 1); };
  assert.equal((await settled([busy, busy, good])).status, 200);
  assert.equal((await settled([[503, { error: 'off' }], good])).status, 503);
  assert.equal((await settled([[500, { error: 'broken', retryable: false }], good])).status, 500);
  await assert.rejects(settled([busy], 0.05), /not within 0\.05s, last seen: node 1 GET \/x: HTTP 503 .*busy/);
});

test('a clean-up goes through all of its steps and then says what failed', async () => {
  const done = [];
  const step = (name, error) => async () => { done.push(name); if (error) throw new Error(error); };
  await everyStep([step('a'), step('b')]);
  await assert.rejects(everyStep([step('c', 'node 5 is off'), step('d'), step('e', 'node 6 is off')]), /^Error: node 5 is off; node 6 is off$/);
  assert.deepEqual(done, ['a', 'b', 'c', 'd', 'e']);
});
