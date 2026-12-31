import assert from 'node:assert/strict';
import { legacyMissing, verifiedLegacyBuilds } from '../qa/devnet-subscription-legacy.mjs';
import { decodeCaptureFrame } from '../qa/capture-frame.mjs';
import { subscriptionFlow, curlRequest } from '../qa/devnet-subscription.mjs';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../../devnet-subscription-helpers.sh', import.meta.url));
const denied = { code: 'CONTEXT_GRAPH_READ_DENIED' };
const pending = { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' };

const stamp = { buildTime: '2026-12-01T10:00:00.000Z', distTag: 'latest' };
const release = { ...stamp, commitShort: '53646b80', version: '10.2.2', commit: '53646b80c47a1041b10b8b773c196bc48146b62e' };
const previous = { ...stamp, commitShort: 'f36eba97', version: '10.2.1', commit: 'f36eba97989b55219a60ed1b510e6c324b56aa7b' };
const legacy = { error: 'This node has no agent authorized to read this project. Ask the curator to invite an agent first.' };

for (const [status, body, expected, build, lookupFailure] of [
  [403, legacy, undefined, release, 'non-200'],
  [403, legacy, undefined, release, 'truncated'],
  [403, legacy, 'denied', release],
  [403, legacy, 'denied', previous],
  [403, legacy, undefined, { ...release, buildTime: null, distTag: 'monorepo' }],
  [403, legacy, undefined, { ...release, buildTime: null }],
  [403, legacy, 'denied', { ...release, distTag: 'monorepo' }],
  [403, legacy, undefined, { ...release, commit: previous.commit, distTag: 'monorepo' }],
  [403, legacy, undefined, { ...release, distTag: 'unknown' }],
  [403, legacy, undefined, { ...release, commitShort: 'uncommit' }],
  [403, legacy, undefined, { version: release.version, commit: release.commit }],
  [403, legacy, 'denied', { ...stamp, commitShort: '993908ee', version: '10.2.0', commit: '993908eea3013942ae36a08fafefd59a35af161d' }],
  [403, legacy, undefined, { version: '10.2.0', commit: previous.commit }],
  [403, legacy, undefined, { ...previous, commit: release.commit }],
  [403, { error: 'no access' }, undefined, previous],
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
  [403, { error: 'not authorized' }, undefined, release],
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
  test(`subscription HTTP ${status} ${JSON.stringify(body)} ${lookupFailure ?? ''}`, async t => {
    let lookups = 0;
    const server = createServer(async (request, response) => {
      if (request.url === '/api/status') {
        assert.equal(request.method, 'GET');
        assert.equal(request.headers.authorization, 'Bearer test');
        lookups++;
        const raw = JSON.stringify(build);
        if (lookupFailure === 'non-200') response.writeHead(503);
        if (lookupFailure === 'truncated') response.writeHead(200, { 'Content-Length': Buffer.byteLength(raw) + 1, Connection: 'close' });
        return response.end(raw);
      }
      if (!status) return request.socket.destroy();
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/api/context-graph/subscribe');
      assert.equal(request.headers.authorization, 'Bearer test');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      assert.deepEqual(JSON.parse(raw), { contextGraphId: 'cg' });
      if (status === 503) response.setHeader('Retry-After', '3');
      response.writeHead(status);
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const flow = subscriptionFlow({ graph: 'cg', now: () => 11, request: curlRequest(`http://127.0.0.1:${server.address().port}`, 'test') });
    if (lookupFailure) {
      await assert.rejects(flow.expectRefusal(), /Unexpected subscription response/);
      assert.equal(lookups, 1);
      return;
    }
    if (status === 403 && body.error === 'not authorized') {
      await assert.rejects(flow.subscribe(), /Unexpected subscription response \(HTTP 403\)/);
      assert.equal(lookups, 0);
      return;
    }
    if (!expected) return assert.rejects(flow.subscribe());
    const result = await flow.subscribe();
    assert.equal(result.kind, expected === 'retry' ? 'pending' : expected.split(':')[0]);
    assert.equal(result.job, expected.split(':')[1]);
    if (status === 503) assert.equal(result.retryAt, 14);
  });
}

const job = (jobId, status, changes = {}) => ({ contextGraphId: 'cg', jobId, status,
  ...(['queued', 'running'].includes(status) ? {} : { result: { dataSynced: 0, sharedMemorySynced: 0 } }), ...changes });
const subscribed = jobId => ({ subscribed: 'cg', catchup: { jobId } });
const response = (status, body, exit = 0) => ({ status, text: JSON.stringify(body), exit });
const refuse = response(403, denied);
const busy = response(503, pending);
const admission = response(200, subscribed('job-a'));
const poll = (status, changes) => response(200, job('job-a', status, changes));
const transferred = (status, dataSynced, sharedMemorySynced) => poll(status, { result: { dataSynced, sharedMemorySynced } });
const probe = 'probe';
const read = 'probe catchup';
const retry = 'probe catchup sleep probe';
test('an explicitly configured older build must match the complete pin', async () => {
  const commit = '1'.repeat(40);
  const legacyBuilds = verifiedLegacyBuilds('10.1.0@' + commit);
  const subscribe = (sha, body = legacy) => subscriptionFlow({ graph: 'cg', legacyBuilds,
    request: async ({ path }) => path === '/api/status'
      ? response(200, { ...stamp, version: '10.1.0', commit: sha, commitShort: sha.slice(0, 8) }) : response(403, body),
  }).subscribe();
  assert.deepEqual(await subscribe(commit), { kind: 'denied' });
  await assert.rejects(subscribe(previous.commit), /HTTP 403/);
  // The same short commit, another build.
  await assert.rejects(subscribe(commit.slice(0, 8) + '2'.repeat(32)), /HTTP 403/);
  await assert.rejects(subscribe(commit, { error: 'not authorized' }), /HTTP 403/);
  assert.throws(() => verifiedLegacyBuilds('10.1.0@abc'), /Invalid/);
  assert.throws(() => verifiedLegacyBuilds('10.2.2@' + commit), /conflicting/);
});

test('refusal polls the replacement job and rejects transferred data there', async () => {
  const calls = [];
  const replies = [admission, poll('failed'), response(200, subscribed('job-b')),
    response(200, job('job-b', 'denied', { result: { dataSynced: 0, sharedMemorySynced: 5 } }))];
  const flow = subscriptionFlow({ graph: 'cg', sleep: async () => {}, request: async ({ path }) => {
    calls.push(path);
    return replies.shift();
  } });
  await assert.rejects(flow.expectRefusal({ timeoutSeconds: 10, intervalSeconds: 0 }), /sharedMemorySynced=5/);
  assert.deepEqual(calls, ['a', 'b'].flatMap(id => ['/api/context-graph/subscribe',
    '/api/sync/catchup-status?contextGraphId=cg&jobId=job-' + id]));
});

const scenarios = [
  ...[401, 200].flatMap(status => {
    const invalid = { exit: 0, status, text: 'proxy response' };
    const error = new RegExp('Invalid daemon response .*HTTP ' + status);
    return [
      { name: 'non-JSON subscription ' + status, replies: [invalid], trace: probe, exit: 1, error },
      { name: 'non-JSON poll ' + status, replies: [admission, invalid], trace: read, exit: 1, error },
    ];
  }),
  { name: 'direct denial', replies: [refuse], trace: probe, exit: 0 },
  { name: 'wrong admission', approved: true, replies: [refuse], trace: probe, exit: 1, error: /observed denied/ },
  { name: 'authority catches up', approved: true, replies: [busy, admission], trace: 'probe sleep probe', exit: 0 },
  { name: 'denied job', replies: [admission, poll('denied')], trace: read, exit: 0 },
  { name: 'precise partial overrides unreachable', replies: [admission, poll('unreachable', { jobStatus: 'partial' })],
    trace: read, exit: 1, error: /Catch-up partial/ },
  { name: 'wrong graph', replies: [admission, poll('denied', { contextGraphId: 'other' })], trace: read, exit: 1, error: /did not match/ },
  { name: 'wrong job', replies: [admission, poll('denied', { jobId: 'job-b' })], trace: read, exit: 1, error: /did not match/ },
  { name: 'done is not a refusal', replies: [admission, poll('done')], trace: read, exit: 1, error: /Catch-up done/ },
  { name: 'admitted', approved: true, replies: [admission], trace: probe, exit: 0 },
  ...['running', 'denied', 'deferred', 'unreachable', 'failed'].flatMap(status => [
    { name: status + ' transferred data', replies: [admission, transferred(status, 1, 0)], trace: read, exit: 1, error: /dataSynced=1/ },
    { name: status + ' transferred shared rows', replies: [admission, transferred(status, 0, 1)], trace: read, exit: 1, error: /sharedMemorySynced=1/ },
  ]),
  ...['deferred', 'unreachable'].map(status => ({
    name: status + ' followed by denial', replies: [admission, poll(status), refuse], trace: retry, exit: 0,
  })),
  { name: 'absent transfer count', replies: [admission, transferred('unreachable', 0, undefined)],
    trace: read, exit: 1, error: /sharedMemorySynced=undefined/ },
  { name: 'missing job', replies: [response(200, { subscribed: 'cg' })], trace: probe, exit: 1, error: /Expected denial/ },
  { name: 'authority retries exhausted', replies: Array(30).fill(busy), trace: 'probe sleep '.repeat(29) + probe,
    exit: 2, error: /exhausted .*authority unavailable/ },
  { name: 'invalid response', replies: [response(200, [])], trace: probe, exit: 1, error: /Invalid daemon response/ },
  { name: 'valid 403 with failed curl', replies: [response(403, denied, 28)], trace: probe, exit: 1, error: /transport failed/ },
];
for (const scenario of scenarios) {
  test(scenario.name, async () => {
    const calls = [];
    const replies = [...scenario.replies];
    const flow = subscriptionFlow({ graph: 'cg', sleep: async () => calls.push('sleep'), request: async ({ path }) => {
      const catchup = path.startsWith('/api/sync/');
      if (catchup) assert.equal(path, '/api/sync/catchup-status?contextGraphId=cg&jobId=job-a');
      calls.push(catchup ? 'catchup' : 'probe');
      return replies.shift();
    } });
    let exit = 0;
    try {
      if (scenario.approved) await flow.admit();
      else await flow.expectRefusal({ timeoutSeconds: 15, intervalSeconds: 1 });
    } catch (error) {
      exit = error.exitCode ?? 1;
      assert.match(error.message, scenario.error);
    }
    assert.equal(exit, scenario.exit);
    assert.equal(calls.join(' '), scenario.trace);
    assert.equal(replies.length, 0);
  });
}

for (const [timeout, interval, limits] of [[0, 1, []], [5, 2, [5, 3, 1]], [2, 1.5, [2, 0.5]]]) {
  test('poll and sleep respect ' + timeout + ' seconds with interval ' + interval, async () => {
    let clock = 0;
    const observed = [];
    const flow = subscriptionFlow({ graph: 'cg', now: () => clock, sleep: async seconds => { clock += seconds; },
      request: async options => { observed.push(options.timeout); return busy; } });
    await assert.rejects(flow.checkDenied('job-a', timeout, interval), /Timed out/);
    assert.deepEqual(observed, limits);
    assert.equal(clock, timeout);
  });
}

test('one exhausted authority retry preserves the transient exit code', async () => {
  const flow = subscriptionFlow({ graph: 'cg', request: async () => busy });
  await assert.rejects(flow.admit(1), { exitCode: 2, message: /after 1 attempts/ });
});

test('uncoded absence accepts only historical graph and pinned messages in the original shape', () => {
  const pinned = { error: 'Catch-up job "old" not found' };
  const graph = { error: 'No catch-up job found' };
  assert.equal(legacyMissing(pinned, 'old'), true);
  assert.equal(legacyMissing(graph), true);
  assert.equal(legacyMissing(pinned, 'new'), false);
  assert.equal(legacyMissing({ ...graph, code: 'OTHER' }), false);
  assert.equal(legacyMissing({ error: 'Unknown catch-up job' }), false);
});

const approved = 'devnet_approved_catchup "$2" cg 4 0';
const refusal = 'devnet_expect_refusal "$2" cg 12 0';
const rejectFlow = 'devnet_expect_refusal "$2" cg 150 1.5';
const missing = { http: 404, body: { error: 'Catch-up job "a" not found' } };

for (const [name, command, sequence, expected, exit = 0] of [
  ['reject flow waits 1.5 seconds for explicit denial', rejectFlow,
    [subscribed('a'), job('a', 'queued'), job('a', 'running'), job('a', 'denied')], ['subscribe', 'a', 'a', 'a']],
  ['reject flow rejects transferred data', rejectFlow,
    [subscribed('a'), job('a', 'running'), job('a', 'denied', { result: { dataSynced: 1, sharedMemorySynced: 0 } })],
    ['subscribe', 'a', 'a'], 1],
  ['failed without transfers waits for an actual denial', refusal,
    [subscribed('a'), job('a', 'failed'), { http: 403, body: denied }], ['subscribe', 'a', 'subscribe']],
  ['failed with missing transfer count', refusal,
    [subscribed('a'), job('a', 'failed', { result: { sharedMemorySynced: 0 } })], ['subscribe', 'a'], 1],
  ['coded job absence replaces the pinned job', approved,
    [subscribed('a'), { http: 404, body: { code: 'CATCHUP_JOB_NOT_FOUND' } }, subscribed('b'), job('b', 'done')],
    ['subscribe', 'a', 'subscribe', 'b']],
  ['unrelated 404 does not replace a job', approved,
    [subscribed('a'), { http: 404, body: { error: 'route not found' } }], ['subscribe', 'a'], 1],
  ['approved job lost on restart', approved, [subscribed('a'), missing, subscribed('b'), job('b', 'done')],
    ['subscribe', 'a', 'subscribe', 'b']],
  ['lost refusal job', refusal, [subscribed('a'), missing], ['subscribe', 'a'], 1],
  ['permanent refusal poll error', refusal, [subscribed('a'), { http: 403, body: denied }], ['subscribe', 'a'], 1],
  ['permanent approved poll error', approved, [subscribed('a'), { http: 403, body: denied }], ['subscribe', 'a'], 1],
  ['pending authority preserves replacement slots', 'devnet_approved_catchup "$2" cg 5 0',
    [subscribed('a'), missing, 503, missing, 503, missing, 503, missing, subscribed('b'), job('b', 'done')],
    ['subscribe', 'a', 'subscribe', 'a', 'subscribe', 'a', 'subscribe', 'a', 'subscribe', 'b']],
  ['three replacement jobs maximum', 'devnet_approved_catchup "$2" cg 5 0',
    [subscribed('a'), missing, subscribed('b'), job('b', 'failed'), subscribed('c'),
      job('c', 'failed'), subscribed('d'), job('d', 'failed')],
    ['subscribe', 'a', 'subscribe', 'b', 'subscribe', 'c', 'subscribe', 'd'], 1],
  ['approved transfer counts', approved,
    [subscribed('a'), job('a', 'done', { result: { dataSynced: 17, sharedMemorySynced: 31 } })], ['subscribe', 'a']],
  ['approved replacement', approved, [subscribed('a'), job('a', 'deferred'), subscribed('b'), job('b', 'done')],
    ['subscribe', 'a', 'subscribe', 'b']],
  ['authority unavailable on replacement', approved, [subscribed('a'), job('a', 'deferred'), 503, job('a', 'done')],
    ['subscribe', 'a', 'subscribe', 'a']],
  ['partial job retries', approved, [subscribed('a'), { ...job('a', 'unreachable'), jobStatus: 'partial' },
    subscribed('b'), job('b', 'done')], ['subscribe', 'a', 'subscribe', 'b']],
  ['jobless catch-up may not be visible yet', approved, [{ subscribed: 'cg' },
    { http: 404, body: { error: 'No catch-up job found' } }, job('a', 'done')], ['subscribe', null, null]],
  ['dangling index waits for a visible graph job', approved, [{ subscribed: 'cg' },
    { http: 404, body: { code: 'CATCHUP_GRAPH_JOB_EVICTED' } }, job('a', 'done')], ['subscribe', null, null]],
  ['coded graph absence waits for visibility', approved, [{ subscribed: 'cg' },
    { http: 404, body: { code: 'CATCHUP_GRAPH_JOB_NOT_FOUND', detail: 'waiting' } }, job('a', 'done')], ['subscribe', null, null]],
  ['coded graph absence never replaces a pinned job', approved, [subscribed('a'),
    { http: 404, body: { code: 'CATCHUP_GRAPH_JOB_NOT_FOUND' } }], ['subscribe', 'a'], 1],
  ['unrelated graph 404 fails', approved, [{ subscribed: 'cg' },
    { http: 404, body: { error: 'not found' } }], ['subscribe', null], 1],
  ['graph 404 cannot replace a pinned job', approved, [subscribed('a'),
    { http: 404, body: { error: 'No catch-up job found' } }], ['subscribe', 'a'], 1],
  ['jobless retry pins its replacement', approved,
    [{ subscribed: 'cg' }, job('a', 'deferred'), subscribed('b'), job('b', 'done')], ['subscribe', null, 'subscribe', 'b']],
  ['jobless retry rejects completion for another job', approved,
    [{ subscribed: 'cg' }, job('a', 'deferred'), subscribed('b'), job('a', 'done')], ['subscribe', null, 'subscribe', 'b'], 1],
  ['jobless retry remains graph-scoped', approved,
    [{ subscribed: 'cg' }, job('a', 'deferred'), { subscribed: 'cg' }, job('b', 'done')], ['subscribe', null, 'subscribe', null]],
  ['pinned retry rejects a jobless replacement', approved,
    [subscribed('a'), job('a', 'deferred'), { subscribed: 'cg' }], ['subscribe', 'a', 'subscribe'], 1],
  ['approved with no job ID', approved, [{ subscribed: 'cg' }, job('b', 'done')], ['subscribe', null]],
  ['wrong approved job', approved, [subscribed('a'), job('b', 'done')], ['subscribe', 'a'], 1],
  ['wrong approved graph', approved, [subscribed('a'), { ...job('a', 'done'), contextGraphId: 'other' }], ['subscribe', 'a'], 1],
  ['wrong graph fallback', approved, [{ subscribed: 'cg' }, { ...job('b', 'done'), contextGraphId: 'other' }], ['subscribe', null], 1],
  ['approved denied', approved, [subscribed('a'), job('a', 'denied')], ['subscribe', 'a'], 1],
  ['approved status timeout', approved, [subscribed('a'), 503, 503, 503, 503], ['subscribe', 'a', 'a', 'a', 'a'], 1],
  ['truncated success retries the pinned job', approved,
    [subscribed('a'), { truncated: true, body: job('a', 'done') }, job('a', 'done')], ['subscribe', 'a', 'a']],
  ['truncated denial retries the pinned job', refusal,
    [subscribed('a'), { truncated: true, body: job('a', 'denied') }, job('a', 'denied')], ['subscribe', 'a', 'a']],
  ...[503, 'reset'].flatMap(failure => [
    [`approved status after ${failure}`, approved, [subscribed('a'), failure, job('a', 'done')], ['subscribe', 'a', 'a']],
    [`refusal status after ${failure}`, refusal, [subscribed('a'), failure, job('a', 'denied')], ['subscribe', 'a', 'a']],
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
      if (reply?.truncated) {
        response.setHeader('Content-Length', Buffer.byteLength(JSON.stringify(reply.body)) + 10);
        response.setHeader('Connection', 'close');
      }
      response.writeHead(typeof reply === 'number' ? reply : reply?.http ?? 200);
      response.end(JSON.stringify(reply === 503 ? pending : reply?.body ?? reply));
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
    if (name.startsWith('permanent ')) assert.match(result.stderr, /Catch-up poll failed \(HTTP 403\)/);
    if (name === 'approved transfer counts') {
      assert.deepEqual(JSON.parse(result.stdout).result, { dataSynced: 17, sharedMemorySynced: 31 });
    }
    if (exit === 0 && command === approved) assert.equal(JSON.parse(result.stdout).status, 'done');
  });
}

test('a complete denial JSON body on a truncated curl transfer is a transport error', async t => {
  const body = JSON.stringify(denied);
  const server = createServer((_, response) => {
    response.writeHead(403, { 'Content-Length': Buffer.byteLength(body) + 10, Connection: 'close' });
    response.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const request = curlRequest(`http://127.0.0.1:${server.address().port}`, 'test');
  await assert.rejects(subscriptionFlow({ graph: 'cg', request }).expectRefusal(), /transport failed/);
});

for (const [statusTimeout, last, detail] of [[undefined, response(200, job('a', 'running')), /job a running/],
  [7.5, busy, /HTTP 503/]]) {
  test('approved poll reports ' + detail + ' and respects observation timeout', async () => {
    const calls = [];
    const flow = subscriptionFlow({ graph: 'cg', statusTimeout, request: async options => {
      calls.push(options);
      return calls.length === 1 ? response(200, subscribed('a')) : last;
    } });
    await assert.rejects(flow.approvedCatchup({ polls: 1 }), detail);
    assert.equal(calls[1].timeout, statusTimeout ?? 30);
  });
}

test('elapsed request time and per-request timeout both constrain refusal polling', async () => {
  const trace = [];
  let clock = 0;
  const flow = subscriptionFlow({ graph: 'cg', now: () => clock, statusTimeout: 2,
    request: async ({ timeout }) => {
      trace.push(['request', timeout]);
      clock += timeout === 2 ? 2 : 1;
      return { exit: 28 };
    }, sleep: async seconds => { trace.push(['sleep', seconds]); clock += seconds; } });
  await assert.rejects(flow.checkDenied('job-a', 5, 1.5), /Timed out/);
  assert.deepEqual(trace, [['request', 2], ['sleep', 1.5], ['request', 1.5], ['sleep', 0.5]]);
  assert.equal(clock, 5);
});

test('the helper also runs from a checkout that is reached through a link', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'devnet-link-')), link = join(directory, 'checkout');
  t.after(() => rmSync(directory, { recursive: true }));
  symlinkSync(fileURLToPath(new URL('../../..', import.meta.url)), link);
  await assert.rejects(promisify(execFile)(process.execPath, [join(link, 'scripts/lib/qa/devnet-subscription.mjs'), 'refusal']),
    { code: 1, stderr: 'Invalid subscription poll budget\n' });
});

test('shell forwards independent subscribe and observation budgets to curl', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'devnet-timeouts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trace = join(dir, 'timeouts');
  writeFileSync(join(dir, 'curl'), `#!/bin/sh
set -eu
cat >/dev/null
while [ "$1" != '--max-time' ]; do shift; done
echo "$2" >> "$TRACE"
case "$*" in
  */subscribe) while [ "$1" != '-D' ]; do shift; done; : > "$2" ;;
  *" -D "*) exit 1 ;;
esac
while [ "$1" != '-o' ]; do shift; done
out="$2"
case "$*" in
  */subscribe) echo '{"subscribed":"cg","catchup":{"jobId":"a"}}' ;;
  *) echo '{"contextGraphId":"cg","jobId":"a","status":"denied","result":{"dataSynced":0,"sharedMemorySynced":0}}' ;;
esac > "$out"
printf 200
`, { mode: 0o755 });
  await promisify(execFile)('bash', ['-ec', 'source "$1"; TOKEN=test; devnet_expect_refusal http://localhost cg 30 0',
    'test', helper], { env: { PATH: dir + ':' + process.env.PATH, TRACE: trace,
      DKG_SUBSCRIBE_MAXTIME: '13', DKG_OBSERVATION_MAXTIME: '1.5' } });
  assert.equal(readFileSync(trace, 'utf8'), '13\n1.5\n');
});

test('a present null job ID cannot fall back to a previously completed job', async () => {
  const paths = [];
  const flow = subscriptionFlow({ graph: 'cg', request: async ({ path }) => {
    paths.push(path);
    return response(200, paths.length === 1 ? subscribed(null) : job('old', 'done'));
  } });
  await assert.rejects(flow.approvedCatchup({ polls: 1 }), /Invalid catch-up job ID/);
  assert.deepEqual(paths, ['/api/context-graph/subscribe']);
});

test('legacy build verification must finish within the original refusal budget', async () => {
  let clock = 0;
  const calls = [];
  const flow = subscriptionFlow({ graph: 'cg', now: () => clock, request: async ({ path, timeout }) => {
    calls.push([path, timeout]);
    if (path === '/api/status') { clock += 2; return response(200, previous); }
    clock += 9;
    return response(403, legacy);
  } });
  await assert.rejects(flow.expectRefusal({ timeoutSeconds: 10 }), { exitCode: 2, message: /Timed out/ });
  assert.deepEqual(calls, [['/api/context-graph/subscribe', 10], ['/api/status', 1]]);
});

test('refusal has one deadline across interrupted jobs, admissions and retry sleeps', async () => {
  let clock = 0;
  const limits = [];
  const flow = subscriptionFlow({ graph: 'cg', now: () => clock,
    sleep: async seconds => { clock += seconds; },
    request: async ({ body, timeout }) => {
      limits.push(timeout);
      clock += body ? 1 : 3;
      return body ? admission : poll('deferred');
    } });
  await assert.rejects(flow.expectRefusal({ timeoutSeconds: 15 }), { exitCode: 2, message: /Timed out/ });
  assert.deepEqual(limits, [15, 14, 6, 5]);
  assert.equal(clock, 15);
});

for (const code of [undefined, 'GRAPH_UNAVAILABLE']) {
  test('terminal subscription and poll diagnostics preserve daemon code ' + code, async () => {
    const flow = subscriptionFlow({ graph: 'cg', request: async () => response(409, { code }) });
    const expected = code ? /HTTP 409[)] GRAPH_UNAVAILABLE$/ : /HTTP 409[)]$/;
    await assert.rejects(flow.subscribe(), expected);
    await assert.rejects(flow.checkDenied('job-a', 10, 1), expected);
  });
}

test('reject flow observes denial at second 100 even after slow authority reads', async () => {
  const source = readFileSync(new URL('../../devnet-test-reject-flow.sh', import.meta.url), 'utf8');
  const [, seconds, interval] = source.match(/^devnet_expect_refusal "\$N2" "\$CG_ID" (\d+) ([\d.]+) \|\|/m);
  assert.deepEqual([seconds, interval], ['150', '1.5']);
  const graph = 'cg';
  for (const admitted of [false, true]) {
    let clock = 0;
    const polls = [];
    const flow = subscriptionFlow({ graph, now: () => clock, sleep: async delay => { clock += delay; },
      request: async ({ body }) => {
        if (!body) {
          polls.push(clock);
          return poll(['queued', 'running', 'denied'][polls.length - 1]);
        }
        if (clock < 100) { clock += 2.5; return busy; }
        assert.equal(clock, 100);
        return admitted ? admission : refuse;
      } });
    await flow.expectRefusal({ timeoutSeconds: +seconds, intervalSeconds: +interval });
    assert.deepEqual(polls, admitted ? [100, 101.5, 103] : []);
  }
});

test('capture framing preserves transport failures and multiline bodies', () => {
  assert.deepEqual(decodeCaptureFrame('18\n403\na\nb\n'), { exit: 18, status: 403, text: 'a\nb\n' });
  assert.equal(decodeCaptureFrame('0\n40\nbody').status, null);
  assert.equal(decodeCaptureFrame('invalid\n200\nbody').exit, null);
  assert.equal(decodeCaptureFrame('0\n200').status, null);
});

for (const [timeoutSeconds, expected] of [[12, [0, 7]], [7, [0]], [5, [0]]]) {
  test('a slow 503 respects Retry-After within ' + timeoutSeconds + ' seconds', async () => {
    let clock = 0;
    const starts = [];
    const flow = subscriptionFlow({ graph: 'cg', now: () => clock, sleep: async delay => { clock += delay; },
      request: async () => {
        starts.push(clock);
        if (starts.length > 1) return refuse;
        clock += 4;
        return { ...busy, retryAfter: '3' };
      },
    });
    const result = flow.expectRefusal({ timeoutSeconds });
    if (expected.length === 1) await assert.rejects(result, { exitCode: 2, message: /Timed out/ });
    else await result;
    assert.deepEqual(starts, expected);
    assert.ok(clock <= timeoutSeconds);
  });
}

test('a replacement honors Retry-After and retains its pinned job while authority settles', async () => {
  let clock = 0;
  const posts = [];
  const replies = [response(200, subscribed('a')), response(200, job('a', 'failed')),
    { ...busy, retryAfter: '3' }, response(200, job('a', 'failed')),
    response(200, subscribed('b')), response(200, job('b', 'done'))];
  const flow = subscriptionFlow({ graph: 'cg', now: () => clock, sleep: async delay => { clock += delay; },
    request: async ({ body }) => {
      if (body) posts.push(clock);
      return replies.shift();
    },
  });
  assert.equal((await flow.approvedCatchup({ polls: 3, intervalSeconds: 1 })).jobId, 'b');
  assert.deepEqual(posts, [0, 0, 3]);
});

test('a pinned job can continue under the requested cleartext name', async () => {
  for (const [id, resolved] of [['a', 'cg'], ['b', 'cg'], ['a', 'other']]) {
    const replies = [response(200, subscribed('a')), response(200, {
      ...job(id, 'done'), contextGraphId: 'original-name-hash', resolvedContextGraphId: resolved,
    })];
    const run = subscriptionFlow({ graph: 'cg', request: async () => replies.shift() }).approvedCatchup({ polls: 1 });
    if (id === 'a' && resolved === 'cg') assert.equal((await run).jobId, 'a');
    else await assert.rejects(run, /did not match/);
  }
});

test('a final missing job cannot schedule an unobserved replacement', async () => {
  const replies = [response(200, subscribed('a')), response(404, missing.body)];
  let posts = 0;
  const flow = subscriptionFlow({ graph: 'cg', request: async ({ body }) => {
    if (body) posts++;
    return replies.shift();
  } });
  await assert.rejects(flow.approvedCatchup({ polls: 1 }), /Last observation was job a missing/);
  assert.equal(posts, 1);
});

for (const replacement of [false, true]) {
  for (const retryAfter of ['15', '86400']) {
    test('bounds approved Retry-After ' + retryAfter + ' (replacement=' + replacement + ')', async () => {
      const replies = replacement ? [admission, poll('failed')] : [];
      replies.push({ ...busy, retryAfter });
      if (!replacement) replies.push(admission);
      replies.push(poll('done'));
      let clock = 0;
      const waits = [];
      const flow = subscriptionFlow({ graph: 'cg', now: () => clock, request: async () => replies.shift(),
        sleep: async delay => { waits.push(delay); clock += delay; } });
      if (retryAfter === '15') {
        assert.equal((await flow.approvedCatchup()).status, 'done');
        assert.deepEqual(waits, [15]);
      } else {
        await assert.rejects(flow.approvedCatchup(), { exitCode: 2, message: /Retry-After/ });
        assert.deepEqual(waits, []);
      }
    });
  }
}
