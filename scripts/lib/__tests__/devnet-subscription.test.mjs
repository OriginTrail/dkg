import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  [200, { subscribed: 'cg', catchup: { jobId: 'job-a' } }, 'subscribed:job-a'],
  [200, { subscribed: 'cg', catchup: { jobId: 'a b' } }],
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
    const server = createServer(async (request, response) => {
      if (!status) return request.socket.destroy();
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/api/context-graph/subscribe');
      assert.equal(request.headers.authorization, 'Bearer test');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      assert.deepEqual(JSON.parse(raw), { contextGraphId: 'cg' });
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

for (const [initial, expected, status, data, shared, calls, failure, graph = 'cg', job = 'job-a'] of [
  ['denied', 'denied', '', 0, 0, 'probe'],
  ['denied', 'subscribed', '', 0, 0, 'probe', /Expected subscribed .* observed denied/],
  ['retry', 'subscribed', '', 0, 0, 'probe sleep probe'],
  ['subscribed', 'denied', 'denied', 0, 0, 'probe catchup'],
  ['subscribed', 'denied', 'denied', 0, 0, 'probe catchup', /did not match the requested graph and job/, 'other', 'job-a'],
  ['subscribed', 'denied', 'denied', 0, 0, 'probe catchup', /did not match the requested graph and job/, 'cg', 'job-b'],
  ['subscribed', 'denied', 'denied', 1, 0, 'probe catchup', /denied .*dataSynced=1/],
  ['subscribed', 'denied', 'done', 0, 0, 'probe catchup', /Catch-up done/],
  ['subscribed', 'denied', 'deferred', 0, 0, 'probe catchup sleep probe'],
  ['subscribed', 'denied', 'deferred', 1, 0, 'probe catchup', /deferred .*dataSynced=1/],
  ['subscribed', 'subscribed', '', 0, 0, 'probe'],
  ['subscribed', 'denied', 'denied', 0, 1, 'probe catchup', /sharedMemorySynced=1/],
  ['subscribed', 'denied', 'deferred', 0, 1, 'probe catchup', /sharedMemorySynced=1/],
  ['subscribed', 'denied', 'unreachable', 0, 0, 'probe catchup sleep probe'],
  ['subscribed', 'denied', 'unreachable', 1, 0, 'probe catchup', /dataSynced=1/],
  ['subscribed', 'denied', 'unreachable', 0, undefined, 'probe catchup', /sharedMemorySynced=None/],
  ['missing', 'denied', '', 0, 0, 'probe', /Expected denial or catch-up job/],
  ['always', 'denied', '', 0, 0, 'probe sleep '.repeat(29) + 'probe', /exhausted .*authority unavailable/],
  ['error', 'denied', '', 0, 0, 'probe', /invalid response/],
]) {
  test(`waiting for ${expected} after ${initial} ${status} for ${graph}/${job} with ${data} regular and ${shared} shared rows`, () => {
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
          missing) echo subscribed ;;
          subscribed) echo subscribed:job-a ;;
          *) echo "$probe" ;;
        esac
      }
      curl() {
        [[ " $* " == *" --data-urlencode contextGraphId=cg "* ]] || return 3
        [[ " $* " == *" --data-urlencode jobId=job-a "* ]] || return 4
        [[ " $* " =~ " --max-time "[1-9][0-9]*" " ]] || return 5
        echo catchup >&2
        echo "$BODY"
      }
      sleep() { echo sleep >&2; if [ "$probe" != always ]; then probe="$WANTED"; fi; }
      WANTED="$3"
      if [ "$3" = subscribed ]; then devnet_expect_subscription node cg
      else devnet_expect_refusal node cg 15 1; fi
    `, 'test', helper, initial, expected], { encoding: 'utf8',
      env: { PATH: process.env.PATH, BODY: JSON.stringify({ status, contextGraphId: graph, jobId: job,
        result: { dataSynced: data, sharedMemorySynced: shared } }) } });
    assert.equal(result.status === 0, !failure, result.stderr);
    if (failure) assert.match(result.stderr, failure);
    assert.equal(result.stderr.split('\n').filter(x => /^(probe|catchup|sleep)$/.test(x)).join(' '), calls);
  });
}

test('an expired deadline never starts a catch-up request', () => {
  const result = spawnSync('bash', ['-c', `
    source "$1"
    TOKEN=test
    curl() { echo unexpected >&2; return 1; }
    devnet_check_catchup_denied node cg job-a 0 1
  `, 'test', helper], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Timed out/);
  assert.doesNotMatch(result.stderr, /unexpected/);
});

test('a matching unreachable result is distinct from denial and from partial transfer', () => {
  const classify = dataSynced => spawnSync('bash', ['-c', 'source "$1"; devnet_catchup_verdict cg job-a', 'test', helper], {
    encoding: 'utf8', input: JSON.stringify({ status: 'unreachable', contextGraphId: 'cg', jobId: 'job-a',
      result: { dataSynced, sharedMemorySynced: 0 } }),
  });
  assert.equal(classify(0).stdout.trim(), 'unreachable');
  assert.match(classify(1).stderr, /dataSynced=1/);
});

test('the approved-member invite step polls the new job after a deferred first catch-up', () => {
  const invite = readFileSync(new URL('../../devnet-test-invite-flow.sh', import.meta.url), 'utf8');
  const section = invite.slice(invite.indexOf('catchup_job=$(devnet_expect_subscription'), invite.indexOf('\nwidget_member_count='));
  assert.ok(section.includes('next_job='));
  const result = spawnSync('bash', ['-c', `
    set -euo pipefail
    source "$1"
    N2=node CG_ID=cg TOKEN=test
    ok() { :; }
    note() { :; }
    fail() { echo "$*" >&2; exit 1; }
    sleep() { :; }
    ${invite.match(/jq_field\(\) \{[\s\S]*?\n\}/)[0]}
    devnet_capture() {
      if [ "\${catchup_retries:-0}" -gt 0 ]; then job=b; else job=a; fi
      printf '0\\n200\\n{"subscribed":"cg","catchup":{"jobId":"%s"}}' "$job"
    }
    api() {
      echo "$3" >&2
      case "$3" in
        *jobId=a) echo '{"contextGraphId":"cg","jobId":"a","status":"deferred"}' ;;
        *jobId=b) echo '{"contextGraphId":"cg","jobId":"b","status":"done","result":{"dataSynced":1,"sharedMemorySynced":1}}' ;;
        *) return 1 ;;
      esac
    }
    ${section}
  `, 'test', helper], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stderr.match(/jobId=[ab]/g), ['jobId=a', 'jobId=b']);
});
