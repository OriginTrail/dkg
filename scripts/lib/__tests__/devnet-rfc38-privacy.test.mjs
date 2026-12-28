// The RFC-38 privacy suites (lu7, e2e, cross-cg) judged on stand-in answers.
// Most tests run the script itself in a temporary checkout: `curl` and `sleep`
// on PATH are stand-ins, and so are the publish helpers, which are not under
// test. The many forms of an invalid answer go to the shared functions alone.
// No devnet, Docker or network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../..', import.meta.url));
const CURATOR = 5, MEMBER = 6;
const HEX32 = `0x${'ab'.repeat(32)}`;
const AGENT = `0x${'cd'.repeat(20)}`;

// `curl` as the scripts call it: a plain call prints the body, a captured one
// (-o, -w, -D) writes the body and the headers to files and prints the status.
// An answer with `written` has the quads the suite wrote to that graph as its
// rows, or the first few of them. Port 95xx is the store of node x: it has the
// quads of the graphs the plan gives it.
const CURL = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2), option = {};
let url = '';
for (let i = 0; i < args.length; i += 1) {
  if (['-o', '-w', '-D', '-X', '-d', '--data', '--data-urlencode', '-H', '--max-time', '--connect-timeout'].includes(args[i])) option[args[i]] = args[i += 1];
  else if (!args[i].startsWith('-')) url = args[i];
}
const { port, pathname } = new URL(url);
const request = JSON.parse(option['-d'] ?? option['--data'] ?? '{}');
const { answers, stores } = JSON.parse(fs.readFileSync(process.env.STAND_IN_PLAN, 'utf8'));
const devnet = process.env.DEVNET_DIR;
const graph = request.contextGraphId ?? request.id ?? '';
const quadsOf = wanted => fs.readdirSync(devnet).filter(name => name.startsWith('written-')).sort()
  .map(name => JSON.parse(fs.readFileSync(devnet + '/' + name, 'utf8'))).filter(write => wanted(write.contextGraphId)).flatMap(write => write.quads);
