import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * Runs the real functions against a process table of its own: PID 12345 is the chain of this
 * DEVNET_DIR until the clock says otherwise. `gone` and `free` are the polls after which its
 * process and its port are gone.
 */
function shell(t, script) {
  const dir = realpathSync(directory(t));
  mkdirSync(join(dir, 'hardhat'));
  const result = spawnSync('bash', ['-c', `
    source "$1"
    echo 12345 > "$DEVNET_DIR/hardhat.pid"
    echo original > "$DEVNET_DIR/hardhat/deployed"
    evm="$(cd "$REPO_ROOT/packages/evm-module" && pwd -P)" log_file="$DEVNET_DIR/hardhat/node.log"
    command_line="node /m/hardhat/internal/cli/bootstrap.js node --port $HARDHAT_PORT --no-deploy --config $HARDHAT_CONFIG"
    elapsed=0 gone=60 free=72 signalled=0 zombie=0
    sleep() { elapsed=$((elapsed + 1)); }
    ps() {
      case " $* " in
        *" stat= "*) if [ "$zombie" = 1 ] && [ "$elapsed" -ge "$gone" ]; then echo Z; else echo S; fi ;;
        *" -ww "*) echo "$command_line" ;;
        *) echo "$command_line" | cut -c1-80 ;;
      esac
    }
    lsof() {
      case " $* " in
        *" cwd,1 "*) printf 'p12345\\nfcwd\\nn%s\\nf1\\nn%s\\n' "$evm" "$log_file" ;;
        *) [ "$elapsed" -lt "$free" ] && echo 12345 ;;
      esac
    }
    kill() {
      [ "$2" = 12345 ] || exit 91
      if [ "$1" = -TERM ]; then signalled=1; return 0; fi
      [ "$zombie" = 1 ] || [ "$elapsed" -lt "$gone" ]
    }
    hardhat_port_free() { [ "$elapsed" -ge "$free" ]; }
    ${script}
    test "$(cat "$DEVNET_DIR/hardhat/deployed")" = original
  `, 'test', devnet], { env: { ...process.env, DEVNET_SOURCE_ONLY: '1', DEVNET_DIR: dir }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

for (const [name, gone, free] of [['the port last', 60, 72], ['the process last', 72, 60]]) {
  test(`waits for the process and its port, ${name}, also beyond five seconds`, t => shell(t, `
    gone=${gone} free=${free}
    stop_owned_hardhat 12345
    test "$elapsed" = 72
    test "$signalled" = 1
    test ! -e "$DEVNET_DIR/hardhat.pid"
  `));
}

test('a process that ended but was not waited for does not hold up the stop', t => shell(t, `
  zombie=1
  stop_owned_hardhat 12345
  test "$elapsed" = 72
`));

test('timeout retains ownership metadata even if only the listener remains', t => shell(t, `
  if stop_owned_hardhat 12345 65; then exit 92; fi
  test "$elapsed" = 65
  test "$(cat "$DEVNET_DIR/hardhat.pid")" = 12345
`));

test('the chain of this devnet is found by its port and its pid file', t => shell(t, `
  test "$(find_hardhat_pid_by_port)" = 12345
  test "$(refresh_hardhat_pidfile)" = 12345
`));

for (const [name, change] of [
  ['another checkout', 'evm=/elsewhere/packages/evm-module'],
  ['another devnet directory', 'log_file=/elsewhere/hardhat/node.log'],
  ['another port', 'command_line="${command_line/--port */--port 1 --no-deploy --config $HARDHAT_CONFIG}"'],
]) {
  test(`never signals or adopts the chain of ${name}, even when the pid file names it`, t => shell(t, `
    ${change}
    if stop_owned_hardhat 12345; then exit 93; fi
    test "$signalled" = 0
    if find_hardhat_pid_by_port; then exit 94; fi
    if refresh_hardhat_pidfile; then exit 95; fi
    test ! -e "$DEVNET_DIR/hardhat.pid"
  `));
}
