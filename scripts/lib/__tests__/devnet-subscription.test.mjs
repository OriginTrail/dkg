import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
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
  [503, { subscribed: 'cg' }],
  [200, { subscribed: 'cg', error: 'not authorized' }],
  [503, 'bad JSON'],
  [503, []],
  [0, denied],
]) {
  test(`subscription HTTP ${status} ${JSON.stringify(body)}`, async t => {
    const server = createServer((request, response) => {
      if (!status) return request.socket.destroy();
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/api/context-graph/subscribe');
      assert.equal(request.headers.authorization, 'Bearer test');
      response.writeHead(status);
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const result = await promisify(execFile)('bash', ['-c', `
      set -uo pipefail
      source "$1"
      TOKEN=test
      devnet_subscription_outcome "$2" cg
    `, 'test', helper, `http://127.0.0.1:${server.address().port}`], {
      env: { PATH: process.env.PATH, NO_PROXY: '*' },
    }).catch(error => error);
    assert.equal(!!result.code, !expected, result.stderr);
    assert.equal(result.stdout.trim(), expected ?? '');
  });
}

for (const [response, expected, calls] of [
  ['denied', 'denied', 'probe'],
  ['denied', 'subscribed', 'probe'],
  ['retry', 'subscribed', 'probe sleep probe'],
  ['subscribed', 'denied', 'probe catchup'],
  ['error', 'denied', 'probe'],
]) {
  test(`waiting for ${expected} with initial ${response}`, () => {
    const result = spawnSync('bash', ['-c', `
      source "$1"
      check() { echo catchup >&2; }
      probe="$2"
      devnet_subscription_outcome() {
        echo probe >&2
        [ "$probe" != error ] || return 1
        echo "$probe"
      }
      sleep() { echo sleep >&2; probe=subscribed; }
      devnet_wait_subscription node cg "$3" check
    `, 'test', helper, response, expected], { encoding: 'utf8' });
    assert.equal(result.status === 0, response !== 'error' && !(response === 'denied' && expected === 'subscribed'));
    assert.equal(result.stderr.trim().split(/\s+/).join(' '), calls);
  });
}