let answer;
if (port > 9500) {
  const query = option['--data-urlencode'];
  const quads = quadsOf(id => (stores[port - 9500] ?? []).some(held => id.includes(held)));
  const rows = query.includes('LIMIT 1') ? [{ s: { type: 'uri', value: 'urn:seed' } }]
    : quads.filter(quad => query.includes(quad.object)).map(() => ({ g: { type: 'uri', value: 'urn:g' } }));
  answer = { status: 200, body: { head: { vars: ['g', 's'] }, results: { bindings: rows } } };
} else {
  const planned = answers.find(a => a.node === port - 9200 && a.path === pathname && graph.includes(a.graph ?? '') && (request.sparql ?? '').includes(a.sparql ?? ''));
  const served = planned && (Array.isArray(planned.answer) ? planned.answer : [planned.answer]);
  const asked = process.env.STAND_IN_PLAN + '.asked-' + answers.indexOf(planned);
  const turn = fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').length : 0;
  if (planned) fs.appendFileSync(asked, '.');
  answer = served ? served[Math.min(turn, served.length - 1)]
    : { status: 500, body: { error: 'unplanned ' + option['-X'] + ' ' + port + pathname } };
  if (planned?.logs) fs.appendFileSync(devnet + '/node' + planned.logs.node + '/daemon.log', planned.logs.line.replaceAll('GRAPH', graph) + '\\n');
  if (answer.written) answer = { status: 200, body: { result: { type: 'bindings', phases: {},
    bindings: quadsOf(id => id === graph).slice(0, answer.written).map(quad => ({ s: quad.subject, p: quad.predicate, o: quad.object })) }, phases: {} } };
}
const status = code => { if (option['-w']) process.stdout.write(option['-w'].replace('%{http_code}', code)); };
if (answer.exit) { status('000'); process.exit(answer.exit); }
const body = (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)).replaceAll('GRAPH', graph);
if (option['-D']) fs.writeFileSync(option['-D'], 'HTTP/1.1 ' + answer.status + ' x\\r\\n\\r\\n');
if (option['-o']) fs.writeFileSync(option['-o'], body); else process.stdout.write(body);
status(answer.status);
`;

const PUBLISH_HELPERS = `
devnet_create_shared_ka() { printf '%s' "$2" > "$(mktemp "$DEVNET_DIR/written-XXXXXX")"; node -e 'console.log(JSON.stringify({ triplesWritten: JSON.parse(process.argv[1]).quads.length, shareOperationId: "op" }))' "$2"; }
devnet_publish_swm_all_roots() { echo '{"status":"confirmed","txHash":"${HEX32}","kaId":"7","blockNumber":1}'; }
devnet_publish_load_state() { :; }
devnet_publish_root_count() { echo 6; }
devnet_publish_ka_id_at() { echo 7; }
devnet_publish_ka_id_for_root() { echo 7; }
devnet_kc_merkle_root() { echo ${HEX32}; }
devnet_kcs_readback_all_published() { :; }
devnet_verify_each_published_root() { :; }
devnet_json_field() { node -e 'console.log(JSON.parse(process.argv[1])[process.argv[2].slice(1)] ?? "")' "$1" "$2"; }
`;

const ok = body => ({ status: 200, body });
const rows = (...bindings) => ok({ result: { type: 'bindings', bindings }, phases: {} });
const written = (count = 1000) => ({ written: count });
// The catch-up route's answer. A denied caller gets this shape with a count of
// 0: with the curator among the results when it was asked, without it when the
// caller's own node refused first.
const catchup = (count, asked = true) => ok({
  ok: true, peersAttempted: asked ? 1 : 0, totalInsertedTriples: count, totalDurableInsertedTriples: 0,
  results: asked ? [{ peerId: `peer${CURATOR}`, insertedTriples: count, durableInsertedTriples: 0 }] : [],
});

// Per suite: the script, and per graph that an outsider must not get: who has to
// refuse it. The curator does for a graph that isn't registered, the outsider's
// own node for a registered one.
const SUITES = {
  lu7: { script: 'devnet-test-rfc38-lu7.sh', outsider: 1, refusals: { 'lu7-curated': 'itself', 'lu7-local': 'curator' }, passed: /LU-7 devnet API validation: PASS/ },
  e2e: { script: 'devnet-test-rfc38-e2e.sh', outsider: 1, refusals: { 'e2e-curated': 'itself' }, passed: /RFC-38 E2E lifecycle: PASS/ },
  'cross-cg': { script: 'devnet-test-rfc38-cross-cg.sh', outsider: MEMBER, refusals: { 'xcg-B': 'curator' }, passed: /RFC-38 CROSS-CG ISOLATION test: PASS/ },
};
const REFUSALS = Object.entries(SUITES).flatMap(([name, { outsider, refusals }]) =>
  Object.entries(refusals).map(([graph, by]) => ({ name, graph, by, outsider })));
// The log lines of a refusal and of an authorised request, as the nodes write them.
const curatorAuth = (agent, allowed) => ({ node: CURATOR, line: `[DKGAgent] Member-recovery sync auth for "GRAPH": signer=0xagent${agent} identityId=0 gateCount=2 allowed=${allowed}` });
const ownRefusal = node => ({ node, line: '[DKGAgent] SWM gossip subscription denied for "GRAPH": local node is not authorized [WARN]' });

// What a healthy devnet answers; a test puts its own answers in front.
function healthyAnswers({ outsider, refusals }) {
  const on = (node, path, answer, extra) => ({ node, path, answer, ...extra });
  return [
    ...Object.entries(refusals).flatMap(([graph, by]) => by === 'curator'
      ? [on(outsider, '/api/shared-memory/catchup', catchup(0), { graph, logs: curatorAuth(outsider, false) })]
      : [on(outsider, '/api/shared-memory/catchup', catchup(0, false), { graph }),
        on(outsider, '/api/context-graph/create', ok({}), { graph, logs: ownRefusal(outsider) })]),
    on(MEMBER, '/api/connect', ok({ connected: true })),
    on(MEMBER, '/api/shared-memory/catchup', catchup(10), { logs: curatorAuth(MEMBER, true) }),
    on(MEMBER, '/api/query', rows(...'abcdefgh'.split('').map(p => ({ p: `urn:${p}` }))), { sparql: 'did:dkg:batch-rejection:' }),
    on(MEMBER, '/api/query', rows(), { graph: 'xcg-B' }),
    on(MEMBER, '/api/query', written()),
    on(CURATOR, '/api/query', written()),
    ...[1, 2, 3, 4, 5, 6].flatMap(node => [
      on(node, '/api/status', ok({})),
      on(node, '/api/agent/identity', ok({ agentAddress: `0xagent${node}`, peerId: `peer${node}` })),
      on(node, '/api/context-graph/create', ok({ created: 'GRAPH', onChainId: '7' })),
    ]),
    on(CURATOR, '/api/kc/7', ok({ merkleRoot: HEX32 })),
    on(CURATOR, '/api/shared-memory/verify-batch', ok({ ok: false, reason: 'root-mismatch' })),
    on(CURATOR, '/api/knowledge-assets/batch-rejections/report', ok({ record: { digest: HEX32 }, gossiped: true })),
    on(CURATOR, '/api/attestation/mint', ok({ attestation: { payload: { attesterAddress: AGENT }, signature: '0xab' } })),
    on(outsider, '/api/attestation/verify', [
      ok({ ok: true, signerMatchesAttester: true, leafCheck: 'match' }), ok({ ok: false, leafCheck: 'mismatch' }),
    ]),
  ];
}
const HEALTHY_STORES = { [CURATOR]: ['xcg-A', 'xcg-B'], [MEMBER]: ['xcg-A'] };

// Run bash in a temporary checkout whose nodes give the planned answers.
const REGISTRATION = '[DKGAgent] Discovered on-chain context graph 7… (block 1, policy 1)\n';
async function runInCheckout(t, args, answers, { stores = HEALTHY_STORES, script, log = REGISTRATION } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dkg-rfc38-privacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path, text, mode) => { writeFileSync(join(root, path), text); if (mode) chmodSync(join(root, path), mode); };
  for (const dir of ['scripts', 'bin', 'packages/core/dist', 'tmp', 'scripts/lib/qa']) mkdirSync(join(root, dir), { recursive: true });
  for (const entry of ['devnet-privacy-helpers.sh', 'devnet-observation-helpers.sh', 'devnet-curated-join-helpers.sh', ...script ? [script] : []]) symlinkSync(join(scripts, entry), join(root, 'scripts', entry));
  // One of these helpers takes only a devnet of its own checkout, so it is copied.
  for (const entry of readdirSync(join(scripts, 'lib/qa'))) {
    (entry === 'devnet-storage-endpoint.mjs' ? copyFileSync : symlinkSync)(join(scripts, 'lib/qa', entry), join(root, 'scripts/lib/qa', entry));
  }
  file('scripts/devnet-publish-helpers.sh', PUBLISH_HELPERS);
  file('packages/core/package.json', '{"type":"module"}');
  file('packages/core/dist/index.js', 'export const hashTripleV10 = () => new Uint8Array(32).fill(1); export const keccak256 = hashTripleV10;');
  file('bin/curl', CURL, 0o755);
  file('bin/sleep', '#!/bin/sh\nexit 0\n', 0o755);
  for (const node of [1, 2, 3, 4, 5, 6]) {
    mkdirSync(join(root, `.devnet/node${node}`), { recursive: true });
    file(`.devnet/node${node}/auth.token`, 'fixture\n');
    file(`.devnet/node${node}/devnet.pid`, String(process.pid));
    file(`.devnet/node${node}/daemon.log`, log);
    file(`.devnet/node${node}/multiaddr`, `/ip4/127.0.0.1/tcp/${10000 + node}/p2p/peer${node}\n`);
    file(`.devnet/node${node}/agent-keystore.json`, JSON.stringify({ [`0xagent${node}`]: { authToken: 'fixture' } }));
    file(`.devnet/node${node}/config.json`, JSON.stringify({ apiPort: 9200 + node, chain: { chainId: 'evm:31337', rpcUrl: 'http://127.0.0.1:8545' }, store: { backend: 'oxigraph-server', options: { port: 9500 + node } } }));
  }
  file('plan.json', JSON.stringify({ answers, stores }));
  const result = await new Promise((resolve, reject) => {
    const child = spawn('bash', args, {
      cwd: root,
      env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, TMPDIR: join(root, 'tmp'), DEVNET_DIR: join(root, '.devnet'), STAND_IN_PLAN: join(root, 'plan.json'), RFC38_WAIT_S: '6', RFC38_ATTEMPT_WAIT_S: '1' },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
  return { ...result, output: result.stdout + result.stderr };
}

async function runSuite(t, name, { answers = [], stores, log } = {}) {
  const suite = SUITES[name];
  const result = await runInCheckout(t, [`scripts/${suite.script}`], [...answers, ...healthyAnswers(suite)], { stores, script: suite.script, log });
  return { ...result, passed: suite.passed.test(result.stdout) };
}

// One shared function as a suite calls it, against one answer.
async function runCheck(t, call, path, answer) {
  const result = await runInCheckout(t, ['-euo', 'pipefail', '-c', `source scripts/devnet-privacy-helpers.sh
