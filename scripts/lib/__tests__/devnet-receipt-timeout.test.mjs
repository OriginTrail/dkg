import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const read = path => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const script = read('scripts/devnet-test-issue-1562-receipt-timeout.sh');
const recovery = read('packages/chain/src/stuck-transaction-recovery.ts');
const renewals = Number(recovery.match(/MAX_STUCK_TRANSACTION_DEADLINE_RENEWALS = (\d+);/)?.[1]);
const deadlineMs = Number(script.match(/receiptTimeoutMs: (\d+)/)?.[1]);
// The script's own verdict: everything from its first check on the answer.
const checks = script.slice(script.indexOf('[[ "$(code_of "$response")" == 504 ]]'));

function verdict({ elapsedMs, note = `deadline renewed ${renewals}x`, code = 504 }) {
  const body = `tx 0x1 timed out waiting for a receipt after ${deadlineMs}ms (nonce 1; ${note})`;
  return spawnSync('bash', ['-c', `
    set -euo pipefail
    fail() { echo "FAIL: $*" >&2; exit 1; }
    code_of() { echo ${code}; }
    response=; body="$1"; elapsed_ms=$2
    ${checks}
  `, 'bash', body, String(elapsedMs)], { encoding: 'utf8' }).status;
}

test('the receipt script allows for every wait the node makes, and no more', () => {
  assert.ok(renewals > 0 && deadlineMs > 0);
  const whole = (renewals + 1) * deadlineMs;
  assert.equal(verdict({ elapsedMs: whole + 3_200 }), 0);
  // Giving up after one deadline, or waiting far past the last one, both fail.
  assert.equal(verdict({ elapsedMs: deadlineMs + 500, note: 'also sent as 0x2' }), 1);
  assert.equal(verdict({ elapsedMs: whole - deadlineMs }), 1);
  assert.equal(verdict({ elapsedMs: whole + 2 * deadlineMs }), 1);
  assert.equal(verdict({ elapsedMs: whole + 3_200, code: 500 }), 1);
});

/**
 * The whole script against a stand-in network: `devnet.sh`, `devnet-lib.sh` and
 * `curl` only note what they are asked to do.
 */
function run({ port, existingNode = false, env = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'receipt-script-'));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  try {
    put('scripts/receipt.sh', script);
    put('scripts/devnet.sh', `#!/usr/bin/env bash
      echo "devnet $* HARDHAT_PORT=$HARDHAT_PORT" >> "${root}/asked"
      [ "$1" != addnode ] || { mkdir -p "${root}/.devnet/node$2"; echo '{}' > "${root}/.devnet/node$2/config.json"; }`);
    put('scripts/devnet-lib.sh', 'api() { echo 200; }; code_of() { echo "$1"; }; body_of() { :; }');
    put('bin/curl', `#!/usr/bin/env bash\necho "curl \${@: -1}" >> "${root}/asked"`);
    for (const path of ['scripts/devnet.sh', 'bin/curl']) chmodSync(join(root, path), 0o755);
    if (port) put('.devnet/node1/config.json', JSON.stringify({ chain: { rpcUrl: `http://127.0.0.1:${port}` } }));
    if (existingNode) put('.devnet/node7/wallets.json', '{}');
    const inherited = { ...process.env };
    for (const name of ['DEVNET_DIR', 'DEVNET_RPC', 'HARDHAT_PORT', 'RECEIPT_TIMEOUT_TEST_NODE']) delete inherited[name];
    const done = spawnSync('bash', [join(root, 'scripts/receipt.sh')], {
      encoding: 'utf8', env: { ...inherited, PATH: `${join(root, 'bin')}:${process.env.PATH}`, ...env },
    });
    const asked = existsSync(join(root, 'asked')) ? readFileSync(join(root, 'asked'), 'utf8').trim().split('\n') : [];
    return { ...done, asked, nodeKept: existsSync(join(root, '.devnet/node7/wallets.json')) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('the receipt script leaves a node 7 it did not add alone', () => {
  const refused = run({ port: 8600, existingNode: true });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /node7 already exists/);
  assert.deepEqual(refused.asked, []);
  assert.ok(refused.nodeKept);
});

test('the receipt script works on the chain of its own network, or not at all', () => {
  const none = run({});
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no local chain address/);
  assert.deepEqual(none.asked, []);

  // The stand-in's publish answers 200, so the run ends at the first check and cleans up.
  const paused = run({ port: 8600 });
  assert.match(paused.stderr, /expected 504 RPC timeout/);
  assert.equal(paused.asked[0], 'devnet addnode 7 edge HARDHAT_PORT=8600');
  const chain = paused.asked.filter(line => line.startsWith('curl '));
  assert.equal(chain.length, 5);
  assert.deepEqual([...new Set(chain)], ['curl http://127.0.0.1:8600']);

  const named = run({ port: 8600, env: { DEVNET_RPC: 'http://127.0.0.1:8601' } });
  assert.deepEqual([...new Set(named.asked.filter(line => line.startsWith('curl ')))], ['curl http://127.0.0.1:8601']);
});
