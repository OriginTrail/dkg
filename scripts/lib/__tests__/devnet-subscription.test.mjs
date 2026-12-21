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

for (const exit of [0, 28]) {
  test(`valid 403 body with curl exit ${exit}`, () => {
    const result = spawnSync('bash', ['-c', `
      source "$1"
      TOKEN=test
      curl() {
        while [ "$1" != -o ]; do shift; done
        printf '%s' "$BODY" > "$2"
        printf '403'
        return "$EXIT"
      }
      devnet_subscription_outcome node cg
    `, 'test', helper], { encoding: 'utf8', env: { PATH: process.env.PATH, EXIT: String(exit), BODY: JSON.stringify(denied) } });
    assert.equal(result.status === 0, exit === 0);
    assert.equal(result.stdout.trim(), exit ? '' : 'denied');
    if (exit) assert.match(result.stderr, /transport failed/);
  });
}

for (const [initial, expected, status, data, calls, failure] of [
  ['denied', 'denied', '', 0, 'probe'],
  ['denied', 'subscribed', '', 0, 'probe', /Expected subscribed .* observed denied/],
  ['retry', 'subscribed', '', 0, 'probe sleep probe'],
  ['subscribed', 'denied', 'denied', 0, 'probe catchup'],
  ['subscribed', 'denied', 'denied', 1, 'probe catchup', /denied .*dataSynced=1/],
  ['subscribed', 'denied', 'done', 0, 'probe catchup', /Catch-up done/],
  ['subscribed', 'denied', 'deferred', 0, 'probe catchup sleep probe'],
  ['subscribed', 'denied', 'deferred', 1, 'probe catchup', /deferred .*dataSynced=1/],
  ['always', 'denied', '', 0, 'probe sleep '.repeat(29) + 'probe', /exhausted .*authority unavailable/],
  ['error', 'denied', '', 0, 'probe', /invalid response/],
]) {
  test(`waiting for ${expected} after ${initial} ${status} with ${data} rows`, () => {
    const result = spawnSync('bash', ['-c', `
      set -euo pipefail
      source "$1"
      TOKEN=test
      probe="$2"
      devnet_subscription_outcome() {
        echo probe >&2
        case "$probe" in
          error) echo "invalid response" >&2; return 1 ;;
          always) echo retry ;;
          *) echo "$probe" ;;
        esac
      }
      curl() { echo catchup >&2; echo "$BODY"; }
      sleep() { echo sleep >&2; if [ "$probe" != always ]; then probe="$WANTED"; fi; }
      WANTED="$3"
      devnet_wait_subscription node cg "$3"
    `, 'test', helper, initial, expected], { encoding: 'utf8',
      env: { PATH: process.env.PATH, BODY: JSON.stringify({ status, result: { dataSynced: data, sharedMemorySynced: 0 } }) } });
    assert.equal(result.status === 0, !failure, result.stderr);
    if (failure) assert.match(result.stderr, failure);
    assert.equal(result.stderr.split('\n').filter(x => /^(probe|catchup|sleep)$/.test(x)).join(' '), calls);
  });
}
