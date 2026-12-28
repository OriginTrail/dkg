import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const DEVNET = fileURLToPath(new URL('../../devnet.sh', import.meta.url));
// macOS ships bash 3.2 here, where `set -u` refuses the expansion of an empty array.
const BASH = existsSync('/bin/bash') ? '/bin/bash' : 'bash';

/** `start_node 2` with the daemon and its API stubbed out, on a devnet with or without node 1's token. */
function startNode(t, { token }) {
  const dir = mkdtempSync(join(tmpdir(), 'dkg-start-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'node1'));
  mkdirSync(join(dir, 'node2'));
  writeFileSync(join(dir, 'node2/config.json'), JSON.stringify({ nodeRole: 'edge' }));
  writeFileSync(join(dir, 'cli.cjs'), '');
  if (token) writeFileSync(join(dir, 'node1/auth.token'), `${token}\n`);
  const result = spawnSync(BASH, ['-c', `
    source "$1"
    node_cli_entry() { echo "$DEVNET_DIR/cli.cjs"; }
    seed_node_oxigraph_cache() { :; }
    keep_node_oxigraph_cache() { :; }
    record_node_cli_entry() { :; }
    refresh_node_pidfile() { echo 4242; }
    curl() { printf '%s\\n' "$*" >> "$DEVNET_DIR/requests"; echo '{"peerId":"12D3KooWStub"}'; }
    start_node 2
  `, 'bash', DEVNET], {
    encoding: 'utf8',
    env: { ...process.env, DEVNET_SOURCE_ONLY: '1', DEVNET_DIR: dir },
  });
  const read = file => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : '');
  return { status: result.status, output: result.stdout + result.stderr, requests: read('requests'), multiaddr: read('node2/multiaddr') };
}

test('start_node starts a node on a devnet that has no auth token yet', t => {
  const { status, output, requests, multiaddr } = startNode(t, { token: null });
  assert.equal(status, 0, output);
  assert.match(multiaddr, /\/p2p\/12D3KooWStub$/m);
  assert.doesNotMatch(requests, /Authorization/);
});

test('start_node sends node 1\'s token with its status requests', t => {
  const { status, output, requests } = startNode(t, { token: 'stub-token' });
  assert.equal(status, 0, output);
  const lines = requests.trim().split('\n');
  assert.equal(lines.length, 2, requests);
  for (const line of lines) assert.match(line, /-H Authorization: Bearer stub-token /);
});
