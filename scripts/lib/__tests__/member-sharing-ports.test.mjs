import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDevnet } from '../member-sharing/devnet.mjs';
import { TemporaryEdges } from '../member-sharing/temporary-edges.mjs';
import { OneGraphEdges } from '../one-graph/edges.mjs';

const MARK = '.issue-3251-member-sharing';
const RELAY1 = '/ip4/127.0.0.1/tcp/10001/p2p/relay1';
const RELAY2 = '/ip4/127.0.0.1/tcp/10002/p2p/relay2';

/** A server on `port` until the test ends; null when the port is already held. */
async function hold(t, port, handler) {
  const server = createServer(handler);
  const listening = await new Promise((resolve, reject) => {
    server.once('error', error => (error.code === 'EADDRINUSE' ? resolve(false) : reject(error)));
    server.listen(port, '127.0.0.1', () => resolve(true));
  });
  if (!listening) return null;
  const close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  t.after(() => (server.listening ? close() : undefined));
  return { port: server.address().port, close };
}

/**
 * A free port from 15,000 to 29,999, held by this test. The ports of a devnet around it go from 3,009 below it to 100
 * above it, so up to 30,099. All of them have to stay below the ones that systems give to servers without a port of
 * their own and to outgoing connections (from 32,768 on Linux, 49,152 on macOS): another process can take one of those.
 */
async function heldPort(t) {
  for (;;) {
    const held = await hold(t, randomInt(15_000, 30_000));
    if (held) return held;
  }
}

/**
 * A devnet whose node 10 usually gets a port this test holds, run by the real
 * openDevnet over a stand-in devnet.sh: addnode marks the folder, records the
 * API port it was given and writes it into config.json.
 */
