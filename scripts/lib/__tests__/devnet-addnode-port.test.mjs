import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const DEVNET = fileURLToPath(new URL('../../devnet.sh', import.meta.url));

/**
 * A devnet folder for devnet.sh's own addnode, config and start steps, with
 * what they reach outside stubbed: the chain (a stand-in for ethers, no token
 * to mint), the daemon (a CLI that does nothing), the process lookup, and curl
 * and lsof, which record what they were asked. Nothing is listened on or
 * connected to.
 */
function devnet(t) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-addnode-port-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.devnet');
  const ethers = join(root, 'packages/evm-module/node_modules/ethers');
  mkdirSync(ethers, { recursive: true });
  mkdirSync(join(dir, 'node1'), { recursive: true });
  // The token every node of a devnet shares, from node 1.
  writeFileSync(join(dir, 'node1', 'auth.token'), 'devnet-token\n');
  writeFileSync(join(ethers, 'index.js'), 'exports.ethers = { Wallet: class { address = "0x1"; } };\n');
  writeFileSync(join(root, 'cli.js'), '');

  /** Runs `command` in a fresh shell that sourced devnet.sh, as each devnet.sh call is one. */
  function run(command, env = {}) {
    const result = spawnSync('bash', ['-c', `
      source "$1"
      REPO_ROOT="$2"
      refresh_hardhat_pidfile() { echo 1; }
      fund_wallet() { :; }
      node_cli_entry() { echo "$REPO_ROOT/cli.js"; }
      refresh_node_pidfile() { echo "$$"; }
      stop_devnet_node_processes() { :; }
      curl() { printf '%s\\n' "$*" >> "$DEVNET_DIR/curl-calls"; printf '{"peerId":"peer7"}'; }
      lsof() { printf '%s\\n' "$*" >> "$DEVNET_DIR/lsof-calls"; }
      ${command}
    `, 'bash', DEVNET, root], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DEVNET_SOURCE_ONLY: '1',
        DEVNET_DIR: dir,
        API_PORT_BASE: '9201',
        DEVNET_VERSION_LAYOUT: '',
        DEVNET_NODE_ROLE_OVERRIDE: '',
        DEVNET_ADDNODE_CONFIG_OVERRIDES: '',
        DEVNET_ADDNODE_MARK_NAME: '',
        DEVNET_ADDNODE_API_PORT: '',
        ...env,
      },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  }
  const read = file => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : '');
  /** The API ports curl was asked for since the last call of this. */
  function askedPorts() {
    const ports = [...read('curl-calls').matchAll(/127\.0\.0\.1:(\d+)\/api\//g)].map(match => Number(match[1]));
    rmSync(join(dir, 'curl-calls'), { force: true });
    return [...new Set(ports)];
  }
  const configPort = () => JSON.parse(read('node7/config.json')).apiPort;
  return { dir, run, read, askedPorts, configPort };
}

const ADD = 'cmd_addnode addnode 7 edge';

test('an API port given to addnode is the node\'s for every later command, without the variable', t => {
  const { dir, run, read, askedPorts, configPort } = devnet(t);
  const added = run(ADD, { DEVNET_ADDNODE_API_PORT: '9310' });
  assert.equal(added.status, 0, added.output);
  assert.equal(configPort(), 9310);
  assert.deepEqual(askedPorts(), [9310], added.output);

  const restarted = run('cmd_restart_node restart-node 7');
  assert.equal(restarted.status, 0, restarted.output);
  assert.deepEqual(askedPorts(), [9310], restarted.output);

  writeFileSync(join(dir, 'node7', 'devnet.pid'), `${process.pid}\n`);
  const status = run('cmd_status');
  assert.match(status.output, /Node 7:\s+RUNNING \(PID \d+, API :9310,/);
  assert.deepEqual(askedPorts(), [9201, 9310], status.output);

  // What `stop` sweeps: the node's own port, not the usual one, which another program holds.
  const swept = run('NUM_NODES=7; DEVNET_STOP_PORT_SWEEP_BROAD=1 sweep_ports_for_devnet');
  assert.equal(swept.status, 0, swept.output);
  const sweptPorts = [...read('lsof-calls').matchAll(/TCP:(\d+)/g)].map(match => Number(match[1]));
  assert.ok(sweptPorts.includes(9310) && !sweptPorts.includes(9207), sweptPorts.join(', '));
  assert.ok(sweptPorts.includes(9201), 'a node without a folder has its usual port');
});

test('without an API port addnode gives the node the usual one', t => {
  const { run, askedPorts, configPort } = devnet(t);
  const added = run(ADD);
  assert.equal(added.status, 0, added.output);
  assert.equal(configPort(), 9207);
  assert.deepEqual(askedPorts(), [9207], added.output);
});

test('the lowest and the highest API port addnode takes', t => {
  for (const port of ['1024', '65535']) {
    const { run, configPort } = devnet(t);
    const added = run(ADD, { DEVNET_ADDNODE_API_PORT: port });
    assert.equal(added.status, 0, added.output);
    assert.equal(configPort(), Number(port));
  }
});

test('an API port that is not a whole number from 1024 to 65535 stops addnode before it creates the node', t => {
  for (const port of ['1023', '65536', '80', 'abc', '9310x', '09310', '-9310', '9310.5', ' 9310']) {
    const { dir, run } = devnet(t);
    const { status, output } = run(ADD, { DEVNET_ADDNODE_API_PORT: port });
    assert.equal(status, 1, `'${port}': ${output}`);
    assert.match(output, /DEVNET_ADDNODE_API_PORT must be a whole number from 1024 to 65535; node7 was not started/, port);
    assert.equal(existsSync(join(dir, 'node7')), false, port);
  }
});
