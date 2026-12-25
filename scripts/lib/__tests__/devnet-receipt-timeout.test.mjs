import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
