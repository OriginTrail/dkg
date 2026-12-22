import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../../devnet-subscription-helpers.sh', import.meta.url));
const denied = { code: 'CONTEXT_GRAPH_READ_DENIED' };
const pending = { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' };

const release = { version: '10.2.2', commit: '53646b80c47a1041b10b8b773c196bc48146b62e' };
const legacy = { error: 'This node has no agent authorized to read this project. Ask the curator to invite an agent first.' };

for (const [status, body, expected, build] of [
  [403, legacy, 'denied', release],
  [403, { error: `Your agent (0x${'a'.repeat(40)}) is not authorized to read this project. Ask the curator to invite you first.` }, 'denied', release],
  [403, legacy, undefined, { ...release, version: '10.2.3' }],
  [403, legacy, undefined, { ...release, commit: 'different' }],
  [403, { error: 'no access' }, undefined, release],
  [403, { ...legacy, code: 'OTHER' }, undefined, release],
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
      if (request.url === '/api/status') {
        assert.equal(request.method, 'GET');
        assert.equal(request.headers.authorization, 'Bearer test');
        return response.end(JSON.stringify(build));
      }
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

for (const [initial, expected, status, data, shared, calls, failure, graph = 'cg', job = 'job-a', jobStatus] of [
  ['denied', 'denied', '', 0, 0, 'probe'],
  ['denied', 'subscribed', '', 0, 0, 'probe', /Expected subscribed .* observed denied/],
  ['retry', 'subscribed', '', 0, 0, 'probe sleep probe'],
  ['subscribed', 'denied', 'denied', 0, 0, 'probe catchup'],
  ['subscribed', 'denied', 'unreachable', 0, 0, 'probe catchup', /Catch-up partial/, 'cg', 'job-a', 'partial'],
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
        while [ "$1" != -o ]; do shift; done
        printf '%s' "$BODY" > "$2"
        printf '200'
      }
      sleep() { echo sleep >&2; if [ "$probe" != always ]; then probe="$WANTED"; fi; }
      WANTED="$3"
      if [ "$3" = subscribed ]; then devnet_expect_subscription node cg
      else devnet_expect_refusal node cg 15 1; fi
    `, 'test', helper, initial, expected], { encoding: 'utf8',
      env: { PATH: process.env.PATH, BODY: JSON.stringify({ status, jobStatus, contextGraphId: graph, jobId: job,
        result: { dataSynced: data, sharedMemorySynced: shared } }) } });
    assert.equal(result.status, initial === 'always' ? 2 : failure ? 1 : 0, result.stderr);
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

test('refusal requests receive only the time left on the deadline', () => {
  const result = spawnSync('bash', ['-c', `
    source "$1"
    TOKEN=test
    clock=0
    devnet_poll_clock() { echo "$clock"; }
    sleep() { clock=$((clock + $1)); }
    devnet_capture() { echo "limit $DKG_OBSERVATION_MAXTIME" >&2; printf '0\\n503\\n{}'; }
    devnet_check_catchup_denied node cg job-a 5 2
  `, 'test', helper], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.match(/limit \d+/g), ['limit 5', 'limit 3', 'limit 1']);
  assert.match(result.stderr, /Timed out/);
});

test('one exhausted authority retry preserves the transient exit code', () => {
  const result = spawnSync('bash', ['-c', `
    source "$1"
    devnet_subscription_outcome() { echo retry; }
    devnet_expect_subscription node cg 1
  `, 'test', helper], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /after 1 attempts/);
});

const job = (jobId, status) => ({ contextGraphId: 'cg', jobId, status,
  result: { dataSynced: 0, sharedMemorySynced: 0 } });
const subscribed = jobId => ({ subscribed: 'cg', catchup: { jobId } });
const approved = 'devnet_approved_catchup "$2" cg 4 0';
const refusal = 'devnet_check_catchup_denied "$2" cg a 5 0';

for (const [name, command, sequence, expected, exit = 0] of [
  ['approved job lost on restart', approved, [subscribed('a'), 404, subscribed('b'), job('b', 'done')],
    ['subscribe', 'a', 'subscribe', 'b']],
  ['lost refusal job', refusal, [404], ['a'], 1],
  ['permanent refusal poll error', refusal, [403], ['a'], 1],
  ['permanent approved poll error', approved, [subscribed('a'), 403], ['subscribe', 'a'], 1],
  ['approved replacement', approved, [subscribed('a'), job('a', 'deferred'), subscribed('b'), job('b', 'done')],
    ['subscribe', 'a', 'subscribe', 'b']],
  ['authority unavailable on replacement', approved, [subscribed('a'), job('a', 'deferred'), 503, job('a', 'done')],
    ['subscribe', 'a', 'subscribe', 'a']],
  ['partial job retries', approved, [subscribed('a'), { ...job('a', 'unreachable'), jobStatus: 'partial' },
    subscribed('b'), job('b', 'done')], ['subscribe', 'a', 'subscribe', 'b']],
  ['approved with no job ID', approved, [{ subscribed: 'cg' }, job('b', 'done')], ['subscribe', null]],
  ['wrong approved job', approved, [subscribed('a'), job('b', 'done')], ['subscribe', 'a'], 1],
  ['wrong approved graph', approved, [subscribed('a'), { ...job('a', 'done'), contextGraphId: 'other' }], ['subscribe', 'a'], 1],
  ['wrong graph fallback', approved, [{ subscribed: 'cg' }, { ...job('b', 'done'), contextGraphId: 'other' }], ['subscribe', null], 1],
  ['approved denied', approved, [subscribed('a'), job('a', 'denied')], ['subscribe', 'a'], 1],
  ['approved status timeout', approved, [subscribed('a'), 503, 503, 503, 503], ['subscribe', 'a', 'a', 'a', 'a'], 1],
  ...[503, 'reset'].flatMap(failure => [
    [`approved status after ${failure}`, approved, [subscribed('a'), failure, job('a', 'done')], ['subscribe', 'a', 'a']],
    [`refusal status after ${failure}`, refusal, [failure, job('a', 'denied')], ['a', 'a']],
  ]),
]) {
  test(name, async t => {
    const calls = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url, 'http://localhost');
      const post = request.method === 'POST';
      assert.equal(url.pathname, post ? '/api/context-graph/subscribe' : '/api/sync/catchup-status');
      assert.equal(request.headers.authorization, 'Bearer test');
      if (!post) assert.equal(url.searchParams.get('contextGraphId'), 'cg');
      const reply = sequence[calls.length];
      calls.push(post ? 'subscribe' : url.searchParams.get('jobId'));
      if (reply === 'reset') return request.socket.destroy();
      response.writeHead(typeof reply === 'number' ? reply : 200);
      if (reply === 404) return response.end(JSON.stringify({ error: 'Catch-up job "a" not found' }));
      response.end(JSON.stringify(reply === 503 ? pending : reply));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const result = await promisify(execFile)('bash', ['-c', `
      set -euo pipefail
      source "$1"
      TOKEN=test
      ${command}
    `, 'test', helper, `http://127.0.0.1:${server.address().port}`], { timeout: 10000 })
      .then(output => ({ code: 0, ...output }), error => error);
    assert.equal(result.code, exit, result.stderr);
    assert.deepEqual(calls, expected);
    if (exit === 0 && command === approved) assert.equal(JSON.parse(result.stdout).status, 'done');
  });
}