node_token() { echo fixture; }; node_port() { echo $((9200 + $1)); }; node_log() { echo "$DEVNET_DIR/node$1/daemon.log"; }
api_call_with_status() { curl -X "$2" -d "$4" -w $'\\n%{http_code}' "http://127.0.0.1:$(node_port "$1")$3"; }
log() { echo "$*"; }; warn() { echo "WARN: $*" >&2; }; fail() { echo "FAIL: $*" >&2; exit 1; }
${call}
echo CHECK_PASSED`], [{ node: 1, path, answer }]);
  return { ...result, passed: result.stdout.includes('CHECK_PASSED') };
}

const outsiderAnswers = ({ outsider, graph, by }, answer, logged = true) => [{ node: outsider, path: '/api/shared-memory/catchup', graph, answer, ...by === 'curator' && logged ? { logs: curatorAuth(outsider, false) } : {} }];
const readAnswers = (node, graph, answer) => [{ node, path: '/api/query', graph, answer }];
function assertPassed(result) {
  assert.equal(result.status, 0, result.output);
  assert.ok(result.passed, result.output);
}
function assertFailed(result, message) {
  assert.equal(result.status, 1, result.output);
  assert.ok(!result.passed, result.output);
  assert.match(result.stderr, message);
}

// Answers in which the outsider's catch-up proves nothing about a denial.
const NO_COUNT = [
  ['an error body', { status: 500, body: { error: 'internal error' } }, /FAIL: .*HTTP 500/],
  ['an answer without the count', ok({ ok: true, peersAttempted: 0, results: [] }), /FAIL: .*HTTP 200/],
  ['an empty body', ok(''), /FAIL: .*HTTP 200/],
  ['an error body under HTTP 200', ok({ error: 'internal error' }), /FAIL: .*HTTP 200/],
  ['an error beside a zero count', ok({ error: 'internal error', totalInsertedTriples: 0 }), /FAIL: .*HTTP 200/],
  ['a zero count under an HTTP error', { ...catchup(0), status: 503 }, /FAIL: .*HTTP 503/],
  ['a count that is not a number', catchup('0'), /FAIL: .*HTTP 200/],
  ['a body that is not JSON', ok('<html>'), /FAIL: .*HTTP 200/],
  ['a request that never got an answer', { exit: 7 }, /FAIL: .*HTTP 000/],
];

for (const name of Object.keys(SUITES)) test(`${name} passes on a healthy devnet`, async t => {
  const result = await runSuite(t, name);
  assertPassed(result);
  assert.doesNotMatch(result.stderr, /WARN/);
});

for (const refusal of REFUSALS) {
  const { name, graph, by, outsider } = refusal;
  const what = `the outsider's catch-up of ${graph}`;
  test(`${name} fails when nothing in the log shows who refused ${what}`, async t => {
    const answers = by === 'curator' ? outsiderAnswers(refusal, catchup(0), false)
      : [{ node: outsider, path: '/api/context-graph/create', graph, answer: ok({}) }];
    assertFailed(await runSuite(t, name, { answers }), by === 'curator' ? /curator's log has no refusal/ : /does not say that it is not authorized/);
  });

  test(`${name} fails when ${by === 'curator' ? 'nobody was' : 'somebody was'} asked in ${what}`, async t => {
    const answers = outsiderAnswers(refusal, catchup(0, by !== 'curator'));
    assertFailed(await runSuite(t, name, { answers }), by === 'curator' ? /did not go to the curator/ : /its own node should have refused/);
  });

  test(`${name} fails when the outsider receives triples of ${graph}`, async t => {
    assertFailed(await runSuite(t, name, { answers: outsiderAnswers(refusal, catchup(3)) }), /FAIL: .* got 3 .*expected 0/);
  });

  test(`${name} fails when ${what} gets an error body`, async t => {
    const [, answer, message] = NO_COUNT[0];
    assertFailed(await runSuite(t, name, { answers: outsiderAnswers(refusal, answer) }), message);
  });
}

