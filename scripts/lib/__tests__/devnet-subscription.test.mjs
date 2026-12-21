import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../../devnet-subscription-helpers.sh', import.meta.url));
const denied = { code: 'CONTEXT_GRAPH_READ_DENIED' };
const pending = { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' };

for (const [status, body, expected] of [
  [403, { ...denied, error: 'changed copy' }, 'denied'],
  [503, pending, 'retry'],
  [200, { subscribed: 'cg' }, 'subscribed'],
  [403, { error: 'not authorized' }],
  [503, denied],
  [403, pending],
  [403, { ...denied, subscribed: 'cg' }],
  [200, { subscribed: 'other' }],
  [200, { subscribed: 'cg', error: 'not authorized' }],
  [503, 'bad JSON'],
  [503, []],
  [0, denied],
]) {
  test(`subscription HTTP ${status} ${JSON.stringify(body)}`, () => {
    const result = spawnSync('bash', ['-c', `
      set -uo pipefail
      source "$1"
      TOKEN=test
      curl() {
        [ "$STATUS" != 0 ] || return 28
        printf '%s\\n%s' "$BODY" "$STATUS"
      }
      devnet_subscription_outcome http://localhost cg
    `, 'test', helper], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, STATUS: String(status), BODY: typeof body === 'string' ? body : JSON.stringify(body) },
    });
    assert.equal(result.status === 0, !!expected, result.stderr);
    assert.equal(result.stdout.trim(), expected ?? '');
  });
}
