import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deploymentKey } from '../devnet-hardhat-artifacts.mjs';

const devnet = fileURLToPath(new URL('../../devnet.sh', import.meta.url));

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dkg-devnet-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('fingerprint tracks devnet bytecode and configuration, ignoring debug records', (t) => {
  const root = directory(t);
  const config = 'hardhat.devnet.config.ts';
  const key = () => deploymentKey(root, config);
  writeFileSync(join(root, config), 'devnet');
  writeFileSync(join(root, 'hardhat.node.config.ts'), 'node');
  const artifacts = join(root, 'artifacts-devnet/contracts/F.sol');
  mkdirSync(artifacts, { recursive: true });
  assert.throws(key, /No deployable/);
  const file = join(artifacts, 'F.json');
  writeFileSync(file, '{}');
  assert.throws(key, /Incomplete/);
  const write = (code) => writeFileSync(file, JSON.stringify({ bytecode: '0x01', deployedBytecode: code }));
  write('0x10');
  const original = key();
  writeFileSync(join(artifacts, 'F.dbg.json'), 'changed');
  write('0x10');
  assert.equal(key(), original);
  write('0x11');
  assert.notEqual(key(), original);
  write('0x10');
  writeFileSync(join(root, config), 'new hardfork');
  assert.notEqual(key(), original);
});

function shell(t, script) {
  const dir = directory(t);
  mkdirSync(join(dir, 'hardhat'));
  const result = spawnSync('bash', ['-c', `
    source "$1"
    echo 12345 > "$DEVNET_DIR/hardhat.pid"
    echo original > "$DEVNET_DIR/hardhat/deployed"
    find_hardhat_pid_by_port() { echo 12345; }
    elapsed=0
    sleep() { elapsed=$((elapsed + 1)); }
    signalled=0
    kill() {
      [ "$2" = 12345 ] || exit 91
      if [ "$1" = -TERM ]; then signalled=1; return 0; fi
      [ "$elapsed" -lt 60 ]
    }
    hardhat_port_free() { [ "$elapsed" -ge 72 ]; }
    ${script}
    test "$(cat "$DEVNET_DIR/hardhat/deployed")" = original
  `, 'test', devnet], { env: { ...process.env, DEVNET_SOURCE_ONLY: '1', DEVNET_DIR: dir }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test('waits for the original process AND listener, even beyond five seconds', t => shell(t, `
  stop_owned_hardhat 12345
  test "$elapsed" = 72
  test "$signalled" = 1
  test ! -e "$DEVNET_DIR/hardhat.pid"
`));

test('timeout retains ownership metadata even if only the listener remains', t => shell(t, `
  if stop_owned_hardhat 12345 65; then exit 92; fi
  test "$elapsed" = 65
  test "$(cat "$DEVNET_DIR/hardhat.pid")" = 12345
`));

test('never signals a pidfile pointing at the wrong process', t => shell(t, `
  if stop_owned_hardhat 12346; then exit 93; fi
  test "$signalled" = 0
  test -s "$DEVNET_DIR/hardhat.pid"
`));