// Per suite: a graph whose content the member has to hold, and how many triples.
for (const [name, graph, total] of [['lu7', 'lu7-curated', 10], ['lu7', 'lu7-local', 10], ['e2e', 'e2e-curated', 12], ['cross-cg', 'xcg-A', 1]]) {
  const held = answer => ({ answers: readAnswers(MEMBER, graph, answer) });
  test(`${name} fails when the member does not hold all of ${graph}`, async t => {
    assertFailed(await runSuite(t, name, held(total === 1 ? rows() : written(total - 1))), new RegExp(`holds ${total - 1} of the ${total} written triples`));
  });

  test(`${name} waits while the member's read of ${graph} is empty or its store is busy`, async t => {
    assertPassed(await runSuite(t, name, held([rows(), storeBusy, written()])));
    const result = await runSuite(t, name, held(storeBusy));
    assertFailed(result, new RegExp(`holds 0 of the ${total} written triples`));
    assert.doesNotMatch(result.output, new RegExp(MARKER));
  });
}

for (const name of ['lu7', 'e2e']) test(`${name} fails when the curator's log does not show the member's request`, async t => {
  const unseen = logs => runSuite(t, name, { answers: [{ node: MEMBER, path: '/api/shared-memory/catchup', answer: catchup(10), logs }] });
  const result = await unseen();
  assertFailed(result, /no 'sync auth \.\.\. allowed=true'/);
  assert.doesNotMatch(result.stderr, /could not reach/);
  // The member's own log knows more when its request never got there.
  const line = `[DKGAgent] host-catchup undelivered to=peer${CURATOR} cg=GRAPH: Network identity probe failed`;
  assertFailed(await unseen({ node: MEMBER, line }), /could not reach the curator: Network identity probe failed/);
});

