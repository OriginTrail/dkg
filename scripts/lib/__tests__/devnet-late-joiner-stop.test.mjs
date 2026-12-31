import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('../../devnet-test-rfc38-late-joiner.sh', import.meta.url), 'utf8');
const stopFunction = source.match(/^kill_node\(\) \{\n[\s\S]*?^\}/m)?.[0];
assert.ok(stopFunction, 'execute the scenario stop function itself');

function stop(t, { node = 6, stopStatus = 0, waitStatus = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-late-joiner-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  const home = join(root, 'custom devnet');
  mkdirSync(home);
  writeFileSync(join(root, 'scripts/devnet.sh'), `#!/usr/bin/env bash\nset -eu\nprintf '%s\\n' "$*" "$DEVNET_DIR" > "$DEVNET_DIR/stopped"\necho 'private startup detail'\nexit ${stopStatus}\n`, { mode: 0o755 });
  const result = spawnSync('bash', ['-c', `
    set -euo pipefail
    REPO_ROOT="$1"; DEVNET_DIR="$2"
    CURATOR_NEEDS_RESTART=0; MEMBER_NEEDS_RESTART=0
    fail() { echo "$*" >&2; exit 1; }
    node_pidfile() { echo "$DEVNET_DIR/absent-daemon.pid"; }
    wait_for_node_down() { echo 'verified outage'; return ${waitStatus}; }
    trap 'echo "restore=$CURATOR_NEEDS_RESTART/$MEMBER_NEEDS_RESTART"' EXIT
    ${stopFunction}
    kill_node "$3"
    echo 'begin offline write'
  `, 'bash', root, home, String(node)], { encoding: 'utf8' });
  return { ...result, home };
}

test('late-joiner stops the supervisor even when the worker pidfile is absent', t => {
  for (const node of [5, 6]) {
    const r = stop(t, { node });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(r.home, 'stopped'), 'utf8'), `stop-node ${node}\n${r.home}\n`);
    assert.match(r.stdout, /verified outage\nbegin offline write/);
    assert.match(r.stdout, node === 5 ? /restore=1\/0/ : /restore=0\/1/);
    assert.doesNotMatch(r.stdout + r.stderr, /private startup detail/);
  }
});

test('a failed supervisor stop prevents writes and retains cleanup ownership', t => {
  const r = stop(t, { stopStatus: 1 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /outage was not established/);
  assert.doesNotMatch(r.stdout, /verified outage|begin offline write/);
  assert.match(r.stdout, /restore=0\/1/);
});

test('an API that stays up prevents writes and retains cleanup ownership', t => {
  const r = stop(t, { waitStatus: 1 });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /begin offline write/);
  assert.match(r.stdout, /restore=0\/1/);
});

test('the clean-up starts every stopped node, also after one that does not come back', () => {
  const restore = source.match(/^restore_offline_nodes_on_exit\(\) \{\n[\s\S]*?^\}/m)?.[0];
  const restart = source.match(/^restart_node\(\) \{\n[\s\S]*?^\}/m)?.[0];
  assert.ok(restore && restart, 'execute the scenario clean-up itself');
  const run = absent => spawnSync('bash', ['-c', `
    set -euo pipefail
    REPO_ROOT=/nonexistent; DEVNET_DIR=/nonexistent; CURATOR_NODE=5; MEMBER_NODE=6; THIRD_MEMBER_NODE=3
    CURATOR_NEEDS_RESTART=1; MEMBER_NEEDS_RESTART=1; THIRD_NEEDS_RESTART=1
    log() { echo "$*"; }; warn() { echo "$*" >&2; }; fail() { echo "$*" >&2; exit 1; }
    wait_for_node_up() { [ "$1" != "${absent}" ] || fail "node $1 did not start"; }
    ${restart}
    ${restore}
    trap 'restore_offline_nodes_on_exit $?' EXIT
  `], { encoding: 'utf8' });
  const all = run('none');
  assert.equal(all.status, 0, all.stderr);
  const some = run('5');
  assert.equal(some.status, 1);
  assert.match(some.stderr, /node 5 did not start\ncurator did not recover/);
  assert.match(some.stdout, /node 6 restarted\n.*node 3 restarted/);
});