async function devnetWithHeldPort(t) {
  const usual = await heldPort(t);
  const apiPortBase = usual.port - 9;
  const root = mkdtempSync(join(tmpdir(), 'dkg-ports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.devnet');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(dir);
  writeFileSync(join(root, 'scripts', 'devnet.sh'), [
    'set -e',
    '[ "$1" = addnode ] || exit 0',
    'mkdir "$DEVNET_DIR/node$2"',
    'echo "$DEVNET_ADDNODE_MARK_TEXT" > "$DEVNET_DIR/node$2/$DEVNET_ADDNODE_MARK_NAME"',
    'echo "$2 ${DEVNET_ADDNODE_API_PORT:-usual}" >> "$DEVNET_DIR/added"',
    `printf '{"apiPort":%s}' "\${DEVNET_ADDNODE_API_PORT:-$((${apiPortBase} + $2 - 1))}" > "$DEVNET_DIR/node$2/config.json"`,
  ].join('\n'));
  const open = () => openDevnet({ repoRoot: root, dir, apiPortBase, libp2pPortBase: apiPortBase - 3000, adminToken: 'token' });
  const notes = [];
  const log = { say() {}, note: text => notes.push(text) };
  /** The API port the note about `number` names. */
  const spareOf = number => Number(notes.map(note => new RegExp(`^node${number} gets API port (\\d+):`).exec(note)?.[1]).find(Boolean));
  return { dir, usual, apiPortBase, open, log, notes, spareOf };
}

/** Node 9's usual port, and the ports that could replace a usual one, counted from the base of the API ports. */
const PORT_OF_NODE9 = [8];
const SPARE_PORTS = Array.from({ length: 10 }, (_, i) => 100 + i);

/**
 * The same devnet, with more of its ports held by this test. Another test may
 * hold one of them now and free it a moment later, so only a devnet for which
 * this test got all of them counts.
 */
async function devnetHoldingToo(t, offsets) {
  for (;;) {
    const devnet = await devnetWithHeldPort(t);
    const held = [];
    for (const offset of offsets) held.push(await hold(t, devnet.apiPortBase + offset));
    if (held.every(Boolean)) return devnet;
  }
}

test('a temporary node whose API port alone is in use gets another one, from addnode on until its folder is removed', async t => {
  const { dir, usual, apiPortBase, open, log, notes, spareOf } = await devnetWithHeldPort(t);
  const devnet = open();
  const edges = new TemporaryEdges(devnet, { stamp: 'S', log });
  const picked = edges.allocate({ relay1: 'r1', relay2: 'r2' });
  assert.deepEqual(picked, { taken: [] });
  assert.equal(edges.feeder.number, 10);
  const spare = spareOf(10);
  assert.ok(spare >= apiPortBase + 100 && spare < apiPortBase + 110, notes.join('; '));
  assert.ok(notes.includes(`node10 gets API port ${spare}: ${usual.port} is in use`), notes.join('; '));
  assert.equal(devnet.nodePorts(10)[0], spare);

  // The node answers on the port addnode was given.
  const daemon = await hold(t, spare, (request, response) => response.end(JSON.stringify({ peerId: 'peer-10', agentAddress: '0x10' })));
  await edges.start(edges.feeder);
  assert.equal(edges.feeder.peerId, 'peer-10');
  assert.match(readFileSync(join(dir, 'added'), 'utf8'), new RegExp(`^10 ${spare}$`, 'm'));

  // Stopped, it is removed: what still listens on its usual port is not the node.
  await daemon.close();
  assert.equal(edges.removeStoppedOwnNode(10), null);
  assert.equal(existsSync(join(dir, 'node10')), false);
});

test('a later run finds the port of a node a killed run left in the node\'s config.json', async t => {
  const { dir, apiPortBase, open, log, notes } = await devnetWithHeldPort(t);
  mkdirSync(join(dir, 'node10'));
  writeFileSync(join(dir, 'node10', MARK), 'EARLIER feeder started\n');
  writeFileSync(join(dir, 'node10', 'config.json'), JSON.stringify({ apiPort: apiPortBase + 105 }));
  const devnet = open();
  assert.equal(devnet.nodePorts(10)[0], apiPortBase + 105);
  new TemporaryEdges(devnet, { stamp: 'NEXT', log }).reclaimLeftovers();
  assert.deepEqual(notes, ['removed node10, left by an earlier run of this suite']);
  assert.equal(existsSync(join(dir, 'node10')), false);
});

test('two temporary nodes get different ports, and a node with its usual port free inherits none from the caller', async t => {
  const { dir, open, log, spareOf } = await devnetHoldingToo(t, PORT_OF_NODE9);
  const devnet = open();
  const edges = new TemporaryEdges(devnet, { stamp: 'S', log });
  edges.allocate({ explicit: '10,9,8', relay1: 'r1', relay2: 'r2' });
  assert.ok(spareOf(10) && spareOf(9) && spareOf(10) !== spareOf(9), `${spareOf(10)} ${spareOf(9)}`);

  process.env.DEVNET_ADDNODE_API_PORT = '1999';
  t.after(() => { delete process.env.DEVNET_ADDNODE_API_PORT; });
  for (const number of [6, 9]) {
    const added = await devnet.devnetSh(['addnode', String(number), 'edge'], { DEVNET_ADDNODE_MARK_NAME: MARK });
    assert.equal(added.status, 0, added.output);
  }
  assert.equal(readFileSync(join(dir, 'added'), 'utf8'), `6 usual\n9 ${spareOf(9)}\n`);
});

test('a number stays taken when its libp2p port is in use, or when no other API port is free', async t => {
  const { usual, apiPortBase, open, log, notes } = await devnetHoldingToo(t, SPARE_PORTS);
  const libp2p = await heldPort(t);
  const root = mkdtempSync(join(tmpdir(), 'dkg-ports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const libp2pTaken = openDevnet({ repoRoot: root, dir: root, apiPortBase, libp2pPortBase: libp2p.port - 9, adminToken: 'token' });
  const blocked = new TemporaryEdges(libp2pTaken, { stamp: 'S', log });
  assert.equal(blocked.slotTaken(10), `port ${libp2p.port} is in use`);
  assert.deepEqual(notes, []);

  const full = new TemporaryEdges(open(), { stamp: 'S', log });
  assert.equal(full.slotTaken(10), `port ${usual.port} is in use, and no other API port is free`);
  assert.deepEqual(notes, []);
});

test('the one-graph suite\'s Edges get another API port the same way', async t => {
  const { open, log, spareOf } = await devnetWithHeldPort(t);
  const devnet = open();
  const edges = new OneGraphEdges(devnet, { stamp: 'S', log });
  assert.deepEqual(edges.allocate({ relays: [RELAY1, RELAY2] }), { taken: [] });
  assert.equal(edges.late.number, 10);
  assert.equal(devnet.nodePorts(10)[0], spareOf(10));
});