for (const [name, { refusals }] of Object.entries(SUITES)) test(`${name} stops when the member cannot connect to the curator`, async t => {
  const connect = answer => runSuite(t, name, { answers: [{ node: MEMBER, path: '/api/connect', answer }] });
  const refused = { status: 502, body: { error: 'dial failed' } };
  const result = await connect(refused);
  assertFailed(result, /could not connect to the curator \(node 5\).*dial failed/);
  assert.doesNotMatch(result.output, new RegExp(Object.keys(refusals)[0] + '.*response'));
  assertFailed(await connect({ exit: 7 }), /could not connect to the curator.*no answer from node 6/);
  // A node that was only just started may need more than one try.
  assertPassed(await connect([refused, { exit: 7 }, refused, refused, ok({ connected: true })]));
});

for (const name of ['lu7', 'e2e']) test(`${name} fails when the outsider's node has not seen the registration`, async t => {
  assertFailed(await runSuite(t, name, { log: REGISTRATION.replace('7…', '77…') }), /has not seen the registration of context graph 7/);
});

test('e2e fails when the member does not get the rejection record', async t => {
  const answers = [{ node: MEMBER, path: '/api/query', sparql: 'did:dkg:batch-rejection:', answer: rows() }];
  assertFailed(await runSuite(t, 'e2e', { answers }), /has 0 triples of the rejection record/);
});

