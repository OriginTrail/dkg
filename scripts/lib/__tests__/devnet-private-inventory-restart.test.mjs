import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const source = readFileSync(new URL('../../devnet-test-private-inventory-growth.sh', import.meta.url), 'utf8');
const restartFunction = source.match(/^restart_node\(\) \{\n[\s\S]*?^\}/m)?.[0];
assert.ok(restartFunction, 'execute the suite restart function itself');

const OLD = '2026-12-07T10:00:00.000Z';
const NEW = '2026-12-07T10:05:00.000Z';

/**
 * Runs the suite's restart_node against a fake devnet.sh. `restart` is what the
 * fake does: `fails` exits 1, `keeps` exits 0 and leaves the old daemon
 * answering, `starts` brings up a new daemon, and `starts-unready` one that
 * never becomes ready.
 */
function restart(t, { restart, threshold = '' }) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-private-inventory-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'started'), OLD);
  writeFileSync(join(root, 'ready'), '');
  writeFileSync(join(root, 'scripts/devnet.sh'), `#!/usr/bin/env bash
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
printf '%s|%s\\n' "$*" "\${DKG_RFC64_PAGED_INVENTORY_FROM_BYTES-unset}" >> "$root/calls"
case '${restart}' in
  fails) exit 1 ;;
  keeps) exit 0 ;;
  starts) printf '${NEW}' > "$root/started" ;;
  starts-unready) printf '${NEW}' > "$root/started"; rm -f "$root/ready" ;;
esac
`, { mode: 0o755 });
  const result = spawnSync('bash', ['-c', `
    set -euo pipefail
    REPO_ROOT="$1"; TARGET=2; THRESHOLD_ENV=DKG_RFC64_PAGED_INVENTORY_FROM_BYTES
    export DKG_RFC64_PAGED_INVENTORY_FROM_BYTES=999
    sleep() { :; }
    started_at() { echo read >> "$REPO_ROOT/reads"; cat "$REPO_ROOT/started"; }
    node_up() { [ "$1" = 2 ] && [ -f "$REPO_ROOT/ready" ]; }
    ${restartFunction}
    if restart_node "$2"; then echo restarted; else echo 'not restarted'; fi
  `, 'bash', root, threshold], { encoding: 'utf8' });
  const read = name => readFileSync(join(root, name), 'utf8');
  return { ...result, calls: read('calls'), reads: read('reads').split('\n').filter(Boolean).length };
}

test('a failed restart fails at once, even while the old daemon still answers', t => {
  const r = restart(t, { restart: 'fails', threshold: '4096' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'not restarted\n');
  assert.equal(r.calls, 'restart-node 2|4096\n');
  assert.equal(r.reads, 1);
});

test('the daemon that answered before the restart never counts as the restarted one', t => {
  const r = restart(t, { restart: 'keeps' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'not restarted\n');
  // The start time before the restart, then every poll of the wait.
  assert.equal(r.reads, 91);
});

test('a new daemon passes once it is ready, with the threshold set or unset as asked', t => {
  for (const [threshold, seen] of [['4096', '4096'], ['', 'unset']]) {
    const r = restart(t, { restart: 'starts', threshold });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'restarted\n');
    assert.equal(r.calls, `restart-node 2|${seen}\n`);
    assert.equal(r.reads, 2);
  }
  const unready = restart(t, { restart: 'starts-unready' });
  assert.equal(unready.stdout, 'not restarted\n');
});