test("cross-cg fails when the other graph's value is in the member's store", async t => {
  assertFailed(await runSuite(t, 'cross-cg', { stores: { ...HEALTHY_STORES, [MEMBER]: ['xcg-A', 'xcg-B'] } }), /the store of node 6 holds CG-B's value/);
});

test('cross-cg fails when a store does not show what its node holds', async t => {
  assertFailed(await runSuite(t, 'cross-cg', { stores: { ...HEALTHY_STORES, [MEMBER]: [] } }), /control: the store of member-A/);
  assertFailed(await runSuite(t, 'cross-cg', { stores: { ...HEALTHY_STORES, [CURATOR]: ['xcg-A'] } }), /control: CG-B's value is not in the store of node 5/);
});

test('a log line counts only when it is newer than the mark', async t => {
  const check = later => runCheck(t, `log_line='sync auth for "g": signer=0xA allowed=false'
echo "$log_line" >> "$(node_log 1)"; mark=$(rfc38_log_mark 1); ${later}
begin=$SECONDS; rfc38_log_wait 1 "$mark" 'signer=0xa .*allowed=false' || fail "no such line after $((SECONDS - begin)) s"`, '/none', ok({}));
  assertFailed(await check(':'), /FAIL: no such line after ([6-9]|\d\d) s/);
  assertPassed(await check('echo "$log_line" >> "$(node_log 1)"'));
});

test('a subscribe is asked again after 429 and 503 and must name the graph', async t => {
  const check = answer => runCheck(t, 'rfc38_subscribe 1 fixture', '/api/context-graph/subscribe', answer);
  const done = ok({ subscribed: 'fixture' });
  assertPassed(await check([{ status: 429, body: {} }, { status: 503, body: {} }, done]));
  assertFailed(await check({ status: 503, body: {} }), /within a minute \(HTTP 503\)/);
  assertFailed(await check({ status: 403, body: {} }), /could not subscribe to fixture \(HTTP 403\)/);
  assertFailed(await check(ok({ subscribed: 'other' })), /subscribed to something else/);
});

const catchupCheck = (t, answer) => runCheck(t, 'rfc38_outsider_catchup 1 fixture peer outsider', '/api/shared-memory/catchup', answer);
for (const [what, answer, message] of NO_COUNT) test(`an outsider's catch-up is not a denial with ${what}`, async t => {
  assertFailed(await catchupCheck(t, answer), message);
});

test("an outsider's catch-up is a denial with a numeric zero alone", async t => {
  assertPassed(await catchupCheck(t, catchup(0)));
  assertFailed(await catchupCheck(t, catchup(1)), /FAIL: outsider got 1 triples of fixture — expected 0/);
});

const settling = { status: 503, body: { error: 'temporarily unavailable', code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true } };
const MARKER = 'private-content-marker';
// The other retryable 503s of the query route: the store is busy or too slow.
const storeBusy = { status: 503, body: { error: MARKER, code: 'STORE_SCHEDULER_BUSY', retryable: true, outcome: 'not_started' } };
const storeTimeout = { status: 503, body: { error: MARKER, code: 'STORE_OPERATION_TIMEOUT', retryable: true, outcome: 'indeterminate' } };
const RETRYABLE = [['read authority unavailable', settling], ['a busy store', storeBusy], ['a store timeout', storeTimeout]];
// Query answers that are not an observation, whatever rows they carry.
const NO_ROWS = [
  ['an HTTP error', { status: 500, body: { error: MARKER, result: { bindings: [] } } }, /FAIL: .*HTTP 500/],
  ['an error body under HTTP 200', ok({ error: MARKER }), /FAIL: .*HTTP 200/],
  ['an answer without bindings', ok({ result: { note: MARKER } }), /FAIL: .*HTTP 200/],
  ['an empty body', ok(''), /FAIL: .*HTTP 200/],
  ['a body that is not JSON', ok(MARKER), /FAIL: .*HTTP 200/],
  ['a 503 that is not retryable', { status: 503, body: { error: MARKER, code: 'STORE_SCHEDULER_BUSY' } }, /FAIL: .*HTTP 503/],
  ['a 503 that is not JSON', { status: 503, body: MARKER }, /FAIL: .*HTTP 503/],
  ['a retryable body under another status', { status: 500, body: storeBusy.body }, /FAIL: .*HTTP 500/],
];
const readCheck = (t, answer, unavailable = '') => runCheck(t,
  `rfc38_swm_read 1 fixture 'SELECT ?s WHERE { ?s ?p ?o }' s ${unavailable}; echo "rows=$RFC38_ROW_COUNT $RFC38_ROWS"`, '/api/query', answer);
for (const [what, answer, message] of NO_ROWS) test(`a shared-memory read fails with ${what}`, async t => {
  const result = await readCheck(t, answer);
  assertFailed(result, message);
  assert.doesNotMatch(result.output, new RegExp(MARKER));
});

test('a shared-memory read gives the validated rows and their number', async t => {
  const none = await readCheck(t, rows());
  assertPassed(none); assert.match(none.stdout, /^rows=0 \[\]$/m);
  const two = await readCheck(t, rows({ s: 'urn:a' }, { s: 'urn:b' }));
  assertPassed(two); assert.match(two.stdout, /^rows=2 \[\{"s":"urn:a"\},\{"s":"urn:b"\}\]$/m);
});

for (const [what, answer] of RETRYABLE) test(`a shared-memory read asks again after ${what}`, async t => {
  for (const mode of ['', 'warn']) {
    const settled = await readCheck(t, [answer, rows({ s: 'urn:a' })], mode);
    assertPassed(settled); assert.match(settled.stdout, /^rows=1 \[\{"s":"urn:a"\}\]$/m);
    assert.doesNotMatch(settled.output, /WARN/);
  }
  const failed = await readCheck(t, answer);
  assertFailed(failed, /FAIL: .*HTTP 503/);
  const warned = await readCheck(t, answer, 'warn');
  assertPassed(warned); assert.match(warned.stdout, /^rows=0 \[\]$/m); assert.match(warned.stderr, /WARN: .*HTTP 503/);
  for (const { output } of [failed, warned]) assert.doesNotMatch(output, new RegExp(MARKER));
});

test('`warn` lets a read end without rows on nothing but a retryable 503', async t => {
  for (const [, answer, message] of NO_ROWS) assertFailed(await readCheck(t, answer, 'warn'), message);
});

for (const [name, read, node, graph] of [
  ['cross-cg', "the member's read of the other graph", MEMBER, 'xcg-B'],
  ['cross-cg', "the member's read of its own graph", MEMBER, 'xcg-A'],
  ['cross-cg', "the curator's read of the other graph", CURATOR, 'xcg-B'],
  ['lu7', "the member's read of the registered graph", MEMBER, 'lu7-curated'],
]) test(`${name} fails when ${read} gets an HTTP error`, async t => {
  const [, answer, message] = NO_ROWS[0];
  const result = await runSuite(t, name, { answers: readAnswers(node, graph, answer) });
  assertFailed(result, message);
  assert.doesNotMatch(result.output, new RegExp(MARKER));
});

for (const [node, good] of [[MEMBER, rows()], [CURATOR, written()]]) {
  test(`cross-cg passes when node ${node}'s store is busy once during its read of xcg-B`, async t => {
    assertPassed(await runSuite(t, 'cross-cg', { answers: readAnswers(node, 'xcg-B', [storeBusy, good]) }));
  });
}

test('cross-cg asks again after the retryable 503 and judges the answer that follows', async t => {
  assertPassed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', [settling, settling, rows()]) }));
  const result = await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', [settling, written()]) });
  assertFailed(result, /PRIVACY LEAK/);
  assert.doesNotMatch(result.output, /curator-only-secret-B/);
});

test('cross-cg cannot prove isolation while the 503 stays', async t => {
  for (const [, answer] of RETRYABLE) assertFailed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', answer) }), /FAIL: .*HTTP 503/);
});

test('cross-cg accepts unrelated rows in the member\'s view of the other graph', async t => {
  assertPassed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', rows({ s: 'urn:meta', p: 'urn:p', o: '"x"' })) }));
});

test('cross-cg fails when a row in the member\'s view of the other graph has no object to check', async t => {
  for (const answer of [rows({ s: 'urn:meta' }), rows({ s: 'urn:meta', p: 'urn:p', o: '"x"' }, { s: 'urn:meta', p: 'urn:p' })]) {
    assertFailed(await runSuite(t, 'cross-cg', { answers: readAnswers(MEMBER, 'xcg-B', answer) }), /gave no valid answer to a shared-memory read/);
  }
});

test('cross-cg fails when the curator cannot read its own graph', async t => {
  assertFailed(await runSuite(t, 'cross-cg', { answers: readAnswers(CURATOR, 'xcg-B', rows()) }), /cannot decrypt its OWN CG-B/);
});
